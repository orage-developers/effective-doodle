// @ts-check
// Starts and stops one stack (containers and connectors) and writes its
// state file. Used by start.sh, stop.sh and the autorestarter, so there is
// one way to start a stack.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { composeArgs, dockerAvailable, listContainers } from "./docker.js";
import { run, sleep } from "./exec.js";
import { findProcesses, isAlive, matchesProcess } from "./processes.js";
import { envKey } from "./state.js";
import { unitAction } from "./systemd.js";

/** @typedef {import("./config.js").WatchdogConfig} WatchdogConfig */
/** @typedef {import("./config.js").StackConfig} StackConfig */
/** @typedef {import("./config.js").ConnectorConfig} ConnectorConfig */
/** @typedef {import("./state.js").StateStore} StateStore */

/**
 * @typedef {object} Output
 * @property {(line: string) => void} info
 * @property {(line: string) => void} error
 */

/** @type {Output} */
export const consoleOutput = {
  info: (line) => console.log(line),
  error: (line) => console.error(line),
};

/**
 * Where a connector's stdout and stderr go.
 * @callback ConnectorLogTarget
 * @param {StackConfig} stack
 * @param {ConnectorConfig} connector
 * @returns {{ command: string, args: string[] } | { file: string }}
 */

/**
 * Appends connector output to <logsDir>/<stack>/<connector>.log.
 * @param {string} logsDir
 * @returns {ConnectorLogTarget}
 */
export function plainLogFile(logsDir) {
  return (stack, connector) => ({ file: path.join(logsDir, stack.name, `${connector.name}.log`) });
}

/**
 * Finds the PID of a running connector: the stored one if it still matches,
 * else a scan of /proc for the same command in the same folder.
 * @param {ConnectorConfig} connector
 * @param {number} [storedPid]
 * @returns {number} 0 when not running
 */
export function findConnectorPid(connector, storedPid) {
  const expected = { match: connector.match, cwd: connector.cwd };
  if (storedPid && matchesProcess(storedPid, expected)) {
    return storedPid;
  }
  return findProcesses(expected)[0] ?? 0;
}

/**
 * Starts one connector as a detached process that outlives this process.
 * @param {StackConfig} stack
 * @param {ConnectorConfig} connector
 * @param {ConnectorLogTarget} logTarget
 * @returns {number} PID of the connector
 */
