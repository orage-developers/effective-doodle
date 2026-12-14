#!/usr/bin/env node
// @ts-check
// Command line entry used by scripts/start.sh and scripts/stop.sh.
//
//   node src/cli.js stacks              list configured stacks
//   node src/cli.js start <stack|--all> start stacks and write state/<stack>.env
//   node src/cli.js stop <stack|--all>  stop stacks (the watchdog will not reopen them)
//   node src/cli.js snapshot <stack>    rewrite state/<stack>.env from what runs now
//   node src/cli.js pipe <stack> <src>  copy stdin into the log register
//   node src/cli.js prune               delete logs older than retentionDays

import { getStack, loadConfig } from "./config.js";
import { LogRegister, pipeLogTarget, pipeStdin } from "./logRegister.js";
import { snapshot, startStack, stopStack } from "./stackControl.js";
import { StateStore } from "./state.js";

/**
 * @param {import("./config.js").WatchdogConfig} config
 * @param {string | undefined} target
 * @returns {import("./config.js").StackConfig[]}
 */
function pickStacks(config, target) {
  if (!target) {
    throw new Error("Name a stack, or --all");
  }
  return target === "--all" ? config.stacks : [getStack(config, target)];
}

async function main() {
  const [command, target, source] = process.argv.slice(2);
  const config = loadConfig();
  const store = new StateStore(config.stateDir);
  const register = new LogRegister(config.logsDir, config.retentionDays);

  switch (command) {
    case "stacks":
      for (const stack of config.stacks) {
        console.log(stack.name);
      }
      return 0;
    case "start": {
      let failed = 0;
      for (const stack of pickStacks(config, target)) {
        try {
          register.event("info", stack.name, "start-requested", { by: "cli" });
          await startStack(stack, config, store, { out: register.output(stack.name), logTarget: pipeLogTarget });
        } catch (error) {
          failed += 1;
          register.event("error", stack.name, "start-failed", { error: /** @type {Error} */ (error).message });
        }
      }
      return failed > 0 ? 1 : 0;
    }
    case "stop": {
      let failed = 0;
      for (const stack of pickStacks(config, target)) {
        try {
          register.event("info", stack.name, "stop-requested", { by: "cli" });
          await stopStack(stack, config, store, { out: register.output(stack.name) });
        } catch (error) {
          failed += 1;
          register.event("error", stack.name, "stop-failed", { error: /** @type {Error} */ (error).message });
        }
      }
      return failed > 0 ? 1 : 0;
    }
    case "snapshot":
      for (const stack of pickStacks(config, target)) {
        await snapshot(stack, store);
        console.log(`[${stack.name}] state written to ${store.file(stack.name)}`);
      }
      return 0;
    case "pipe":
      if (!target || !source) {
        throw new Error("Usage: node src/cli.js pipe <stack> <source>");
      }
      await pipeStdin(register, target, source);
      return 0;
    case "prune": {
      const deleted = register.prune();
      console.log(deleted.length > 0 ? `Deleted: ${deleted.join(", ")}` : "Nothing to delete");
      return 0;
    }
    default:
      console.error("Usage: node src/cli.js <stacks|start|stop|snapshot|pipe|prune> [stack|--all]");
      return 2;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(/** @type {Error} */ (error).message);
    process.exitCode = 1;
  },
);
