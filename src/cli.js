#!/usr/bin/env node
// @ts-check
// Command line entry used by scripts/start.sh and scripts/stop.sh.
//
//   node src/cli.js stacks              list configured stacks
//   node src/cli.js start <stack|--all> start stacks and write state/<stack>.env
//   node src/cli.js stop <stack|--all>  stop stacks (the watchdog will not reopen them)
//   node src/cli.js snapshot <stack>    rewrite state/<stack>.env from what runs now

import { getStack, loadConfig } from "./config.js";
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
  const [command, target] = process.argv.slice(2);
  const config = loadConfig();
  const store = new StateStore(config.stateDir);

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
          await startStack(stack, config, store);
        } catch (error) {
          failed += 1;
          console.error(`[${stack.name}] start failed: ${/** @type {Error} */ (error).message}`);
        }
      }
      return failed > 0 ? 1 : 0;
    }
    case "stop": {
      let failed = 0;
      for (const stack of pickStacks(config, target)) {
        try {
          await stopStack(stack, config, store);
        } catch (error) {
          failed += 1;
          console.error(`[${stack.name}] stop failed: ${/** @type {Error} */ (error).message}`);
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
    default:
      console.error("Usage: node src/cli.js <stacks|start|stop|snapshot> [stack|--all]");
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
