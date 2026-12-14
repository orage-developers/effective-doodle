// @ts-check
// Loads and validates the stacks config (config/stacks.json by default).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * @typedef {object} ConnectorConfig
 * @property {string} name      Unique inside its stack; used in env keys and log names.
 * @property {string} command   Executable, for example "node".
 * @property {string[]} args    Arguments.
 * @property {string} cwd       Working folder. The process must run inside it.
 * @property {string} match     Text that the process command line must contain.
 * @property {Record<string, string>} env  Extra environment variables.
 */

/**
 * @typedef {object} ComposeConfig
 * @property {string} project     Docker Compose project name (label com.docker.compose.project).
 * @property {string[]} files     Compose files, relative to the stack folder.
 * @property {string[]} profiles  Compose profiles to enable.
 * @property {string[]} services  Services to start and watch. Empty: all running after start.
 */

/**
 * @typedef {object} StackConfig
 * @property {string} name
 * @property {string} dir
 * @property {ComposeConfig | null} compose
 * @property {boolean} requireHealthy  Treat an "unhealthy" container as missing.
 * @property {ConnectorConfig[]} connectors
 */

/**
 * @typedef {object} WatchdogConfig
 * @property {number} intervalMinutes
 * @property {number} graceSeconds
 * @property {number} retentionDays
 * @property {number} maxRestartsPerHour
 * @property {"stack" | "all"} restartScope
 * @property {number} startTimeoutSeconds
 * @property {number} stopTimeoutSeconds
 * @property {string} stateDir
 * @property {string} logsDir
 * @property {StackConfig[]} stacks
 */

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * Expands "~" and "${VAR}" in a string. An unset variable is an error, so a
 * typo never turns into an empty path.
 * @param {string} value
 * @returns {string}
 */
export function expand(value) {
  let out = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name) => {
    const env = process.env[name];
    if (env === undefined) {
      throw new Error(`Config uses \${${name}} but the variable is not set`);
    }
    return env;
  });
  if (out === "~" || out.startsWith("~/")) {
    out = path.join(os.homedir(), out.slice(1));
  }
  return out;
}

/**
 * @param {unknown} value
 * @param {string} where
 * @returns {string[]}
 */
function stringList(value, where) {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${where} must be a list of strings`);
  }
  return value.map((item) => expand(item));
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {string} where
 * @returns {number}
 */
function positiveNumber(value, fallback, where) {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${where} must be a positive number`);
  }
  return value;
}

/**
 * @param {any} raw
 * @param {string} stackName
 * @returns {ConnectorConfig}
 */
function parseConnector(raw, stackName) {
  const where = `stacks[${stackName}].connectors`;
  if (!raw || typeof raw.name !== "string" || !NAME_PATTERN.test(raw.name)) {
    throw new Error(`${where}: every connector needs a name (letters, digits, _ . -)`);
  }
  if (typeof raw.command !== "string" || raw.command === "") {
    throw new Error(`${where}[${raw.name}].command is required`);
  }
  if (typeof raw.cwd !== "string" || raw.cwd === "") {
    throw new Error(`${where}[${raw.name}].cwd is required`);
  }
  const args = stringList(raw.args, `${where}[${raw.name}].args`);
  /** @type {Record<string, string>} */
  const env = {};
  for (const [key, value] of Object.entries(raw.env ?? {})) {
    env[key] = expand(String(value));
  }
  return {
    name: raw.name,
    command: expand(raw.command),
    args,
    cwd: path.resolve(expand(raw.cwd)),
    match: typeof raw.match === "string" && raw.match !== "" ? raw.match : args[0] ?? raw.command,
    env,
  };
}

/**
 * @param {any} raw
 * @returns {StackConfig}
 */
function parseStack(raw) {
  if (!raw || typeof raw.name !== "string" || !NAME_PATTERN.test(raw.name)) {
    throw new Error("stacks: every stack needs a name (letters, digits, _ . -)");
  }
  if (typeof raw.dir !== "string" || raw.dir === "") {
    throw new Error(`stacks[${raw.name}].dir is required`);
  }
  const dir = path.resolve(expand(raw.dir));
  /** @type {ComposeConfig | null} */
  let compose = null;
  if (raw.compose) {
    const files = stringList(raw.compose.files, `stacks[${raw.name}].compose.files`);
    compose = {
      project: typeof raw.compose.project === "string" && raw.compose.project !== "" ? raw.compose.project : raw.name,
      files: files.length > 0 ? files : ["docker-compose.yml"],
      profiles: stringList(raw.compose.profiles, `stacks[${raw.name}].compose.profiles`),
      services: stringList(raw.compose.services, `stacks[${raw.name}].compose.services`),
    };
  }
  const connectors = (Array.isArray(raw.connectors) ? raw.connectors : []).map(
    (/** @type {any} */ item) => parseConnector(item, raw.name),
  );
  const names = new Set();
  for (const connector of connectors) {
    if (names.has(connector.name)) {
      throw new Error(`stacks[${raw.name}]: connector name "${connector.name}" is used twice`);
    }
    names.add(connector.name);
  }
  if (!compose && connectors.length === 0) {
    throw new Error(`stacks[${raw.name}] has no compose and no connectors: nothing to watch`);
  }
  return { name: raw.name, dir, compose, requireHealthy: raw.requireHealthy === true, connectors };
}

/**
 * Reads the config file. Path: WATCHDOG_CONFIG or config/stacks.json.
 * @param {string} [file]
 * @returns {WatchdogConfig}
 */
export function loadConfig(file) {
  const configPath = path.resolve(file ?? process.env.WATCHDOG_CONFIG ?? path.join(ROOT_DIR, "config", "stacks.json"));
  if (!fs.existsSync(configPath)) {
    throw new Error(`Config not found: ${configPath}. Copy config/stacks.example.json to config/stacks.json`);
  }
  /** @type {any} */
  const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const stacks = (Array.isArray(raw.stacks) ? raw.stacks : []).map(parseStack);
  const seen = new Set();
  for (const stack of stacks) {
    if (seen.has(stack.name)) {
      throw new Error(`stacks: name "${stack.name}" is used twice`);
    }
    seen.add(stack.name);
  }
  const scope = raw.restartScope ?? "stack";
  if (scope !== "stack" && scope !== "all") {
    throw new Error('restartScope must be "stack" or "all"');
  }
  return {
    intervalMinutes: positiveNumber(raw.intervalMinutes, 10, "intervalMinutes"),
    graceSeconds: positiveNumber(raw.graceSeconds, 90, "graceSeconds"),
    retentionDays: positiveNumber(raw.retentionDays, 7, "retentionDays"),
    maxRestartsPerHour: positiveNumber(raw.maxRestartsPerHour, 3, "maxRestartsPerHour"),
    restartScope: scope,
    startTimeoutSeconds: positiveNumber(raw.startTimeoutSeconds, 180, "startTimeoutSeconds"),
    stopTimeoutSeconds: positiveNumber(raw.stopTimeoutSeconds, 20, "stopTimeoutSeconds"),
    stateDir: path.resolve(expand(raw.stateDir ?? path.join(ROOT_DIR, "state"))),
    logsDir: path.resolve(expand(raw.logsDir ?? path.join(ROOT_DIR, "logs"))),
    stacks,
  };
}

/**
 * @param {WatchdogConfig} config
 * @param {string} name
 * @returns {StackConfig}
 */
export function getStack(config, name) {
  const stack = config.stacks.find((item) => item.name === name);
  if (!stack) {
    throw new Error(`Unknown stack "${name}". Known: ${config.stacks.map((item) => item.name).join(", ") || "none"}`);
  }
  return stack;
}
