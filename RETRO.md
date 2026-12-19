# Retro

A retro finds the work that agents repeat across sessions and turns it into `cli-q` commands. Give this file to an agent and tell it to do the steps.

## Steps

1. Run the script. `--since` sets the number of days to read (default 30):

   ```bash
   node scripts/retro.mts --since 30
   ```

   The script reads the sessions of that period from all agents (Cursor, Claude Code, Codex, OpenCode), in all projects. The first line shows the session count per agent; if an agent shows 0 but you used it, its format changed and its source in `src/session.mts` needs a fix. It prints three groups: shell commands, MCP tools and file reads. Each row shows the number of sessions, the number of calls, the number of projects, the signature and one example. Rows with `(cli-q)` already use `cli-q`. Add `--json` for the full data.
2. For each row that does not use `cli-q`, read some of the sessions behind it with `cli-q call search <regex> --since <days> --per-session 20`. Find the question that the agent tried to answer. Do each item in [Checks](#checks).
3. Keep a candidate only if all of these are true:
   - It is not specific to one repo. A command that only one repo needs goes in that repo.
   - It replaces two or more tool calls, or it removes a lookup that agents often get wrong.
   - It works every time, with no hacks and no guessing.
   - An existing command or flag cannot do it. If one can, extend that command.
4. Tell a subagent to do an independent review of the shortlist. Remove the candidates that it rejects with a good reason.
5. Show the final list to the user. Build only the candidates that the user approves.
6. Build each new command with the steps in [`AGENTS.md`](AGENTS.md#add-or-change-a-command).
7. Run `node scripts/retro.mts --min 1 --limit 1000 | rg cli-q` to see how often agents used each `cli-q` command. If agents did not use a command, remove it when the user agrees.

## Checks

- Count the use of a command only from the date that it was added (`git log`). Remove a command only after 2 weeks or more of data.
- Before you count a call that does not use `cli-q`, read the first message of its session. The user can tell the agent to use a different tool.
- When agents do not use a command, run that command with the same input as the session (for example, the same link). The command can reject that input.
- Find lines in `~/AGENTS.md` and in skills that tell agents to use a different tool for a `cli-q` task.

### Open items

- `branch view`: 0 uses from Dec 16 to Dec 19, 2026. Agents ran `git log origin/main..HEAD` and `git status` instead. If agents still do not use it, remove it.
