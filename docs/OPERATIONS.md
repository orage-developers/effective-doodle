# Operations: bring the system up and shut it down

The order to start and stop the whole system on a host by hand: Docker, the
template stacks and the watchdog. For start at boot, see
[AUTOSTART.md](AUTOSTART.md). For the first setup, see [SETUP.md](SETUP.md).

In the commands, `$TEMPLATE` is the template-docker folder (for example
`~/scout/template-docker`) and `$WATCHDOG` is this repository's folder.

## Bring everything up

1. Start Docker:

   ```sh
   sudo systemctl start docker.service
   docker info --format '{{.ServerVersion}}'
   ```

2. Start the HQ the stacks connect to, if it runs on this host. Check that it
   answers:

   ```sh
   curl -s <HQ_URL>/health
   ```

3. Start the template stacks. This creates new stacks, starts the containers,
   and enables and starts their units:

   ```sh
   "$TEMPLATE"/start.sh
   "$TEMPLATE"/status.sh
   ```

   `status.sh` must show the container `healthy`, connector and inventory
   `active`, and every agent in HQ.

4. Start the watchdog (only for this session; see AUTOSTART.md for boot):

   ```sh
   cd "$WATCHDOG"
   systemd-run --user --collect --unit effective-doodle \
     --working-directory "$PWD" "$(command -v node)" src/server.js
   curl -s -X POST http://127.0.0.1:8797/check
   ```

   The check adopts the running template stacks (event `adopted`) and writes
   `state/<stack>.env`.

## Shut everything down

Stop in this order: the watchdog first, so it does not restart stacks while
they stop.

1. Stop the watchdog:

   ```sh
   systemctl --user stop effective-doodle
   ```

   If it was installed as a boot service, also keep it from starting again:

   ```sh
   "$WATCHDOG"/scripts/service.sh disable
   ```

2. Stop the template stacks. This disables and stops their units and stops
   the containers. Nothing is deleted:

   ```sh
   "$TEMPLATE"/stop.sh             # every stack
   "$TEMPLATE"/stop.sh <stack>     # one stack
   ```

   With the units disabled, the watchdog treats the stacks as stopped on
   purpose and never restarts them, even after it starts again.

3. Stop the HQ, if it runs on this host.

4. Stop Docker:

   ```sh
   sudo systemctl stop docker.service docker.socket
   ```

   Containers with restart policy `always` or `unless-stopped` come back the
   next time Docker starts. Template containers use `restart: "no"`.

5. Check that nothing is left:

   ```sh
   systemctl --user list-units 'scout-*' 'effective-doodle*' --no-pager
   docker ps
   ```

## Stop one stack only

| Goal | Command |
|---|---|
| Stop it and keep it stopped | `"$TEMPLATE"/stop.sh <stack>` |
| Keep it running but stop watching it | `curl -s -X POST http://127.0.0.1:8797/stacks/<stack>/pause` |
| Watch it again | `curl -s -X POST http://127.0.0.1:8797/stacks/<stack>/resume` |
| Restart it now | `curl -s -X POST http://127.0.0.1:8797/stacks/<stack>/restart` |
