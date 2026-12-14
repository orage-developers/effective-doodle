// @ts-check
// Watchdog: checks every watched stack on an interval.
//
// A stack is watched when it has a state file with STATUS=running (written
// by start.sh). For each stack it checks:
//   - containers: every service in SERVICES runs (found by Compose label).
//     A new PID or container id (the container restarted by itself) only
//     refreshes the state file.
//   - connectors: the stored PID still runs the connector command inside the
//     connector folder; else a /proc scan looks for it. Found with a new PID:
//     refresh the state file. Not found: missing.
// Anything missing is checked again after graceSeconds. Still missing: the
// onMissing handler runs (the autorestarter).

import { composeServices, dockerAvailable, listContainers } from "./docker.js";
import { sleep } from "./exec.js";
import { refreshStacks } from "./config.js";
import { findConnectorPid, snapshot } from "./stackControl.js";
import { envKey } from "./state.js";
import { unitEnabled } from "./systemd.js";

/** @typedef {import("./config.js").WatchdogConfig} WatchdogConfig */
/** @typedef {import("./config.js").StackConfig} StackConfig */
/** @typedef {import("./state.js").StateStore} StateStore */

/**
 * @typedef {object} EventSink
 * @property {(level: "info" | "warn" | "error", stack: string, event: string, detail?: Record<string, unknown>) => void} event
 */

/** @type {EventSink} */
export const consoleEvents = {
  event(level, stack, event, detail = {}) {
    const line = `${new Date().toISOString()} ${level} [${stack}] ${event} ${JSON.stringify(detail)}`;
    if (level === "info") {
      console.log(line);
    } else {
      console.error(line);
    }
  },
};

/**
 * @typedef {object} StackReport
 * @property {string} stack
 * @property {"ok" | "missing" | "skipped" | "docker-down" | "error"} result
 * @property {string[]} missing    "container:<service>" or "connector:<name>"
 * @property {string[]} refreshed  items whose PID changed and was updated
 * @property {string} [reason]     why the stack was skipped, or the error
 * @property {string} checkedAt
 */

/**
 * @callback MissingHandler
 * @param {StackConfig} stack
 * @param {StackReport} report
 * @returns {Promise<void>}
 */

export class Watchdog {
  /**
   * @param {WatchdogConfig} config
   * @param {StateStore} store
   * @param {{ events?: EventSink, onMissing?: MissingHandler, afterCheck?: () => Promise<void> }} [options]
   */
  constructor(config, store, options = {}) {
    this.config = config;
    this.store = store;
    this.events = options.events ?? consoleEvents;
    /** @type {MissingHandler} */
    this.onMissing = options.onMissing ?? (async () => {});
    /** Runs after every full check (the log register collects container logs here). */
    this.afterCheck = options.afterCheck ?? (async () => {});
    /** @type {Map<string, StackReport>} */
    this.lastReports = new Map();
    /** @type {string | null} */
    this.lastRunAt = null;
    /** @type {string | null} */
    this.nextRunAt = null;
    this.running = false;
    /** @type {NodeJS.Timeout | null} */
    this.timer = null;
  }

