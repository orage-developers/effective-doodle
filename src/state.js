// @ts-check
// Per-stack state file: state/<stack>.env, plain KEY=value lines.
// start.sh writes it; the watchdog refreshes PIDs in it; stop.sh marks it
// stopped. One file per stack, so a restart of one stack never touches the
// PIDs of another.

import fs from "node:fs";
import path from "node:path";

/** @typedef {Record<string, string>} StackState */

/**
 * Turns a name into an env key part: "scout-hq.connector" -> "SCOUT_HQ_CONNECTOR".
 * @param {string} name
 * @returns {string}
 */
export function envKey(name) {
  return name.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

export class StateStore {
  /** @param {string} dir */
  constructor(dir) {
    this.dir = dir;
  }

  /**
   * @param {string} stack
   * @returns {string}
   */
  file(stack) {
    return path.join(this.dir, `${stack}.env`);
  }

  /**
   * @param {string} stack
   * @returns {boolean}
   */
  exists(stack) {
    return fs.existsSync(this.file(stack));
  }

  /**
   * @param {string} stack
   * @returns {StackState}
   */
  read(stack) {
    /** @type {StackState} */
    const state = {};
    if (!this.exists(stack)) {
      return state;
    }
    for (const line of fs.readFileSync(this.file(stack), "utf8").split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.startsWith("#")) {
        continue;
      }
      const at = trimmed.indexOf("=");
      if (at > 0) {
        state[trimmed.slice(0, at)] = trimmed.slice(at + 1);
      }
    }
    return state;
  }

  /**
   * Writes the whole state atomically (temp file + rename).
   * @param {string} stack
   * @param {StackState} state
   */
  write(stack, state) {
    fs.mkdirSync(this.dir, { recursive: true });
    const lines = [
      `# Written by effective-doodle on ${new Date().toISOString()}. Do not edit while the watchdog runs.`,
      ...Object.keys(state)
        .sort()
        .map((key) => `${key}=${state[key]}`),
      "",
    ];
    const target = this.file(stack);
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, lines.join("\n"), { mode: 0o600 });
    fs.renameSync(temp, target);
  }

  /**
   * Merges keys into the current state. A value of null removes the key.
   * @param {string} stack
   * @param {Record<string, string | null>} changes
   * @returns {StackState}
   */
  update(stack, changes) {
    const state = this.read(stack);
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) {
        delete state[key];
      } else {
        state[key] = value;
      }
    }
    this.write(stack, state);
    return state;
  }

  /** @returns {string[]} names of stacks that have a state file */
  list() {
    if (!fs.existsSync(this.dir)) {
      return [];
    }
    return fs
      .readdirSync(this.dir)
      .filter((file) => file.endsWith(".env"))
      .map((file) => file.slice(0, -".env".length));
  }
}
