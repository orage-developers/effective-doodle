// @ts-check
// systemd user units (systemctl --user), used for connectors that a unit
// runs, such as the template-docker units scout-<stack>-connector.service.
// This module starts and stops units; it never enables or disables them, so
// what starts at login stays the owner's choice.

import { run } from "./exec.js";

/**
 * @param {string[]} args
 * @returns {Promise<import("./exec.js").RunResult>}
 */
function systemctl(args) {
  return run("systemctl", ["--user", ...args], { timeoutMs: 60_000 });
}

/**
 * @param {string} unit
 * @returns {Promise<boolean>} true when the unit is enabled (template start.sh
 *   enables it; template stop.sh disables it)
 */
export async function unitEnabled(unit) {
  const result = await systemctl(["is-enabled", unit]);
  return result.stdout.trim() === "enabled";
}

/**
 * @param {string} unit
 * @returns {Promise<boolean>}
 */
export async function unitActive(unit) {
  const result = await systemctl(["is-active", unit]);
  return result.stdout.trim() === "active";
}

/**
 * @param {string} unit
 * @returns {Promise<number>} the unit's main PID, 0 when not running
 */
export async function unitMainPid(unit) {
  const result = await systemctl(["show", "-p", "MainPID", "--value", unit]);
  return Number(result.stdout.trim()) || 0;
}

/**
 * @param {"start" | "stop" | "restart"} action
 * @param {string} unit
 */
export async function unitAction(action, unit) {
  const result = await systemctl([action, unit]);
  if (result.code !== 0) {
    throw new Error(`systemctl --user ${action} ${unit} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
}

/**
 * Journal lines of a unit in a time window.
 * @param {string} unit
 * @param {Date} since
 * @param {Date} until
 * @returns {Promise<string>}
 */
export async function unitJournal(unit, since, until) {
  const result = await run(
    "journalctl",
    [
      "--user",
      "--unit",
      unit,
      "--since",
      `@${Math.floor(since.getTime() / 1000)}`,
      "--until",
      `@${Math.floor(until.getTime() / 1000)}`,
      "--output",
      "short-iso",
      "--no-pager",
      "--quiet",
    ],
    { timeoutMs: 60_000 },
  );
  return result.stdout;
}
