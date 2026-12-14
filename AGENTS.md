# effective-doodle: agent guide

Watchdog, log register and autorestarter for Docker stacks and their
connectors. One Express.js server, no AI. Read files only when the task
needs them.

## Rules

- Write all text in files in English: code, comments, docs, log messages.
- No AI or model calls in this project. Plain code and logic only.
- Keep code readable: never minify. Follow the existing style (ES modules,
  2-space indent, JSDoc types, `// @ts-check` at the top of every source file).
- Never commit `config/stacks.json`, `state/`, `logs/`, `.env` files, host
  paths or keys. The repository is public.
- The watchdog must never reopen what a person closed: respect
  `STATUS=stopped`, `PAUSED=1`, and never start the Docker daemon.
- Stop containers with `docker compose stop`, never `down` or `rm`: keep
  containers, volumes and data.
- Run commands with `execFile` (`src/exec.js`), never through a shell with
  user input. The only shell use is the connector pipe in
  `src/stackControl.js`, where every argument is quoted.
- Use pnpm, not npm or npx.

## Pipeline

plan -> build -> `pnpm typecheck` -> done. Update `docs/SETUP.md` when a
config key, API route, log file or event changes.

## Layout

| File | Role |
|---|---|
| `src/config.js` | Loads and validates `config/stacks.json` (`WATCHDOG_CONFIG`). Expands `~` and `${VAR}`. Finds template-docker stacks (`templates`, `refreshStacks()`). |
| `src/state.js` | Per-stack state file `state/<stack>.env` (KEY=value, atomic writes). |
| `src/docker.js` | Docker CLI: daemon check, containers by Compose project label, compose arguments. |
| `src/systemd.js` | `systemctl --user` start, stop, is-enabled and journal for unit-run connectors. Never enables or disables. |
| `src/processes.js` | `/proc` checks: PID alive, command line, working folder, scan. |
| `src/stackControl.js` | Start, stop and snapshot of one stack. Used by the CLI and the autorestarter. |
| `src/watchdog.js` | Interval checks, PID refresh, grace period, calls `onMissing`. |
| `src/logRegister.js` | Day-folder logs, events JSONL, container log copy, connector pipe, prune. |
| `src/autorestarter.js` | Restart queue, hourly rate limit, `stack` or `all` scope. |
| `src/server.js` | Express API and timers. |
| `src/cli.js` | `stacks`, `start`, `stop`, `snapshot`, `pipe`, `prune`. |
| `scripts/start.sh`, `scripts/stop.sh` | Wrappers around the CLI. |
| `scripts/service.sh` | Boot service: install, enable, disable, uninstall, status of `effective-doodle.service`. |

## State file keys

`STATUS` (`running`, `stopped`, `restarting`), `PAUSED`, `STARTED_AT`,
`STOPPED_AT`, `SNAPSHOT_AT`, `COMPOSE_PROJECT`, `SERVICES`,
`CONTAINER_<SERVICE>_{ID,NAME,PID}`, `CONNECTOR_<NAME>_PID`, `RESTARTS`
(restart times of the last hour), `LAST_RESTART_{AT,REASON,ERROR}`,
`LOGS_SINCE`. Names become keys with `envKey()` in `src/state.js`.

## Template stacks

The main target is template-docker (`<template>/stacks/<name>/`, one Hermes
container plus units `scout-<name>-connector` and `scout-<name>-inventory`).
The units' enabled state is the owner's intent: enabled plus a running
container means adopt; disabled means stopped on purpose. Keep it that way.

## Docs

- Setup: [docs/SETUP.md](docs/SETUP.md)
- Up and down in order: [docs/OPERATIONS.md](docs/OPERATIONS.md)
- Start at boot: [docs/AUTOSTART.md](docs/AUTOSTART.md). Never enable it on a
  host unless the owner asks.
- Plan and design: [docs/PLAN.md](docs/PLAN.md)

## Check a change by hand without Docker

Make a stack with only a connector (a Node script that prints every second)
in a temporary folder, point `WATCHDOG_CONFIG` at it with `intervalMinutes`
`0.1` and `graceSeconds` `2`, run `scripts/start.sh`, start the server on
another port (`WATCHDOG_PORT`), kill the connector and watch
`events.jsonl`: `missing`, `still-missing`, `restart-begin`, `restart-done`.
Stop it with `scripts/stop.sh`.
