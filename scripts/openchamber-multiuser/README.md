# OpenChamber multiuser

OpenChamber is single-user. For multiple people, run **one isolated OpenChamber
container per person**, each with its own password, data volumes and Tailscale
HTTPS port. This is isolation, not a shared org/chat space.

```sh
scripts/openchamber-multiuser/add-user.sh alice
scripts/openchamber-multiuser/list-users.sh
scripts/openchamber-multiuser/remove-user.sh alice            # keeps data volumes
scripts/openchamber-multiuser/remove-user.sh alice --purge    # deletes data
```

Each user gets a URL like `https://<host>.<tailnet>.ts.net:8444/` and a
generated UI password, stored in `~/.openchamber/users/<name>.env` (mode 600).
The first container is assigned the next free loopback port and HTTPS port.

## Remote terminals on other machines

OpenChamber has **Remote machines / SSH** and a terminal built in. Add each
machine in the app and use Tailscale SSH or a normal SSH key. The container has
its own SSH volume (`openchamber-<name>-ssh`), so keys and known hosts persist.

## Providers and models

After login: **Settings → Providers**. OpenChamber talks to the OpenCode server
bundled in its image; provider API keys/OAuth and model choices live there.
Use **Settings → Models** for per-session model selection and **Usage** for
tokens/cost/quota.

## Notes

- This is per-person isolation, not shared team chats; each instance owns its
  own sessions and volumes.
- Tailscale must be signed in; the script uses `tailscale serve --bg --https=<port>`.
- Docker image: `ghcr.io/openchamber/openchamber:latest`; pin a version tag for
  reproducibility.
