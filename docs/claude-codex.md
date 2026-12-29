# Claude and Codex

Besides OpenCode, a chat on a paired computer can run Claude or Codex, using
that computer's own programs and your own sign-in there.

## Set it up

1. On the computer, install the `claude` or `codex` program and sign in with it
   (`claude`, or `codex login`). MoreHelm never asks for that sign-in and does
   not read, copy or store it.
2. Run the MoreHelm installer on that computer again (`install.sh` or
   `install.ps1`). It adds a pinned adapter for each program it finds:
   - Claude runs your installed `claude`, unchanged.
   - Codex uses the Codex that comes with its adapter (about 400 MB), with your
     sign-in. `--with-codex` (`-WithCodex` on Windows) installs it although
     `codex` is not on the PATH.
3. Pick the agent in the model menu, on a new chat or in one you have.

## Changing agent mid-chat

The new agent is handed the earlier messages with your next message: your first
request, the latest turns and what the commands and edits did, as far as they fit
a fixed budget. The chat says when some were left out. Claude, Codex and a chat
that has changed agent also get them back when the agent's session has expired.

## Plan left

The model menu of a Claude or Codex chat shows how much of the plan is left, to
the computer's owner only. It is what the agent's adapter reports while it runs:
MoreHelm does not read your sign-in or ask the provider itself, so nothing shows
until the agent has said something, and the hub forgets it when it restarts.

The updater moves the adapters to their pinned versions on a hub computer. On
other computers, re-run the installer.

## Who can use them

Only the person the computer belongs to in MoreHelm. Somebody with access to a
shared computer can still use OpenCode there, but not Claude or Codex.
Full access to a computer includes its terminal, so give it only to people you
would let run your programs.

## What differs from OpenCode

- MoreHelm puts the agent in its asking mode (or plan mode) before each session,
  so the chat's Ask, Accept edits and Auto settings decide. Rules in the
  computer's own Claude or Codex settings that allow something without asking
  still apply.
- Plan mode is the agent's own. MoreHelm refuses what it asks to run while
  planning.
- MCP servers set up for a computer in MoreHelm go to OpenCode only. Claude and
  Codex use the servers set up in their own programs.
- MoreHelm's model servers, saved API keys, shared models and default model do
  not apply.
- Accept edits still asks for every Codex file change.
- Not set up inside a sandbox, or on the hub's own "local" device.
