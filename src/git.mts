import { existsSync } from 'node:fs'
import {
  type Command,
  flag,
  get,
  type Json,
  list,
  must,
  num,
  type Output,
  parseJson,
  run,
  str,
  UsageError
} from './lib.mts'

const git = (...args: string[]): string => must('git', args).trimEnd()

/** `origin/main`, from origin/HEAD. Guessing a name would give a wrong base without notice. */
function baseRef(): string {
  const result = run('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  if (result.status !== 0 && /not a git repository/.test(result.stderr)) throw new Error('not a git repository')
  if (result.status !== 0) throw new Error('origin/HEAD is not set. Run: git remote set-head origin --auto')
  return result.stdout.trim()
}

/** [behind, ahead] of HEAD against `ref`. */
function aheadBehind(ref: string): [number, number] {
  const [behind, ahead] = git('rev-list', '--left-right', '--count', `${ref}...HEAD`).split(/\s+/).map(Number)
  return [behind, ahead]
}

/** `XY path` entries from `git status --porcelain -z`. A rename keeps its new path. */
function dirtyFiles(cwd?: string): string[] {
  const entries = must('git', [...(cwd ? ['-C', cwd] : []), 'status', '--porcelain', '-z']).split('\0')
  const files: string[] = []
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    if (!entry) continue
    files.push(entry)
    if (/^[RC]|^.[RC]/.test(entry)) index++
  }
  return files
}

interface PrState {
  number: number
  state: string
  draft: boolean
  url: string
}

/** The PR of the current branch, or null when the branch has none. */
function currentPr(): PrState | null {
  const result = run('gh', ['pr', 'view', '--json', 'number,state,isDraft,url'])
  if (result.status !== 0) {
    if (/no (open )?pull requests? found/i.test(result.stderr)) return null
    throw new Error(`gh pr view failed: ${result.stderr.trim().slice(0, 300)}`)
  }
  const view = parseJson(result.stdout)
  return {
    number: num(get(view, 'number')),
    state: str(get(view, 'state')),
    draft: get(view, 'isDraft') === true,
    url: str(get(view, 'url'))
  }
}

const COMMIT_LIMIT = 30

const BASE_HELP = 'Base is origin/HEAD (e.g. origin/main). It does not fetch: run `git fetch` first for fresh counts.'

const branchDiff: Command = {
  name: 'branch diff',
  summary: 'The committed changes of the branch against the default branch',
  usage: 'branch diff [path...]',
  help: [
    BASE_HELP,
    'Compares base...HEAD: committed work only. Paths limit the patch.',
    'Replaces: git diff $(git merge-base origin/main HEAD).'
  ],
  run(positionals): Output {
    const base = baseRef()
    const patch = git('diff', `${base}...HEAD`, '--', ...positionals)
    return { data: { base, diff: patch }, text: patch || `no committed changes vs ${base}` }
  }
}

