// @ts-check
// Autorestarter: starts a stack's whole system again (connectors and
// containers) when the watchdog reports something missing.
//
// - Restarts run one at a time (a queue), so two stacks never fight over
//   Docker at the same moment, and the same stack is never queued twice.
// - Rate limit: at most maxRestartsPerHour automatic restarts per stack. The
//   times are kept in the state file (RESTARTS), so the limit survives a
//   server restart.
// - restartScope "stack" restarts only the failing stack; "all" restarts
//   every running, unpaused stack.
// - A stack that a person stopped or paused during the grace period is left
//   alone.

import path from "node:path";

import { refreshStacks } from "./config.js";
import { run } from "./exec.js";
import { pipeLogTarget } from "./logRegister.js";
import { snapshot, startStack, stopStack } from "./stackControl.js";

/** @typedef {import("./config.js").WatchdogConfig} WatchdogConfig */
/** @typedef {import("./config.js").StackConfig} StackConfig */
/** @typedef {import("./state.js").StateStore} StateStore */
/** @typedef {import("./logRegister.js").LogRegister} LogRegister */

const HOUR_MS = 60 * 60 * 1000;

/**
 * @typedef {object} RestartResult
 * @property {string} stack
 * @property {"restarted" | "failed" | "rate-limited" | "skipped" | "already-queued"} result
 * @property {string} [error]
 */

export class AutoRestarter {
  /**
   * @param {WatchdogConfig} config
   * @param {StateStore} store
   * @param {LogRegister} register
   */
  constructor(config, store, register) {
    this.config = config;
    this.store = store;
    this.register = register;
    /** @type {Promise<unknown>} */
    this.queue = Promise.resolve();
    /** @type {Set<string>} */
    this.queued = new Set();
    /** @type {string | null} */
    this.current = null;
    /** @type {Map<string, number>} last start.sh run per template folder */
    this.templateStarts = new Map();
  }

  /**
   * Restart times of the last hour, from the state file.
   * @param {string} stack
   * @returns {string[]}
   */
  recentRestarts(stack) {
    const limit = Date.now() - HOUR_MS;
    return (this.store.read(stack).RESTARTS ?? "")
      .split(",")
      .filter((value) => value !== "" && Date.parse(value) > limit);
  }

  /**
   * Handler for the watchdog: restarts the failing stack, or every stack
   * when restartScope is "all".
   * @param {StackConfig} stack
   * @param {import("./watchdog.js").StackReport} report
   * @returns {Promise<void>}
   */
  async onMissing(stack, report) {
    const reason = `missing: ${report.missing.join(", ")}`;
    const targets =
      this.config.restartScope === "all"
        ? this.config.stacks.filter((item) => {
            const state = this.store.read(item.name);
            return item.name === stack.name || (state.STATUS === "running" && state.PAUSED !== "1");
          })
        : [stack];
    await Promise.all(targets.map((target) => this.restart(target, reason)));
  }

  /**
   * Queues a restart of one stack.
   * @param {StackConfig} stack
   * @param {string} reason
   * @param {{ manual?: boolean }} [options]  manual restarts skip the rate limit
   * @returns {Promise<RestartResult>}
   */
  restart(stack, reason, options = {}) {
    if (this.queued.has(stack.name)) {
      return Promise.resolve({ stack: stack.name, result: /** @type {const} */ ("already-queued") });
    }
    this.queued.add(stack.name);
    const job = this.queue.then(() => this.runRestart(stack, reason, options.manual === true));
    this.queue = job.catch(() => {});
    return job.finally(() => {
      this.queued.delete(stack.name);
    });
  }

