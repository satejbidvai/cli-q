# Retro

A retro finds the work that agents repeat across sessions and turns it into `cli-q` commands. Give this file to an agent and tell it to do the steps.

## Steps

1. Run the script. `--since` sets the number of days to read (default 30):

   ```bash
   node scripts/retro.mts --since 30
   ```

   The script reads the sessions of that period from all agents (Cursor, Claude Code, Codex, OpenCode), in all projects. The first line shows the session count per agent; if an agent shows 0 but you used it, its format changed and its source in `src/session.mts` needs a fix. It prints three groups: shell commands, MCP tools and file reads. Each row shows the number of sessions, the number of calls, the number of projects, the signature and one example. Rows with `(cli-q)` already use `cli-q`. Add `--json` for the full data.
2. For each row that does not use `cli-q`, read some of the sessions behind it with `cli-q history search --tools <regex>` (run from `~` to search all projects). Find the question that the agent tried to answer.
3. Keep a candidate only if all of these are true:
   - It is not specific to one repo. A command that only one repo needs goes in that repo.
   - It replaces two or more tool calls, or it removes a lookup that agents often get wrong.
   - It works every time, with no hacks and no guessing.
   - An existing command or flag cannot do it. If one can, extend that command.
4. Tell a subagent to do an independent review of the shortlist. Remove the candidates that it rejects with a good reason.
5. Show the final list to the user. Build only the candidates that the user approves.
6. For each new command, obey the rules in [Local development](README.md#local-development): short output for agents, `--json`, `--help`, exit code 0 or 1, no new dependencies. Update `README.md` and the pointer lines in `~/AGENTS.md`.
7. Run `node scripts/retro.mts --min 1 -n 1000 | rg cli-q` to see how often agents used each `cli-q` command. If agents did not use a command, remove it when the user agrees.
