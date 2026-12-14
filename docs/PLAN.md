# Plan: watchdog, log register and autorestarter

## Goal

Keep every Scout Docker stack and its connectors running on a host, without
AI: plain code and logic in one Express.js server.

- **Watchdog**: every 10 minutes it checks the Docker containers and the
  connector processes of every watched stack.
- **Log register**: stores every log (watchdog events, restart output,
  container logs, connector output) and deletes logs older than 7 days.
- **Autorestarter**: when the watchdog finds a missing process, it starts the
  whole system of that stack again (containers and connectors).

## Non-goals

- No AI, no model calls.
- Not tied to one container or one connector: any number of stacks, each with
  any number of containers and connectors, from one config file.

## Flow

```
start.sh <stack|--all>
  docker compose up -d            (containers)
  spawn connectors (detached)     (host processes, output piped to the log register)
  snapshot  -> state/<stack>.env  (container ids + PIDs, connector PIDs)

Express server (every intervalMinutes, default 10)
  watchdog.checkAll()
    for each stack with state/<stack>.env (not paused, not stopped):
      containers: compose project label -> running? PID changed? -> refresh env
      connectors: stored PID alive and command matches?
                  else scan /proc for the command inside the connector folder
                  found with a new PID -> refresh env
                  not found -> missing
    missing -> wait graceSeconds -> check again -> still missing
      -> autorestarter.restart(stack)
           stop (connectors + docker compose stop) -> start -> new snapshot
  logRegister.collect()  (container logs since the last check)

Every hour: logRegister.prune()  (deletes day folders older than retentionDays)
```

## Improvements over a plain PID check

- A PID alone can be reused by another process. The watchdog checks that the
  PID still runs the expected command, and for connectors that it runs inside
  the expected folder (`/proc/<pid>/cwd`).
- When a stored PID is gone, the watchdog first looks for the same command in
  the same folder. If a connector or container restarted on its own (new PID),
  the watchdog updates that stack's `.env` and does not restart anything.
- Each stack has its own state file, so a restart of one stack never touches
  the PIDs of the others.
- Containers are found by their Docker Compose project label, not by name, so
  recreated containers (new id, new PID) are still found.
- A grace period before restarting lets stacks that heal themselves (for
  example a gateway restart that briefly kills its sidecars) come back first.
- Rate limit: at most `maxRestartsPerHour` restarts per stack, so a broken
  stack does not loop forever.
- `stop.sh` marks a stack as stopped: the watchdog never reopens a stack that
  a person closed on purpose. If Docker itself is down, the watchdog logs it
  and does not start Docker.

## Template stacks

The stacks are made by template-docker: `<template>/stacks/<name>/` with one
Hermes container and two systemd user units (connector and inventory). The
config names the template folder; the watchdog finds its stacks on every
check, adopts the ones the template's `start.sh` started, and leaves alone
the ones its `stop.sh` stopped (units disabled). A unit that brings its
connector back by itself only refreshes the PID in the `.env`.

## Decisions

- Restart scope: `stack` by default (only the failing stack restarts, so
  healthy stacks keep their running chats). `restartScope: "all"` restarts
  every watched stack.
- Containers are stopped with `docker compose stop`, never `down`: containers,
  volumes and data stay.
- The server listens on `127.0.0.1` only. An optional bearer token protects
  the API.
- JavaScript (ES modules) with JSDoc types, checked by `tsc --checkJs`.

## Commits

1. Plan
2. GitHub setup
3. Project setup
4. Watchdog
5. Log register
6. Autorestarter
7. Typecheck
8. Setup docs in `./docs`
9. Agent preparation
