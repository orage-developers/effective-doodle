// @ts-check
// Log register: stores every log in day folders and deletes folders older
// than retentionDays.
//
//   logs/<YYYY-MM-DD>/events.jsonl            watchdog and restart events
//   logs/<YYYY-MM-DD>/<stack>/<source>.log    container logs, connector
//                                             output, start/stop output
//
// A log line is always written to the folder of the day it was saved, so a
// long-running connector rotates by itself every day and old days can be
// deleted whole.

import fs from "node:fs";
import path from "node:path";

import { ROOT_DIR } from "./config.js";
import { listContainers } from "./docker.js";
import { run } from "./exec.js";
import { unitJournal } from "./systemd.js";

/** @typedef {import("./config.js").WatchdogConfig} WatchdogConfig */
/** @typedef {import("./config.js").StackConfig} StackConfig */
/** @typedef {import("./state.js").StateStore} StateStore */

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Local date as YYYY-MM-DD.
 * @param {Date} [date]
 * @returns {string}
 */
export function dayStamp(date = new Date()) {
  const pad = (/** @type {number} */ value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Keeps a name safe as a file or folder name.
 * @param {string} name
 * @returns {string}
 */
function safeName(name) {
  return name.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^\.+/, "_") || "_";
}

/**
 * @typedef {object} LogFile
 * @property {string} path   relative to the logs folder
 * @property {number} size
 * @property {string} modifiedAt
 */

export class LogRegister {
  /**
   * @param {string} dir
   * @param {number} retentionDays
   */
  constructor(dir, retentionDays) {
    this.dir = path.resolve(dir);
    this.retentionDays = retentionDays;
  }

  /**
   * @param {string} stack
   * @param {string} source
   * @returns {string} absolute path of today's file
   */
  fileFor(stack, source) {
    return path.join(this.dir, dayStamp(), safeName(stack), `${safeName(source)}.log`);
  }

  /**
   * Appends text to today's file of a stack and source.
   * @param {string} stack
   * @param {string} source
   * @param {string} text
   */
  write(stack, source, text) {
    if (text === "") {
      return;
    }
    const file = this.fileFor(stack, source);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, text.endsWith("\n") ? text : `${text}\n`);
  }

  /**
   * Writes one line with a timestamp.
   * @param {string} stack
   * @param {string} source
   * @param {string} line
   */
  line(stack, source, line) {
    this.write(stack, source, `${new Date().toISOString()} ${line}`);
  }

  /**
   * EventSink for the watchdog and the autorestarter: one JSON line per
   * event in events.jsonl, and a copy on the console.
   * @param {"info" | "warn" | "error"} level
   * @param {string} stack
   * @param {string} event
   * @param {Record<string, unknown>} [detail]
   */
  event(level, stack, event, detail = {}) {
    const entry = { ts: new Date().toISOString(), level, stack, event, ...detail };
    const file = path.join(this.dir, dayStamp(), "events.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
    const text = `${entry.ts} ${level} [${stack}] ${event} ${JSON.stringify(detail)}`;
    if (level === "info") {
      console.log(text);
    } else {
      console.error(text);
    }
  }

  /**
   * Output for stackControl: start and stop output of a stack goes to
   * <stack>/control.log and to the console.
   * @param {string} stack
   * @returns {import("./stackControl.js").Output}
   */
  output(stack) {
    return {
      info: (line) => {
        console.log(line);
        this.line(stack, "control", line);
      },
      error: (line) => {
        console.error(line);
        this.line(stack, "control", `ERROR ${line}`);
      },
    };
  }

  /**
   * Copies logs written since the last collection into the register:
   * container logs (<stack>/container-<service>.log) and, for connectors run
   * by a systemd unit, the unit's journal (<stack>/connector-<name>.log).
   * The last collection time is kept in the state file (LOGS_SINCE), so
   * nothing is copied twice.
   * @param {StackConfig} stack
   * @param {StateStore} store
   */
  async collectStackLogs(stack, store) {
    if (!store.exists(stack.name)) {
      return;
    }
    const state = store.read(stack.name);
    if (state.STATUS !== "running") {
      return;
    }
    const until = new Date();
    const since = state.LOGS_SINCE || state.STARTED_AT || new Date(until.getTime() - 10 * 60_000).toISOString();
    if (stack.compose) {
      const containers = await listContainers(stack.compose.project);
      for (const container of containers) {
        const result = await run("docker", [
          "logs",
          "--timestamps",
          "--since",
          since,
          "--until",
          until.toISOString(),
          container.id,
        ]);
        const source = `container-${container.service || container.name}`;
        if (result.code !== 0) {
          this.line(stack.name, source, `ERROR docker logs failed: ${result.stderr.trim()}`);
          continue;
        }
        this.write(stack.name, source, result.stdout);
        this.write(stack.name, source, result.stderr);
      }
    }
    for (const connector of stack.connectors) {
      if (connector.unit) {
        this.write(stack.name, `connector-${connector.name}`, await unitJournal(connector.unit, new Date(since), until));
      }
    }
    store.update(stack.name, { LOGS_SINCE: until.toISOString() });
  }

  /**
   * Deletes day folders older than retentionDays, and any stray file in the
   * logs folder not modified for that long.
   * @returns {string[]} deleted paths, relative to the logs folder
   */
  prune() {
    if (!fs.existsSync(this.dir)) {
      return [];
    }
    const limit = Date.now() - this.retentionDays * DAY_MS;
    const today = new Date();
    const oldestKept = dayStamp(new Date(today.getFullYear(), today.getMonth(), today.getDate() - this.retentionDays + 1));
    /** @type {string[]} */
    const deleted = [];
    for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
      const full = path.join(this.dir, entry.name);
      if (entry.isDirectory() && DAY_PATTERN.test(entry.name)) {
        if (entry.name < oldestKept) {
          fs.rmSync(full, { recursive: true, force: true });
          deleted.push(entry.name);
        }
        continue;
      }
      if (fs.statSync(full).mtimeMs < limit) {
        fs.rmSync(full, { recursive: true, force: true });
        deleted.push(entry.name);
      }
    }
    return deleted;
  }

  /** @returns {LogFile[]} every log file, newest day first */
  list() {
    /** @type {LogFile[]} */
    const files = [];
    /** @param {string} dir */
    const walk = (dir) => {
      if (!fs.existsSync(dir)) {
        return;
      }
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          const stat = fs.statSync(full);
          files.push({
            path: path.relative(this.dir, full),
            size: stat.size,
            modifiedAt: stat.mtime.toISOString(),
          });
        }
      }
    };
    walk(this.dir);
    return files.sort((a, b) => b.path.localeCompare(a.path));
  }

  /**
   * Reads a log file by its relative path. Paths outside the logs folder are
   * refused.
   * @param {string} relative
   * @param {number} [tailBytes]  only the last bytes of the file
   * @returns {string}
   */
  read(relative, tailBytes) {
    const full = path.resolve(this.dir, relative);
    if (!full.startsWith(this.dir + path.sep)) {
      throw new Error("Path is outside the logs folder");
    }
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      throw new Error("Log file not found");
    }
    if (!tailBytes) {
      return fs.readFileSync(full, "utf8");
    }
    const size = fs.statSync(full).size;
    const start = Math.max(0, size - tailBytes);
    const buffer = Buffer.alloc(size - start);
    const fd = fs.openSync(full, "r");
    try {
      fs.readSync(fd, buffer, 0, buffer.length, start);
    } finally {
      fs.closeSync(fd);
    }
    return buffer.toString("utf8");
  }
}

/**
 * Connector log target for stackControl: the connector's output is piped
 * into "node src/cli.js pipe <stack> <connector>", which writes it to the
 * register line by line.
 * @type {import("./stackControl.js").ConnectorLogTarget}
 */
export function pipeLogTarget(stack, connector) {
  return {
    command: process.execPath,
    args: [path.join(ROOT_DIR, "src", "cli.js"), "pipe", stack.name, `connector-${connector.name}`],
  };
}

/**
 * Copies stdin into the register until stdin closes. Used by the "pipe"
 * command; each line gets a timestamp and lands in the file of the day it
 * was read.
 * @param {LogRegister} register
 * @param {string} stack
 * @param {string} source
 * @returns {Promise<void>}
 */
export function pipeStdin(register, stack, source) {
  return new Promise((resolve) => {
    let rest = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      rest += chunk;
      const lines = rest.split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        register.line(stack, source, line);
      }
    });
    process.stdin.on("end", () => {
      if (rest !== "") {
        register.line(stack, source, rest);
      }
      resolve();
    });
  });
}
