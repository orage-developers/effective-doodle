# Setup

How to install, configure and run the watchdog, the log register and the
autorestarter on a Linux host. For the design, see [PLAN.md](PLAN.md).

## Requirements

- Linux (the watchdog reads `/proc`).
- Node.js 22 or later and pnpm.
- Docker with the Compose plugin, for stacks that have containers. The user
  that runs the server must be able to run `docker` without sudo.

## 1. Install

```sh
git clone https://github.com/orage-developers/effective-doodle.git
cd effective-doodle
pnpm install
pnpm typecheck
```

## 2. Configure the stacks

```sh
cp config/stacks.example.json config/stacks.json
```

`config/stacks.json` is git-ignored: it holds host paths. Another path can be
given with `WATCHDOG_CONFIG=/path/to/stacks.json`.

### Template stacks (template-docker)

The default config watches every stack of a template-docker folder:

```json
{
  "templates": [
    { "dir": "~/scout/template-docker", "requireHealthy": true, "restartWith": "stack" }
  ],
  "stacks": []
}
```

For each `stacks/<name>/` with a `docker-compose.yml`, the watchdog watches:

- the container: Compose project `<name>` (the `name:` line of the compose
  file); with `requireHealthy`, an `unhealthy` container counts as missing;
- the connector and the inventory: the processes of the units
  `scout-<name>-connector.service` and `scout-<name>-inventory.service`. A
  process matches when it runs `<template>/connector/connector.js` (or
  `openclaw-inventory.js`) with this stack's
  `stacks/<name>/connection/connector.env`, inside `<template>/connector/`.

The template folder is read again on every check: stacks that `setup.sh`
creates later are watched without a server restart.

How the template's scripts map to the watchdog:

| Template action | Watchdog |
|---|---|
| `./start.sh` (units enabled, container running) | The next check adopts the stack: it writes `state/<name>.env` with the container and connector PIDs and `STATUS=running` (event `adopted`). |
| `./stop.sh` (units disabled) | The stack is marked stopped (event `stopped-by-owner`) and never restarted. |
| A connector dies and its unit brings it back (`Restart=on-failure`) | New PID written to the `.env` (event `pids-refreshed`). No restart. |
| A connector or the container stays down | Autorestarter after `graceSeconds`. |

| Key | Default | Meaning |
|---|---|---|
| `dir` | required | The template-docker folder. |
| `stacksDir` | `<dir>/stacks` | Where the stack folders are. |
| `connectorDir` | `<dir>/connector` | The connector code the units run. |
| `requireHealthy` | `true` | Treat an `unhealthy` container as missing. |
| `startEnabledStacks` | `false` | Start a stack whose units are enabled but whose container is down (after a reboot). See [AUTOSTART.md](AUTOSTART.md). |
| `restartWith` | `"stack"` | `"stack"`: stop and start only the failing stack (`systemctl --user stop/start` of its two units, `docker compose stop/up -d`). `"start.sh"`: run the template's `start.sh`, which sets up and starts every stack again. |

The watchdog starts and stops units but never enables or disables them: what
starts at login stays the template's choice.

### Global settings

| Key | Default | Meaning |
|---|---|---|
| `intervalMinutes` | `10` | Time between two watchdog checks. |
| `graceSeconds` | `90` | Wait before the second check of a stack with something missing. If it comes back by itself in that time, nothing restarts. |
| `retentionDays` | `7` | Day folders in `logs/` older than this are deleted (checked every hour). |
| `maxRestartsPerHour` | `3` | Automatic restarts per stack per hour. Above it the watchdog only logs `restart-rate-limited`. |
| `restartScope` | `"stack"` | `"stack"`: restart only the failing stack. `"all"`: restart every running stack. |
| `startTimeoutSeconds` | `180` | Wait for containers to run (and be healthy when required) after `docker compose up`. |
| `stopTimeoutSeconds` | `20` | Wait after SIGTERM before SIGKILL for a connector the watchdog started itself. |
| `stateDir` | `./state` | Where the per-stack `.env` state files live. |
| `logsDir` | `./logs` | Where the log register writes. |