const branchView: Command = {
  name: 'branch view',
  summary: 'Branch, upstream, ahead/behind the default branch, commits since base, dirty files, PR',
  usage: 'branch view [--stat]',
  help: [
    BASE_HELP,
    '--stat adds the diffstat of base...HEAD (committed work only; dirty files are listed apart).',
    'Replaces: git status -sb + git log base..HEAD + git rev-list --count + git diff --stat + gh pr view.'
  ],
  options: { stat: { type: 'boolean' } },
  run(positionals, values): Output {
    if (positionals.length) throw new UsageError('branch view takes no paths; use `cli-q branch diff <path...>`')
    const base = baseRef()
    const name = git('branch', '--show-current')
    const head = git('rev-parse', '--short', 'HEAD')
    const upstreamResult = run('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
    const upstream = upstreamResult.status === 0 ? upstreamResult.stdout.trim() : ''
    const [upBehind, upAhead] = upstream ? aheadBehind(upstream) : [0, 0]
    const [behind, ahead] = aheadBehind(base)
    const commits = git('log', '--oneline', `-${COMMIT_LIMIT}`, `${base}..HEAD`).split('\n').filter(Boolean)
    const dirty = dirtyFiles()
    const pr = name ? currentPr() : null
    const lines = [
      `${name || '(detached)'}@${head} upstream: ${upstream ? `${upstream} +${upAhead} -${upBehind}` : 'none'}`,
      `vs ${base}: +${ahead} -${behind}`,
      `pr: ${pr ? `#${pr.number} ${pr.state}${pr.draft ? ' DRAFT' : ''} ${pr.url}` : 'none'}`,
      `commits (${ahead}):`,
      ...commits.map(commit => `  ${commit}`),
      ...(ahead > COMMIT_LIMIT ? [`  … ${ahead - COMMIT_LIMIT} more`] : []),
      `dirty (${dirty.length}):`,
      ...dirty.map(file => `  ${file}`)
    ]
    if (flag(values, 'stat')) lines.push(`stat vs ${base}:`, git('diff', '--stat', `${base}...HEAD`))
    return {
      data: {
        branch: name,
        head,
        upstream: upstream ? { name: upstream, ahead: upAhead, behind: upBehind } : null,
        base: { name: base, ahead, behind },
        pr,
        commits,
        dirty
      },
      text: lines.join('\n')
    }
  }
}

interface Worktree {
  path: string
  head: string
  branch: string
  locked: boolean
  prunable: boolean
  current: boolean
  dirty: number | null
  pr: { number: number; state: string } | null
}

function worktrees(): Worktree[] {
  const current = git('rev-parse', '--show-toplevel')
  return git('worktree', 'list', '--porcelain')
    .split('\n\n')
    .filter(Boolean)
    .map(
      block =>
        new Map(
          block.split('\n').map(line => {
            const space = line.indexOf(' ')
            return space === -1 ? [line, ''] : [line.slice(0, space), line.slice(space + 1)]
          })
        )
    )
    .filter(fields => !fields.has('bare'))
    .map(fields => {
      const path = fields.get('worktree') ?? ''
      const prunable = fields.has('prunable')
      return {
        path,
        head: (fields.get('HEAD') ?? '').slice(0, 7),
        branch: (fields.get('branch') ?? '').replace('refs/heads/', ''),
        locked: fields.has('locked'),
        prunable,
        current: path === current,
        dirty: !prunable && existsSync(path) ? dirtyFiles(path).length : null,
        pr: null
      }
    })
}

/** Latest PR per head branch, in one GraphQL call. */
function prsByBranch(branches: string[]): Map<string, { number: number; state: string }> {
  const declarations = branches.map((_, index) => `$b${index}: String!`).join(', ')
  const fields = branches
    .map(
      (_, index) =>
        `b${index}: pullRequests(headRefName: $b${index}, first: 1, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { number state } }`
    )
    .join('\n')
  const query = `query($owner: String!, $repo: String!, ${declarations}) { repository(owner: $owner, name: $repo) { ${fields} } }`
  const page = parseJson(
    must('gh', [
      'api',
      'graphql',
      '-F',
      'owner={owner}',
      '-F',
      'repo={repo}',
      ...branches.flatMap((name, index) => ['-f', `b${index}=${name}`]),
      '-f',
      `query=${query}`
    ])
  )
  const prs = new Map<string, { number: number; state: string }>()
  branches.forEach((name, index) => {
    const node: Json | undefined = list(get(page, 'data', 'repository', `b${index}`, 'nodes'))[0]
    if (node) prs.set(name, { number: num(get(node, 'number')), state: str(get(node, 'state')) })
  })
  return prs
}

const wtList: Command = {
  name: 'wt list',
  summary: 'Worktrees with branch, dirty count, and the PR state of each branch',
  usage: 'wt list',
  help: [
    '* marks the worktree you are in. A MERGED or CLOSED PR means the worktree is likely stale.',
    'PR state comes from one GitHub call; without GitHub it prints "pr: unavailable" and lists the rest.',
    'Read-only. Remove with: git worktree remove <path> (add --force only if the dirty files can go).',
    'Replaces: git worktree list + git -C <path> status per worktree + gh pr list --head per branch.'
  ],
  run(): Output {
    const trees = worktrees()
    const branches = [...new Set(trees.map(tree => tree.branch).filter(Boolean))]
    let prError = ''
    if (branches.length) {
      try {
        const prs = prsByBranch(branches)
        for (const tree of trees) tree.pr = prs.get(tree.branch) ?? null
      } catch (error) {
        prError = error instanceof Error ? error.message.slice(0, 300) : String(error)
      }
    }
    const lines = trees.map(tree => {
      const tags = [tree.locked && 'locked', tree.prunable && 'prunable'].filter(Boolean).join(',')
      const pr = prError ? '' : tree.pr ? ` #${tree.pr.number} ${tree.pr.state}` : tree.branch ? ' no-pr' : ''
      return `${tree.current ? '*' : ' '} ${tree.path} ${tree.branch || `(detached ${tree.head})`} dirty=${tree.dirty ?? '?'}${pr}${tags ? ` [${tags}]` : ''}`
    })
    if (prError) lines.push(`pr: unavailable (${prError})`)
    return { data: { worktrees: trees, ...(prError ? { prError } : {}) }, text: lines.join('\n') }
  }
}

export const gitCommands = [branchView, branchDiff, wtList]