export function spawnConnector(stack, connector, logTarget) {
  if (!fs.existsSync(connector.cwd)) {
    throw new Error(`Connector ${stack.name}/${connector.name}: folder ${connector.cwd} does not exist`);
  }
  const target = logTarget(stack, connector);
  const env = { ...process.env, ...connector.env };
  if ("file" in target) {
    fs.mkdirSync(path.dirname(target.file), { recursive: true });
    const fd = fs.openSync(target.file, "a");
    const child = spawn(connector.command, connector.args, {
      cwd: connector.cwd,
      env,
      detached: true,
      stdio: ["ignore", fd, fd],
    });
    fs.closeSync(fd);
    child.unref();
    if (!child.pid) {
      throw new Error(`Connector ${stack.name}/${connector.name} did not start`);
    }
    return child.pid;
  }
  // Pipe target: bash replaces itself with the connector (exec), so the PID
  // we get is the connector's PID, and its output goes to the log process.
  const quote = (/** @type {string} */ value) => `'${value.replace(/'/g, `'\\''`)}'`;
  const connectorCommand = [connector.command, ...connector.args].map(quote).join(" ");
  const logCommand = [target.command, ...target.args].map(quote).join(" ");
  const child = spawn("bash", ["-c", `exec ${connectorCommand} > >(${logCommand}) 2>&1`], {
    cwd: connector.cwd,
    env,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  if (!child.pid) {
    throw new Error(`Connector ${stack.name}/${connector.name} did not start`);
  }
  return child.pid;
}

/**
 * Waits until every expected container of the stack runs (and is healthy
 * when the stack requires it).
 * @param {StackConfig} stack
 * @param {number} timeoutSeconds
 * @param {Output} out
 */
async function waitForContainers(stack, timeoutSeconds, out) {
  if (!stack.compose) {
    return;
  }
  const deadline = Date.now() + timeoutSeconds * 1000;
  for (;;) {
    const containers = await listContainers(stack.compose.project);
    const wanted =
      stack.compose.services.length > 0
        ? stack.compose.services
        : containers.map((container) => container.service);
    const pending = wanted.filter((service) => {
      const container = containers.find((item) => item.service === service);
      if (!container || !container.running) {
        return true;
      }
      return stack.requireHealthy && container.health !== "" && container.health !== "healthy";
    });
    if (pending.length === 0 && containers.length > 0) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`Stack ${stack.name}: containers not ready after ${timeoutSeconds}s: ${pending.join(", ") || "none found"}`);
    }
    out.info(`[${stack.name}] waiting for containers: ${pending.join(", ") || "none found yet"}`);
    await sleep(3000);
  }
}

/**
 * Records the current containers and connector PIDs in the stack's state
 * file. Old CONTAINER_* and CONNECTOR_* keys are replaced.
 * @param {StackConfig} stack
 * @param {StateStore} store
 * @param {Record<string, string>} [extra]
 * @returns {Promise<import("./state.js").StackState>}
 */
export async function snapshot(stack, store, extra = {}) {
  const previous = store.read(stack.name);
  /** @type {Record<string, string>} */
  const state = {};
  for (const [key, value] of Object.entries(previous)) {
    if (!key.startsWith("CONTAINER_") && !key.startsWith("CONNECTOR_")) {
      state[key] = value;
    }
  }
  state.STACK = stack.name;
  state.STACK_DIR = stack.dir;
  state.SNAPSHOT_AT = new Date().toISOString();

  if (stack.compose) {
    const containers = await listContainers(stack.compose.project);
    const services =
      stack.compose.services.length > 0
        ? stack.compose.services
        : containers.filter((container) => container.running).map((container) => container.service);
    state.COMPOSE_PROJECT = stack.compose.project;
    state.SERVICES = [...new Set(services)].sort().join(",");
    for (const service of services) {
      const container = containers.find((item) => item.service === service && item.running);
      const key = envKey(service);
      state[`CONTAINER_${key}_NAME`] = container?.name ?? "";
      state[`CONTAINER_${key}_ID`] = container?.id.slice(0, 12) ?? "";
      state[`CONTAINER_${key}_PID`] = String(container?.pid ?? 0);
    }
  }
  for (const connector of stack.connectors) {
    const key = envKey(connector.name);
    const stored = Number(previous[`CONNECTOR_${key}_PID`] ?? 0);
    state[`CONNECTOR_${key}_PID`] = String(findConnectorPid(connector, stored));
  }
  Object.assign(state, extra);
  store.write(stack.name, state);
  return state;
}

/**
 * Starts a stack: docker compose up, then every connector that is not
 * already running, then writes the state file with STATUS=running.
 * @param {StackConfig} stack
 * @param {WatchdogConfig} config
 * @param {StateStore} store
 * @param {{ out?: Output, logTarget?: ConnectorLogTarget }} [options]
 */
export async function startStack(stack, config, store, options = {}) {
  const out = options.out ?? consoleOutput;
  const logTarget = options.logTarget ?? plainLogFile(config.logsDir);
  if (stack.compose) {
    if (!(await dockerAvailable())) {
      throw new Error(`Stack ${stack.name}: the Docker daemon is not running. Start Docker first.`);
    }
    const args = [...composeArgs(stack), "up", "-d", ...stack.compose.services];
    out.info(`[${stack.name}] docker ${args.join(" ")}`);
    const result = await run("docker", args, { cwd: stack.dir, timeoutMs: config.startTimeoutSeconds * 1000 });
    for (const line of `${result.stdout}${result.stderr}`.split("\n").filter(Boolean)) {
      out.info(`[${stack.name}] ${line}`);
    }
    if (result.code !== 0) {
      throw new Error(`Stack ${stack.name}: docker compose up failed (exit ${result.code})`);
    }
    await waitForContainers(stack, config.startTimeoutSeconds, out);
  }
  const previous = store.read(stack.name);
  for (const connector of stack.connectors) {
    const stored = Number(previous[`CONNECTOR_${envKey(connector.name)}_PID`] ?? 0);
    const running = findConnectorPid(connector, stored);
    if (running) {
      out.info(`[${stack.name}] connector ${connector.name} already running (PID ${running})`);
      continue;
    }
    if (connector.unit) {
      await unitAction("start", connector.unit);
      out.info(`[${stack.name}] connector ${connector.name} started (systemctl --user start ${connector.unit})`);
      continue;
    }
    const pid = spawnConnector(stack, connector, logTarget);
    out.info(`[${stack.name}] connector ${connector.name} started (PID ${pid})`);
  }
  // Give connectors a moment to fail fast (bad env file, missing module).
  await sleep(stack.connectors.some((connector) => connector.unit) ? 5000 : 2000);
  const state = await snapshot(stack, store, {
    STATUS: "running",
    STARTED_AT: new Date().toISOString(),
  });
  for (const connector of stack.connectors) {
    if (state[`CONNECTOR_${envKey(connector.name)}_PID`] === "0") {
      throw new Error(`Stack ${stack.name}: connector ${connector.name} exited right after start; see its log`);
    }
  }
  out.info(`[${stack.name}] running; state in ${store.file(stack.name)}`);
  return state;
}

/**
 * Sends SIGTERM, waits, then SIGKILL.
 * @param {number} pid
 * @param {number} timeoutSeconds
 */
async function terminate(pid, timeoutSeconds) {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) {
      return;
    }
    await sleep(500);
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/**
 * Stops a stack: connectors first, then "docker compose stop" (containers
 * and data are kept). STATUS=stopped tells the watchdog not to reopen it.
 * @param {StackConfig} stack
 * @param {WatchdogConfig} config
 * @param {StateStore} store
 * @param {{ out?: Output, status?: string }} [options]
 */
export async function stopStack(stack, config, store, options = {}) {
  const out = options.out ?? consoleOutput;
  const previous = store.read(stack.name);
  for (const connector of stack.connectors) {
    if (connector.unit) {
      // Stop only: never disable. The unit keeps its enabled state.
      out.info(`[${stack.name}] stopping connector ${connector.name} (systemctl --user stop ${connector.unit})`);
      await unitAction("stop", connector.unit);
      continue;
    }
    const stored = Number(previous[`CONNECTOR_${envKey(connector.name)}_PID`] ?? 0);
    const pids = new Set(findProcesses({ match: connector.match, cwd: connector.cwd }));
    if (stored && matchesProcess(stored, { match: connector.match, cwd: connector.cwd })) {
      pids.add(stored);
    }
    for (const pid of pids) {
      out.info(`[${stack.name}] stopping connector ${connector.name} (PID ${pid})`);
      await terminate(pid, config.stopTimeoutSeconds);
    }
  }
  if (stack.compose) {
    if (await dockerAvailable()) {
      const args = [...composeArgs(stack), "stop", ...stack.compose.services];
      out.info(`[${stack.name}] docker ${args.join(" ")}`);
      const result = await run("docker", args, { cwd: stack.dir, timeoutMs: config.startTimeoutSeconds * 1000 });
      for (const line of `${result.stdout}${result.stderr}`.split("\n").filter(Boolean)) {
        out.info(`[${stack.name}] ${line}`);
      }
      if (result.code !== 0) {
        throw new Error(`Stack ${stack.name}: docker compose stop failed (exit ${result.code})`);
      }
    } else {
      out.info(`[${stack.name}] Docker is not running; no containers to stop`);
    }
  }
  store.update(stack.name, {
    STATUS: options.status ?? "stopped",
    STOPPED_AT: new Date().toISOString(),
  });
  out.info(`[${stack.name}] ${options.status ?? "stopped"}`);
}
