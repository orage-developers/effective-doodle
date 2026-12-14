# effective-doodle

Watchdog, log register and autorestarter for Docker stacks and their
connectors, in one Express.js server. No AI: plain code and logic.

- **Watchdog**: every 10 minutes checks each stack's containers (by Compose
  project label) and connector processes (command and folder, through
  `/proc`). PIDs that changed on their own are written back to the stack's
  `.env` state file.
- **Log register**: stores events, container logs, connector output and
  start/stop output in day folders; deletes folders older than 7 days.
- **Autorestarter**: when something is still missing after a grace period,
  stops and starts the whole stack again, with an hourly rate limit.

```sh
pnpm install
cp config/stacks.example.json config/stacks.json   # edit it
scripts/start.sh --all
pnpm start                                         # http://127.0.0.1:8797
```

- Setup: [docs/SETUP.md](docs/SETUP.md)
- Bring the system up and shut it down: [docs/OPERATIONS.md](docs/OPERATIONS.md)
- Start at boot (off by default): [docs/AUTOSTART.md](docs/AUTOSTART.md)
- Plan and design: [docs/PLAN.md](docs/PLAN.md)
