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

import { loadConfig } from "./config.js";
import { StateStore } from "./state.js";

const config = loadConfig();
const store = new StateStore(config.stateDir);
const host = process.env.WATCHDOG_HOST ?? "127.0.0.1";
const port = Number(process.env.WATCHDOG_PORT ?? 8797);
const token = process.env.WATCHDOG_TOKEN ?? "";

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

app.get("/stacks", (_req, res) => {
  res.json(
    config.stacks.map((stack) => ({
      name: stack.name,
      dir: stack.dir,
      compose: stack.compose?.project ?? null,
      connectors: stack.connectors.map((connector) => connector.name),
      state: store.read(stack.name),
    })),
  );
});

app.listen(port, host, () => {
  console.log(`effective-doodle listening on http://${host}:${port}`);
});
