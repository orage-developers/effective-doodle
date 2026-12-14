# Start at boot

How to make the watchdog, Docker and the template stacks come back by
themselves after the PC boots, and how to turn that off again.

Starting at boot is off by default. Nothing in this repository enables a
service unless you run the commands below.

## What has to start at boot

| Part | Who starts it | Needed for |
|---|---|---|
| Docker daemon | systemd (system service) | The stack containers |
| User services without a login | lingering (`loginctl enable-linger`) | The watchdog and the template units start at boot, not only at login |
| Template units `scout-<stack>-connector` and `scout-<stack>-inventory` | systemd user units, enabled by the template's `setup.sh` | The connectors |
| Watchdog server | systemd user unit `effective-doodle.service` | Checks, logs and restarts |
| Stack containers | the watchdog (`startEnabledStacks`) | Template containers use `restart: "no"`, so they stay down after a boot until something starts them |

## Turn it on

Run these as the user that owns the stacks, from the repository folder.

1. Start Docker at boot (needs sudo):

   ```sh
   sudo systemctl enable docker.service docker.socket
   ```

2. Let the user's services run at boot without a login (needs sudo):

   ```sh
   sudo loginctl enable-linger "$USER"
   ```

3. Let the watchdog start template stacks that are enabled but down. In
   `config/stacks.json`, set `startEnabledStacks` on the template:

   ```json
   "templates": [
     {
       "dir": "~/scout/template-docker",
       "requireHealthy": true,
       "restartWith": "stack",
       "startEnabledStacks": true
     }
   ]
   ```

   A stack whose units are enabled (the template's `start.sh` ran) but whose
   container is down is then marked running (event `enabled-but-down`). The
   next check finds the container missing and the autorestarter starts the
   stack, with the grace period and the hourly rate limit. A stack stopped
   with the template's `stop.sh` has its units disabled and stays down.

4. Install the watchdog as a user service, start it now and at every boot:

   ```sh
   scripts/service.sh enable
   ```

   This writes `~/.config/systemd/user/effective-doodle.service` with the
   paths of this folder and the current `node`. Optional settings
   (`WATCHDOG_PORT`, `WATCHDOG_TOKEN`, variables that `config/stacks.json`
   uses) go in a `.env` file in the repository folder; the unit reads it.
   Run `scripts/service.sh enable` again after moving the folder or changing
   the Node.js version.

5. Check:

   ```sh
   scripts/service.sh status
   journalctl --user -u effective-doodle -f
   curl -s http://127.0.0.1:8797/status
   ```

   `status` must show `enabled`, `active`, linger `yes` and docker `enabled`.

### After a boot

1. Docker and the user services start. The template units start their
   connectors.
2. The watchdog starts and checks at once. If Docker is not up yet, it logs
   `docker-down` and checks again after `intervalMinutes`.
3. For each enabled template stack with its container down: `enabled-but-down`,
   then `missing`, `still-missing` and `restart-done` once the stack runs.
   With the defaults (10 minutes, 90 seconds of grace), the stacks are back
   within about 12 minutes of the boot. Lower `intervalMinutes` for a faster
   start.

## Turn it off

Keep the watchdog from starting at boot (and stop it now):

```sh
scripts/service.sh disable
```

Remove the unit file too:

```sh
scripts/service.sh uninstall
```

Also, if nothing else should start at boot:

```sh
sudo systemctl disable docker.service docker.socket
sudo loginctl disable-linger "$USER"
```

Set `startEnabledStacks` back to `false` (or remove it) if the watchdog
should not start stacks that are down.

The template units stay enabled until the template's `./stop.sh` disables
them. While they are enabled, they start the connectors at login (or at boot
with lingering), even with the watchdog off.

## Run it only by hand

Without the boot service, start the watchdog for this session only:

```sh
systemd-run --user --collect --unit effective-doodle \
  --working-directory "$PWD" "$(command -v node)" src/server.js
```

It stops at logout (without lingering) or reboot, and never comes back by
itself.
