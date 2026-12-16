# cli-q

`~/.local/bin/cli-q` is a symlink to `bin/cli-q`, so each edit is live at once for all agents on this machine. Node runs the `.mts` files directly; there is no build step.

## Add or change a command

1. Write a `Command` in its group file under `src/`. Add a new group file to `COMMANDS` in `src/main.mts` and in `test/cli.test.mts`.
2. Name it `<noun> <verb>`. Use a verb that other nouns already use (`list`, `view`, `diff`, `search`, `watch`). Add a new verb only when no existing verb fits.
3. Give short output for agents, and exit 0 or 1.
4. Check all arguments before the first call to `gh`, `git`, `deja` or Executor. Throw `UsageError` for bad input. The smoke tests rely on this to run each command with no side effects.
5. Update the command list and the pointer block in `README.md`, and the pointer lines in `~/AGENTS.md`. Agents do not find a command that the pointer does not name.
6. Run `node --test`. The step is done when all tests pass.

## Find new commands

To do a retro, follow [`RETRO.md`](RETRO.md).
