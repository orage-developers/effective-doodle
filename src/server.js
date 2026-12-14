// @ts-check
// Express server. Listens on 127.0.0.1 only.
//
// Environment:
//   WATCHDOG_HOST    default 127.0.0.1
//   WATCHDOG_PORT    default 8797
//   WATCHDOG_TOKEN   optional; when set every route except /health needs
//                    "Authorization: Bearer <token>"
//   WATCHDOG_CONFIG  optional path to the stacks config

import express from "express";

import { AutoRestarter } from "./autorestarter.js";
import { getStack, loadConfig } from "./config.js";
import { LogRegister } from "./logRegister.js";
import { StateStore } from "./state.js";
import { Watchdog } from "./watchdog.js";

const config = loadConfig();
const store = new StateStore(config.stateDir);
const host = process.env.WATCHDOG_HOST ?? "127.0.0.1";
const port = Number(process.env.WATCHDOG_PORT ?? 8797);
const token = process.env.WATCHDOG_TOKEN ?? "";

const register = new LogRegister(config.logsDir, config.retentionDays);
const restarter = new AutoRestarter(config, store, register);
const watchdog = new Watchdog(config, store, {
  events: register,
  onMissing: (stack, report) => restarter.onMissing(stack, report),
  afterCheck: async () => {
    for (const stack of config.stacks) {
      try {
        await register.collectContainerLogs(stack, store);
      } catch (error) {
        register.event("warn", stack.name, "log-collect-failed", { error: /** @type {Error} */ (error).message });
      }
    }
  },
});

const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const prune = () => {
  try {
    const deleted = register.prune();
    if (deleted.length > 0) {
      register.event("info", "log-register", "pruned", { deleted, retentionDays: config.retentionDays });
    }
  } catch (error) {
    register.event("error", "log-register", "prune-failed", { error: /** @type {Error} */ (error).message });
  }
};

const app = express();
app.disable("x-powered-by");
app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.use((req, res, next) => {
  if (token === "" || req.get("authorization") === `Bearer ${token}`) {
    next();
    return;
  }
  res.status(401).json({ error: "unauthorized" });
});

/**
 * Resolves the :name route parameter to a configured stack or answers 404.
 * @param {import("express").Request} req
 * @param {import("express").Response} res
 * @returns {import("./config.js").StackConfig | null}
 */
function stackParam(req, res) {
  try {
    return getStack(config, String(req.params.name));
  } catch (error) {
    res.status(404).json({ error: /** @type {Error} */ (error).message });
    return null;
  }
}

app.get("/status", (_req, res) => {
  res.json({ watchdog: watchdog.status(), autorestarter: restarter.status() });
});

// Runs a check now (same as the interval, including the grace period).
app.post("/check", async (_req, res) => {
  const reports = await watchdog.checkAll();
  if (reports === null) {
    res.status(409).json({ error: "a check is already running" });
    return;
  }
  res.json(reports);
});

// Checks one stack once, without grace period or restart.
app.get("/stacks/:name/inspect", async (req, res) => {
  const stack = stackParam(req, res);
  if (stack) {
    res.json(await watchdog.inspect(stack));
  }
});

// Pause: the watchdog skips the stack until resume. Nothing is stopped.
app.post("/stacks/:name/pause", (req, res) => {
  const stack = stackParam(req, res);
  if (stack) {
    res.json(store.update(stack.name, { PAUSED: "1" }));
  }
});

app.post("/stacks/:name/resume", (req, res) => {
  const stack = stackParam(req, res);
  if (stack) {
    res.json(store.update(stack.name, { PAUSED: null }));
  }
});

// Manual restart of one stack. Skips the rate limit and the status check.
app.post("/stacks/:name/restart", async (req, res) => {
  const stack = stackParam(req, res);
  if (stack) {
    const result = await restarter.restart(stack, "manual restart from the API", { manual: true });
    res.status(result.result === "failed" ? 500 : 200).json(result);
  }
});

app.get("/logs", (_req, res) => {
  res.json(register.list());
});

// GET /logs/file?path=2026-12-14/events.jsonl&tail=65536
app.get("/logs/file", (req, res) => {
  try {
    const tail = Number(req.query.tail ?? 0);
    res.type("text/plain").send(register.read(String(req.query.path ?? ""), tail > 0 ? tail : undefined));
  } catch (error) {
    res.status(404).json({ error: /** @type {Error} */ (error).message });
  }
});

app.post("/logs/prune", (_req, res) => {
  res.json({ deleted: register.prune() });
});

/** @type {NodeJS.Timeout | null} */
let pruneTimer = null;

app.listen(port, host, () => {
  register.event("info", "server", "listening", { url: `http://${host}:${port}` });
  prune();
  pruneTimer = setInterval(prune, PRUNE_INTERVAL_MS);
  watchdog.start();
});

const shutdown = () => {
  watchdog.stop();
  if (pruneTimer) {
    clearInterval(pruneTimer);
  }
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
