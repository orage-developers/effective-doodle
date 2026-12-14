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

import { getStack, loadConfig } from "./config.js";
import { StateStore } from "./state.js";
import { Watchdog } from "./watchdog.js";

const config = loadConfig();
const store = new StateStore(config.stateDir);
const host = process.env.WATCHDOG_HOST ?? "127.0.0.1";
const port = Number(process.env.WATCHDOG_PORT ?? 8797);
const token = process.env.WATCHDOG_TOKEN ?? "";

const watchdog = new Watchdog(config, store);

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
  res.json(watchdog.status());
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

app.listen(port, host, () => {
  console.log(`effective-doodle listening on http://${host}:${port}`);
  watchdog.start();
});

const shutdown = () => {
  watchdog.stop();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
