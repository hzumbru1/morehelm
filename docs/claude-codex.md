# Claude, Codex, and Gemini

Besides OpenCode, a chat on a paired computer can run Claude, Codex, or Google
Gemini, using that computer's own programs and your own sign-in there.

## Set it up

1. On the computer, install the CLI you want and sign in with it (`claude`,
   `codex login`, or `gemini`). MoreHelm never asks for that sign-in and does
   not read, copy, or store it.
2. Run the MoreHelm installer on that computer again (`install.sh` or
   `install.ps1`). It registers each program it finds:
   - **Claude** installs a pinned ACP adapter that runs your installed `claude`,
     unchanged.
   - **Codex** uses the Codex bundled with its pinned ACP adapter (~400 MB) with
     your sign-in. `--with-codex` (`-WithCodex` on Windows) installs it even if
     `codex` is not yet on `PATH`.
   - **Gemini** uses `@google/gemini-cli`'s native ACP mode (`gemini --acp`)
     directly with zero separate adapter package. `--with-gemini` (`-WithGemini`
     on Windows) installs pinned `@google/gemini-cli` into the MoreHelm prefix
     even if `gemini` is not yet on `PATH`.
3. Pick the agent in Settings → Providers & models (**Your subscriptions**) or
   in the model menu of a new or existing chat.

## Changing agent mid-chat

The new agent is handed earlier messages with your next prompt using a
model-window and attachment-aware budget, and returning to a previously seen
agent sends a compact delta of turns since its last watermark instead of
repeating the full transcript.

## Plan left

When an adapter reports plan usage, MoreHelm persists the latest snapshot for
the computer's owner across hub restarts and supports explicit on-demand
refresh (`POST /api/devices/:deviceId/plan-usage/refresh`). MoreHelm never reads
your CLI credentials or calls provider billing APIs directly.

The updater moves pinned adapters/CLIs to the versions of the updated checkout
on a hub computer. On other computers, re-run the installer.

## Who can use them

Only the person the computer belongs to in MoreHelm. Somebody with access to a
shared computer can still use OpenCode there, but never Claude, Codex, or
Gemini. Full access to a computer includes its terminal, so give it only to
people you would let run your programs.

## What differs from OpenCode

- MoreHelm puts the agent in its asking mode (or plan mode) before each session,
  so the chat's Ask, Accept edits, and Auto settings decide. Rules in the
  computer's own CLI settings that allow something without asking still apply.
- Plan mode uses the agent's native `plan` mode when advertised, falling back
  to MoreHelm's prompt + server-side write guard when not advertised.
- MCP servers set up for a computer in MoreHelm go to OpenCode only. Claude,
  Codex, and Gemini use the MCP servers configured in their own CLI settings.
- MoreHelm's model servers, saved API keys, shared models, and default model do
  not apply.
- Accept edits still asks for every Codex file change.
- Not set up inside a sandbox, or on the hub's own "local" device.