### Other stacks

Stacks that are not made by the template go in `stacks`. See
`config/stacks.custom.example.json`:

```json
{
  "name": "my-stack",
  "dir": "~/stacks/my-stack",
  "compose": {
    "project": "my-stack",
    "files": ["docker-compose.yml"],
    "profiles": [],
    "services": []
  },
  "requireHealthy": false,
  "connectors": [
    {
      "name": "connector",
      "command": "node",
      "args": ["connector.js", "--env-file", "${MY_STACK_ENV_FILE}"],
      "cwd": "~/stacks/my-stack/connector",
      "match": ["connector.js", "${MY_STACK_ENV_FILE}"],
      "env": {}
    }
  ]
}
```

- `name`: letters, digits, `_`, `.`, `-`. Used for `state/<name>.env` and
  `logs/<day>/<name>/`. Must not repeat a template stack name.
- `dir`: the stack folder. `~` and `${VAR}` are expanded; an unset variable
  is an error.
- `compose.project`: the Compose project name. Containers are found by the
  label `com.docker.compose.project`, so recreated containers are found too.
- `compose.services`: services to start and watch. Empty: every service that
  runs after `docker compose up`.
- Leave out `compose` for a stack that has only host connectors.
- Connector `cwd`: the process must run in this folder or below it.
- Connector `match`: one text or a list; the command line must contain all
  of them. Make it unique per connector (script path plus env file), so
  connectors of different stacks are never mistaken for each other.
- Connector `unit` (optional): a systemd user unit that runs the connector.
  With it, start and stop use `systemctl --user` and logs come from the
  unit's journal. Without it, `start.sh` starts the process itself.
- Connector `env`: extra environment variables. Do not put keys here; use
  the connector's own `--env-file`.

## 3. Start the stacks

Template stacks: run the template's own `./start.sh`. The watchdog adopts
them on its next check, or at once with `POST /check` (see the table above).

Other stacks, or a template stack from this tool:

```sh
scripts/start.sh my-stack       # one stack
scripts/start.sh --all          # every stack in the config
```

`start.sh` runs `docker compose up -d`, waits for the containers, starts the
connectors that are not already running (detached, output piped to the log
register), and writes `state/<stack>.env`:

```dotenv
STATUS=running
STARTED_AT=2026-12-14T16:51:20.338Z
COMPOSE_PROJECT=blank-docker-1
SERVICES=hermes
CONTAINER_HERMES_ID=21d8a91596de
CONTAINER_HERMES_NAME=blank-docker-1
CONTAINER_HERMES_PID=41333
CONNECTOR_CONNECTOR_PID=41066
CONNECTOR_INVENTORY_PID=41067
```

The watchdog watches only stacks with `STATUS=running`.

## 4. Start the server

```sh
pnpm start
```

| Variable | Default | Meaning |
|---|---|---|
| `WATCHDOG_HOST` | `127.0.0.1` | Listen address. Keep it on loopback. |
| `WATCHDOG_PORT` | `8797` | Listen port. |
| `WATCHDOG_TOKEN` | none | When set, every route except `/health` needs `Authorization: Bearer <token>`. |
| `WATCHDOG_CONFIG` | `config/stacks.json` | Config path. |

The server runs a check at once, then every `intervalMinutes`.

To keep it running for this session only:

```sh
systemd-run --user --collect --unit effective-doodle \
  --working-directory "$PWD" "$(command -v node)" src/server.js

journalctl --user -u effective-doodle -f
systemctl --user stop effective-doodle
```

To start it at every boot, see [AUTOSTART.md](AUTOSTART.md)
(`scripts/service.sh enable`). To bring the whole system up or shut it down
in order, see [OPERATIONS.md](OPERATIONS.md).

## 5. Stop a stack

```sh
scripts/stop.sh my-stack
scripts/stop.sh --all
```

For template stacks, the template's `./stop.sh` is the usual way: it
disables the units, and the watchdog then leaves the stack alone.

