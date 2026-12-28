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
3. Start a new chat on the computer and pick the agent in the model menu. A chat
   keeps its agent.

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