  /**
   * Template stacks are started by the template's start.sh and stopped by
   * its stop.sh, which enables and disables the stack's units. The units'
   * enabled state is the owner's intent:
   *   - units disabled: the stack was stopped on purpose. Mark it stopped and
   *     never restart it.
   *   - units enabled and the container runs, but no running state yet: the
   *     stack was started by the template's start.sh. Adopt it: write its
   *     state file (container and connector PIDs) with STATUS=running.
   * @param {StackConfig} stack
   * @returns {Promise<string | null>} a reason to skip the stack, or null
   */
  async syncTemplateStack(stack) {
    const units = stack.connectors.map((connector) => connector.unit).filter(Boolean);
    const enabled = (await Promise.all(units.map((unit) => unitEnabled(unit)))).every(Boolean);
    const state = this.store.read(stack.name);
    if (!enabled) {
      if (state.STATUS === "running") {
        this.store.update(stack.name, { STATUS: "stopped", STOPPED_AT: new Date().toISOString() });
        this.events.event("info", stack.name, "stopped-by-owner", { reason: "units disabled (template stop.sh)" });
      }
      return "units disabled: stopped with the template's stop.sh";
    }
    if (state.STATUS === "running" || state.STATUS === "restarting") {
      return null;
    }
    if (!stack.compose || !(await dockerAvailable())) {
      return "the Docker daemon is not running";
    }
    const containers = await listContainers(stack.compose.project);
    if (!containers.some((container) => container.running)) {
      if (!stack.template?.startEnabledStacks) {
        return "units enabled but the container is not running: run the template's start.sh";
      }
      // Boot case: the units are enabled (the owner wants the stack) but the
      // container has restart "no", so it is down after a reboot. Mark the
      // stack as running with its services; the normal check then finds the
      // container missing and the autorestarter starts it (grace period and
      // rate limit included).
      const services = await composeServices(stack);
      this.store.update(stack.name, {
        STATUS: "running",
        SERVICES: services.join(","),
        STARTED_AT: new Date().toISOString(),
      });
      this.events.event("warn", stack.name, "enabled-but-down", { services, action: "start through the autorestarter" });
      return null;
    }
    const adopted = await snapshot(stack, this.store, { STATUS: "running", STARTED_AT: new Date().toISOString() });
    this.events.event("info", stack.name, "adopted", {
      services: adopted.SERVICES ?? "",
      connectors: stack.connectors.map((connector) => `${connector.name}=${adopted[`CONNECTOR_${envKey(connector.name)}_PID`]}`),
    });
    return null;
  }

  /**
   * Checks one stack once, without grace period or restart. Refreshes PIDs
   * in the state file when they changed.
   * @param {StackConfig} stack
   * @returns {Promise<StackReport>}
   */
  async inspect(stack) {
    const checkedAt = new Date().toISOString();
    /** @type {StackReport} */
    const report = { stack: stack.name, result: "ok", missing: [], refreshed: [], checkedAt };

    if (stack.template) {
      const skip = await this.syncTemplateStack(stack);
      if (skip) {
        return { ...report, result: "skipped", reason: skip };
      }
    }
    if (!this.store.exists(stack.name)) {
      return { ...report, result: "skipped", reason: "not started with start.sh (no state file)" };
    }
    const state = this.store.read(stack.name);
    if (state.STATUS !== "running") {
      return { ...report, result: "skipped", reason: `status is ${state.STATUS ?? "unknown"}` };
    }
    if (state.PAUSED === "1") {
      return { ...report, result: "skipped", reason: "paused" };
    }

    /** @type {Record<string, string>} */
    const changes = {};

    if (stack.compose) {
      if (!(await dockerAvailable())) {
        // Docker may be off on purpose. Never start the daemon from here.
        return { ...report, result: "docker-down", reason: "the Docker daemon is not running" };
      }
      const containers = await listContainers(stack.compose.project);
      const services = (state.SERVICES ?? "").split(",").filter(Boolean);
      for (const service of services) {
        const key = envKey(service);
        const container = containers.find((item) => item.service === service && item.running);
        const unhealthy = container && stack.requireHealthy && container.health === "unhealthy";
        if (!container || unhealthy) {
          report.missing.push(`container:${service}`);
          continue;
        }
        const id = container.id.slice(0, 12);
        if (state[`CONTAINER_${key}_PID`] !== String(container.pid) || state[`CONTAINER_${key}_ID`] !== id) {
          changes[`CONTAINER_${key}_PID`] = String(container.pid);
          changes[`CONTAINER_${key}_ID`] = id;
          changes[`CONTAINER_${key}_NAME`] = container.name;
          report.refreshed.push(`container:${service}`);
        }
      }
    }

    for (const connector of stack.connectors) {
      const key = `CONNECTOR_${envKey(connector.name)}_PID`;
      const stored = Number(state[key] ?? 0);
      const pid = findConnectorPid(connector, stored);
      if (!pid) {
        report.missing.push(`connector:${connector.name}`);
        continue;
      }
      if (pid !== stored) {
        changes[key] = String(pid);
        report.refreshed.push(`connector:${connector.name}`);
      }
    }

    if (Object.keys(changes).length > 0) {
      changes.SNAPSHOT_AT = checkedAt;
      this.store.update(stack.name, changes);
      this.events.event("info", stack.name, "pids-refreshed", { items: report.refreshed });
    }
    if (report.missing.length > 0) {
      report.result = "missing";
    }
    return report;
  }