`stop.sh` stops the connectors (`systemctl --user stop` for units, else
SIGTERM, then SIGKILL), runs
`docker compose stop` (containers and data are kept) and sets
`STATUS=stopped`. The watchdog never reopens a stopped stack. Start it again
with `start.sh`.

Containers with restart policy `always` or `unless-stopped` come back when
the Docker daemon starts. That is Docker's behaviour, not the watchdog's.

## 6. API

| Method and path | What it does |
|---|---|
| `GET /health` | `{ ok: true }`. No token needed. |
| `GET /status` | Last report per stack, state files, next check time, restarts in the last hour. |
| `GET /stacks` | Configured stacks with their state. |
| `POST /check` | Runs a full check now (with grace period and restarts). |
| `GET /stacks/:name/inspect` | Checks one stack once, no grace period, no restart. |
| `POST /stacks/:name/restart` | Restarts one stack now. Skips the rate limit. |
| `POST /stacks/:name/pause` | The watchdog skips the stack. Nothing is stopped. |
| `POST /stacks/:name/resume` | Watches the stack again. |
| `GET /logs` | Every log file with size and time. |
| `GET /logs/file?path=<relative>&tail=<bytes>` | Reads one log file (optionally its last bytes). |
| `POST /logs/prune` | Deletes logs older than `retentionDays` now. |

```sh
curl -s http://127.0.0.1:8797/status | jq
curl -s -X POST http://127.0.0.1:8797/stacks/blank-docker-1/pause
```

## 7. Logs

```
logs/
  2026-12-14/
    events.jsonl                     watchdog and restart events, one JSON per line
    blank-docker-1/
      control.log                    start, stop and restart output
      container-hermes.log           container logs since the last check
      connector-connector.log        connector output (unit journal for template stacks)
      connector-inventory.log        inventory output
```

- Every line lands in the folder of the day it was saved, so long-running
  connectors rotate daily by themselves.
- Day folders older than `retentionDays` (7) are deleted at server start and
  every hour. `node src/cli.js prune` does the same by hand.
- Container logs are copied after each check with
  `docker logs --since <last copy> --until <now>`, so nothing is copied twice.

Events to look for in `events.jsonl`:

| Event | Meaning |
|---|---|
| `adopted` | A template stack started by the template's `start.sh` is now watched. |
| `stopped-by-owner` | A template stack's units were disabled (template `stop.sh`); it is not restarted. |
| `pids-refreshed` | A container or connector restarted by itself; the state file has its new PID. No restart. |
| `missing` | Something is missing; second check after `graceSeconds`. |
| `recovered-alone` | It came back during the grace period. No restart. |
| `still-missing` | Still missing; the autorestarter runs. |
| `restart-begin` / `restart-done` / `restart-failed` | Autorestarter result. |
| `restart-covered` | Another stack of the same template just ran `start.sh`, which restarted this one too. |
| `restart-rate-limited` | Too many restarts in the last hour; fix the stack by hand. |
| `docker-down` | The Docker daemon is not running. The watchdog never starts it. |
| `enabled-but-down` | With `startEnabledStacks`: the stack's units are enabled but its container is down; the autorestarter will start it. |

## 8. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Config uses ${X} but the variable is not set` | Export the variable before `start.sh` and before the server, or write the path in the config. |
| Stack always `skipped` | No `state/<stack>.env`, or `STATUS` is not `running`. Run `scripts/start.sh <stack>`. For a template stack, `GET /status` shows the reason: units disabled, or the container is not running (run the template's `./start.sh`). |
| A connector shows `missing` but runs | Its working folder is not under `cwd`, or its command line does not contain `match`. Check `ls -l /proc/<pid>/cwd` and `cat /proc/<pid>/cmdline`. |
| `restart-rate-limited` every check | The stack fails right after each start. Read `logs/<day>/<stack>/control.log` and the connector log, fix it, then `POST /stacks/<stack>/restart`. |
| `docker-down` | Start Docker by hand if you want the stacks back; the watchdog will not. |
