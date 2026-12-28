# MoreHelm Desktop

Tauri v2 shell wrapping the MoreHelm web UI. macOS first; Windows/Linux follow
the same layout.

See [`../../docs/desktop-shell.md`](../../docs/desktop-shell.md) for architecture,
how to build/run it, the keychain design, updater requirements and what is
still missing.

## Quick start (macOS)

```sh
# from the repo root
npm run dev -w apps/desktop     # shell + Vite dev server on :5173, hub on :8787
npm run build -w apps/desktop   # .app + .dmg in apps/desktop/src-tauri/target/release/bundle/
```

First run asks for the hub URL (e.g. your Tailscale hub URL) and signs in. On a
Mac it first offers to install a hub on this computer.
The session token is kept in the OS keychain, never in a plaintext file.
