# cli-q

My personal CLI for coding agents (Cursor, Claude Code, Codex). Each command gives a short answer that saves the agent several `gh` or transcript calls.

## Install

Requires Node 22.18+ and [`gh`](https://cli.github.com/) signed in with `gh auth login`.

```bash
git clone https://github.com/satejbidvai/cli-q.git ~/Work/Personal/cli-q
mkdir -p ~/.local/bin
ln -sfn ~/Work/Personal/cli-q/bin/cli-q ~/.local/bin/cli-q
cli-q --help
```

`~/.local/bin` must be on your `PATH`.

Agents use the tool only when their global instructions name it. Add these lines to your global `AGENTS.md`:

```md
- `cli-q` replaces raw `gh`, transcript searches, and Executor reads of Jira and Harness:
  - PRs, checks and review threads: `cli-q pr|threads|comment|reply|resolve`. To wait for CI: `cli-q pr --wait`
  - Branch vs the default branch, and worktrees: `cli-q branch|wt`
  - Jira tickets and Harness CI failures: `cli-q jira [KEY]`, `cli-q harness <link from cli-q pr>`
  - Past agent sessions (Cursor, Claude Code, Codex, OpenCode): `cli-q history <regex>`
```

## Commands

Run each command inside the repo it is about. Add `--json` for JSON output, and `--help` for full usage.

### PRs and review threads

- **pr**: PR header, labels, checks, thread counts and changed files. `--diff` prints the patch. `--wait` blocks until the checks finish or one fails.
- **threads**: Unresolved review threads of a PR.
- **comment**: One PR comment with its whole thread and diff hunk.
- **reply**: Reply to a review thread. `--resolve` also resolves it.
- **resolve**: Resolve a review thread. `--undo` reopens it.

### Branches and worktrees

- **branch**: Branch, upstream, ahead/behind the default branch, commits since the base, dirty files and the PR. `--stat` and `--diff` compare against the base.
- **wt**: Worktrees with their branch, dirty count and PR state. Read-only.

### Jira and Harness (through Executor)

These commands run `executor call`, the CLI that ships with the Executor desktop app. They only read. Each one saves the whole reply under `/tmp/cli-q/` and prints the path on its last line. The Executor path, Jira site and tool paths are constants at the top of `src/executor.mts`.

- **jira**: A ticket's summary, status, links, description and last comments. With no key, it uses the key in the branch name. `--jql` lists matching issues.
- **harness**: Why a Harness CI run failed: every failed step, and the last lines of each failed log. `--grep` shows matching lines instead.

### Sessions

- **history**: Search past Cursor, Claude Code, Codex and OpenCode sessions of the current repo by what the user asked, or with `--tools`, by what the agent ran.

## Local development

This repo is the source of truth. `~/.local/bin/cli-q` is a symlink to `bin/cli-q`, so edits here are instantly live. Node runs the `.mts` files directly, with no build step.

To add a command, write a `Command` (see `src/lib.mts`) in its group file under `src/`, and add the group to `COMMANDS` in `src/main.mts`. Then update this README and the pointer lines in `~/AGENTS.md`: agents do not find a command that the pointer does not name.

Each command gives short output for agents, supports `--json` and `--help`, exits with 0 or 1, and adds no dependencies.

## Retro

To find new commands, give [`RETRO.md`](RETRO.md) to an agent. It runs `scripts/retro.mts` to count the commands and tools that repeat across all sessions, and then turns the best candidates into commands.