  /**
   * Checks one stack; on missing items waits graceSeconds, checks again and
   * calls onMissing when something is still missing.
   * @param {StackConfig} stack
   * @returns {Promise<StackReport>}
   */
  async checkStack(stack) {
    let report;
    try {
      report = await this.inspect(stack);
      if (report.result === "missing") {
        this.events.event("warn", stack.name, "missing", {
          items: report.missing,
          recheckInSeconds: this.config.graceSeconds,
        });
        await sleep(this.config.graceSeconds * 1000);
        report = await this.inspect(stack);
        if (report.result === "missing") {
          this.events.event("error", stack.name, "still-missing", { items: report.missing });
          await this.onMissing(stack, report);
        } else {
          this.events.event("info", stack.name, "recovered-alone", { result: report.result });
        }
      } else if (report.result === "docker-down") {
        this.events.event("warn", stack.name, "docker-down", { reason: report.reason });
      }
    } catch (error) {
      report = {
        stack: stack.name,
        result: /** @type {const} */ ("error"),
        missing: [],
        refreshed: [],
        reason: /** @type {Error} */ (error).message,
        checkedAt: new Date().toISOString(),
      };
      this.events.event("error", stack.name, "check-failed", { error: report.reason });
    }
    this.lastReports.set(stack.name, report);
    return report;
  }

  /**
   * Checks every configured stack in parallel. A run that starts while the
   * previous one still runs is skipped.
   * @returns {Promise<StackReport[] | null>} null when skipped
   */
  async checkAll() {
    if (this.running) {
      this.events.event("warn", "watchdog", "check-skipped", { reason: "previous check still running" });
      return null;
    }
    this.running = true;
    this.lastRunAt = new Date().toISOString();
    try {
      // Template folders are read again, so new stacks are watched at once.
      refreshStacks(this.config);
      const reports = await Promise.all(this.config.stacks.map((stack) => this.checkStack(stack)));
      const summary = Object.fromEntries(reports.map((report) => [report.stack, report.result]));
      this.events.event("info", "watchdog", "check-done", summary);
      try {
        await this.afterCheck();
      } catch (error) {
        this.events.event("warn", "watchdog", "after-check-failed", { error: /** @type {Error} */ (error).message });
      }
      return reports;
    } finally {
      this.running = false;
    }
  }

  /** Starts the interval. The first check runs at once. */
  start() {
    const intervalMs = this.config.intervalMinutes * 60_000;
    const tick = () => {
      this.nextRunAt = new Date(Date.now() + intervalMs).toISOString();
      void this.checkAll();
    };
    tick();
    this.timer = setInterval(tick, intervalMs);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** @returns {object} */
  status() {
    return {
      intervalMinutes: this.config.intervalMinutes,
      graceSeconds: this.config.graceSeconds,
      checking: this.running,
      lastRunAt: this.lastRunAt,
      nextRunAt: this.nextRunAt,
      stacks: this.config.stacks.map((stack) => ({
        name: stack.name,
        lastReport: this.lastReports.get(stack.name) ?? null,
        state: this.store.read(stack.name),
      })),
    };
  }
}
