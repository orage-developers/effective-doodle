// @ts-check
// Host process checks through /proc (Linux). A PID is trusted only when it
// still runs the expected command inside the expected folder, because the
// kernel reuses PIDs.

import fs from "node:fs";
import path from "node:path";

/**
 * @param {number} pid
 * @returns {boolean}
 */
export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return /** @type {NodeJS.ErrnoException} */ (error).code === "EPERM";
  }
}

/**
 * @param {number} pid
 * @returns {string} command line with spaces between arguments, "" when unreadable
 */
export function readCmdline(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ");
  } catch {
    return "";
  }
}

/**
 * @param {number} pid
 * @returns {string} working folder, "" when unreadable
 */
export function readCwd(pid) {
  try {
    return fs.readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return "";
  }
}

/**
 * True when "inner" is "outer" or a folder below it. Both paths are resolved
 * through symlinks when possible, so a release symlink matches its target.
 * @param {string} inner
 * @param {string} outer
 * @returns {boolean}
 */
export function isInside(inner, outer) {
  if (inner === "" || outer === "") {
    return false;
  }
  const real = (/** @type {string} */ value) => {
    try {
      return fs.realpathSync(value);
    } catch {
      return path.resolve(value);
    }
  };
  const a = real(inner);
  const b = real(outer);
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

/**
 * @typedef {object} ProcessMatch
 * @property {string[]} match  Texts the command line must all contain.
 * @property {string} cwd    Folder the process must run in (or below).
 */

/**
 * True when the PID is alive and runs the expected command in the expected folder.
 * @param {number} pid
 * @param {ProcessMatch} expected
 * @returns {boolean}
 */
export function matchesProcess(pid, expected) {
  if (!isAlive(pid)) {
    return false;
  }
  const cmdline = readCmdline(pid);
  if (!expected.match.every((text) => cmdline.includes(text))) {
    return false;
  }
  return isInside(readCwd(pid), expected.cwd);
}

/**
 * Scans /proc for processes that run the expected command in the expected folder.
 * @param {ProcessMatch} expected
 * @returns {number[]} matching PIDs, lowest first
 */
export function findProcesses(expected) {
  /** @type {number[]} */
  const found = [];
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    const pid = Number(entry);
    if (pid === process.pid) {
      continue;
    }
    if (matchesProcess(pid, expected)) {
      found.push(pid);
    }
  }
  return found.sort((a, b) => a - b);
}