  /**
   * @param {StackConfig} stack
   * @param {string} reason
   * @param {boolean} manual
   * @returns {Promise<RestartResult>}
   */
  async runRestart(stack, reason, manual) {
    const state = this.store.read(stack.name);
    if (!manual && (state.STATUS !== "running" || state.PAUSED === "1")) {
      const why = state.PAUSED === "1" ? "paused" : `status is ${state.STATUS ?? "unknown"}`;
      this.register.event("info", stack.name, "restart-skipped", { reason: why });
      return { stack: stack.name, result: "skipped", error: why };
    }
    const recent = this.recentRestarts(stack.name);
    if (!manual && recent.length >= this.config.maxRestartsPerHour) {
      this.register.event("error", stack.name, "restart-rate-limited", {
        restartsLastHour: recent.length,
        maxRestartsPerHour: this.config.maxRestartsPerHour,
        reason,
      });
      return { stack: stack.name, result: "rate-limited" };
    }

    this.current = stack.name;
    const startedAt = new Date().toISOString();
    this.store.update(stack.name, { RESTARTS: [...recent, startedAt].join(",") });
    const fullStart = stack.template?.restartWith === "start.sh";
    this.register.event("warn", stack.name, "restart-begin", { reason, manual, with: fullStart ? "template start.sh" : "stack" });
    const out = this.register.output(stack.name);
    try {
      if (stack.template && fullStart) {
        const last = this.templateStarts.get(stack.template.dir) ?? 0;
        if (Date.now() - last < this.config.graceSeconds * 1000) {
          // Another stack of this template just ran start.sh, which restarted this one too.
          this.register.event("info", stack.name, "restart-covered", { by: "template start.sh run just before" });
          return { stack: stack.name, result: "skipped", error: "covered by the template start.sh that just ran" };
        }
        await this.runTemplateStart(stack.template, out);
        this.templateStarts.set(stack.template.dir, Date.now());
      } else {
        await stopStack(stack, this.config, this.store, { out, status: "restarting" });
        await startStack(stack, this.config, this.store, { out, logTarget: pipeLogTarget });
      }
      this.store.update(stack.name, {
        LAST_RESTART_AT: startedAt,
        LAST_RESTART_REASON: reason.replace(/\s+/g, " "),
        LAST_RESTART_ERROR: null,
      });
      this.register.event("info", stack.name, "restart-done", { seconds: Math.round((Date.now() - Date.parse(startedAt)) / 1000) });
      return { stack: stack.name, result: "restarted" };
    } catch (error) {
      const message = /** @type {Error} */ (error).message;
      // Back to "running" so the next watchdog check tries again (within the
      // rate limit) instead of skipping the stack for good.
      this.store.update(stack.name, {
        STATUS: "running",
        LAST_RESTART_AT: startedAt,
        LAST_RESTART_ERROR: message.replace(/\s+/g, " "),
      });
      this.register.event("error", stack.name, "restart-failed", { error: message });
      return { stack: stack.name, result: "failed", error: message };
    } finally {
      this.current = null;
    }
  }

  /**
   * Runs the template's start.sh: it sets up and starts every stack of the
   * template again (safe to run again; it never deletes a stack). Then every
   * running stack of that template gets a fresh state file.
   * @param {import("./config.js").TemplateConfig} template
   * @param {import("./stackControl.js").Output} out
   */
  async runTemplateStart(template, out) {
    const script = path.join(template.dir, "start.sh");
    out.info(`[template] ${script}`);
    const result = await run(script, [], { cwd: template.dir, timeoutMs: 30 * 60_000 });
    for (const line of `${result.stdout}${result.stderr}`.split("\n").filter(Boolean)) {
      out.info(line);
    }
    if (result.code !== 0) {
      throw new Error(`${script} failed (exit ${result.code})`);
    }
    for (const item of refreshStacks(this.config)) {
      if (item.template === template) {
        await snapshot(item, this.store, { STATUS: "running", STARTED_AT: new Date().toISOString() });
      }
    }
  }

  /** @returns {object} */
  status() {
    return {
      restartScope: this.config.restartScope,
      maxRestartsPerHour: this.config.maxRestartsPerHour,
      restarting: this.current,
      queued: [...this.queued],
      stacks: Object.fromEntries(
        this.config.stacks.map((stack) => [stack.name, { restartsLastHour: this.recentRestarts(stack.name).length }]),
      ),
    };
  }
}
