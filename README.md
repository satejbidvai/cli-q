# cli-q

My personal CLI for coding agents (Cursor, Claude Code, Codex). Each command gives a short answer that saves the agent several `gh` or transcript calls.

## Install

Requires Node 22.18+, [`gh`](https://cli.github.com/) signed in with `gh auth login`, and [`deja`](https://github.com/vshulcz/deja-vu) (`brew install deja-vu`) for `session search`. Do not run `deja install`: `cli-q` only calls `deja search`.

```bash
git clone https://github.com/satejbidvai/cli-q.git ~/Work/Personal/cli-q
mkdir -p ~/.local/bin
ln -sfn ~/Work/Personal/cli-q/bin/cli-q ~/.local/bin/cli-q
cli-q --help
```

`~/.local/bin` must be on your `PATH`.

Agents use the tool only when their global instructions name it. Add these lines to your global `AGENTS.md`:

```md
- `cli-q` replaces raw `gh`, transcript searches, and Executor reads of Jira and Harness. Run `cli-q <noun>` to list its verbs:
  - PRs: `cli-q pr view|diff|watch`. To wait for any PR news (comments, reviews, CI, conflicts, merge): `cli-q pr watch`
  - Review threads: `cli-q thread list|view|reply|resolve`
  - Branch vs the default branch, and worktrees: `cli-q branch view|diff`, `cli-q wt list`
  - Jira tickets and Harness CI failures: `cli-q jira view|search`, `cli-q harness logs <link>`
  - Past agent sessions: `cli-q session search <words>` (by topic) and `cli-q call search <regex>` (exact shell commands, MCP calls and file reads)
```

## Commands

Every command is `cli-q <noun> <verb>`. `cli-q <noun>` lists the verbs of a noun. Run the `pr`, `thread`, `branch` and `wt` commands inside the repo they are about. Add `--json` for JSON output, and `--help` for full usage.

### PRs

- **pr view**: PR header, labels, checks, thread counts and changed files.
- **pr diff**: The patch of a PR. Path arguments keep only the matching files.
- **pr watch**: Blocks until the PR has news, then prints one event per line: new comments and reviews, failed or green CI, conflicts, merge or close. It remembers what it reported, so each run gives only new events.

### Review threads

- **thread list**: Unresolved review threads of a PR.
- **thread view**: The whole thread of a PR comment, with its diff hunk.
- **thread reply**: Reply to a review thread. `--resolve` also resolves it.
- **thread resolve**: Resolve a review thread. `--undo` reopens it.

### Branches and worktrees

- **branch view**: Branch, upstream, ahead/behind the default branch, commits since the base, dirty files and the PR. `--stat` adds the diffstat.
- **branch diff**: The committed changes of the branch against the default branch.
- **wt list**: Worktrees with their branch, dirty count and PR state. Read-only.

### Jira and Harness (through Executor)

These commands run `executor call`, the CLI that ships with the Executor desktop app. They only read. Each one saves the whole reply under `/tmp/cli-q/` and prints the path on its last line. The Executor path, Jira site and tool paths are constants at the top of `src/executor.mts`.

- **jira view**: A ticket's summary, status, links, description and last comments. With no key, it uses the key in the branch name.
- **jira search**: The issues that match a JQL query.
- **harness logs**: Why a Harness CI run failed: every failed step, and the last lines of each failed log. `--grep` shows matching lines instead.

### Sessions

- **session search**: Search past sessions of all agents and projects by topic, ranked by relevance. It calls `deja search` and shows full session ids. `--re` takes a regex.
- **call search**: Search past tool calls of Cursor, Claude Code, Codex and OpenCode in all projects by regex: shell commands, MCP calls and file reads. Use it for what `deja` does not index: it keeps only build, test, git and package commands, and no MCP call arguments.

## Local development

This repo is the source of truth. `~/.local/bin/cli-q` is a symlink to `bin/cli-q`, so edits here are instantly live. Node runs the `.mts` files directly, with no build step.

To add a command, write a `Command` (see `src/lib.mts`) in its group file under `src/`, and add the group to `COMMANDS` in `src/main.mts`. Then update this README and the pointer lines in `~/AGENTS.md`: agents do not find a command that the pointer does not name.

Each command:

- Is named `<noun> <verb>`. Use a verb that the other nouns already use (`list`, `view`, `diff`, `search`, `watch`). Add a new verb only when no existing one fits.
- Gives short output for agents, supports `--json` and `--help`, and exits with 0 or 1.

## Retro

To find new commands, give [`RETRO.md`](RETRO.md) to an agent. It runs `scripts/retro.mts` to count the commands and tools that repeat across all sessions, and then turns the best candidates into commands.
