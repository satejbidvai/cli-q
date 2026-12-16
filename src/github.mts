import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  flag,
  get,
  HOME,
  intOption,
  type Command,
  type Json,
  type Output,
  list,
  must,
  num,
  oneLine,
  option,
  parseJson,
  readText,
  run,
  str,
  UsageError
} from './lib.mts'

const PR_URL = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/

interface PrRef {
  /** `owner/repo`, or the `{owner}/{repo}` placeholders gh fills from the current checkout. */
  repo: string
  number: string
}

function prRef(arg: string | undefined): PrRef {
  const url = arg ? PR_URL.exec(arg) : null
  if (url) return { repo: `${url[1]}/${url[2]}`, number: url[3] }
  if (arg && /^#?\d+$/.test(arg)) return { repo: '{owner}/{repo}', number: arg.replace('#', '') }
  if (arg) throw new UsageError(`not a PR number or URL: ${arg}`)
  const current = gh('pr', 'view', '--json', 'number')
  return { repo: '{owner}/{repo}', number: str(get(current, 'number')) }
}

const isPrRef = (arg: string): boolean => /^#?\d+$/.test(arg) || PR_URL.test(arg)

/** Comment markdown without bot metadata: HTML comments, and Bugbot's button images and footer. */
const body = (item: Json | undefined): string =>
  str(get(item, 'body'))
    .replaceAll(/<!--[\s\S]*?-->/g, '')
    .replaceAll(/<a\b[^>]*>\s*<picture>[\s\S]*?<\/picture>\s*<\/a>/g, '')
    .replaceAll(/<sup>[^\n]*cursor\.com[^\n]*<\/sup>/g, '')
    .replaceAll('&nbsp;', ' ')
    .replaceAll(/<div\b[^>]*>\s*<\/div>/g, '')
    .replaceAll(/\n{3,}/g, '\n\n')
    .trim()

/** stdout of gh. A bare PR number or comment id needs the current checkout to name the repo. */
function ghText(args: string[]): string {
  try {
    return must('gh', args)
  } catch (error) {
    if (error instanceof Error && error.message.includes('not a git repository')) {
      throw new UsageError('not inside a git repo: pass the PR or comment URL, or run inside the repo')
    }
    throw error
  }
}

const gh = (...args: string[]): Json => parseJson(ghText(args))

/** One JSON value per line, from `gh api --paginate --jq '.[]'`. */
const ghLines = (...args: string[]): Json[] =>
  ghText(args)
    .split('\n')
    .filter(Boolean)
    .map(line => parseJson(line))

const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'])

function checkState(check: Json): 'fail' | 'pending' | 'pass' {
  const outcome = str(get(check, 'conclusion')) || str(get(check, 'state'))
  if (FAILED.has(outcome)) return 'fail'
  if (outcome === 'PENDING' || (!outcome && str(get(check, 'status')) !== 'COMPLETED')) return 'pending'
  return 'pass'
}

interface Thread {
  id: string
  resolved: boolean
  outdated: boolean
  path: string
  line: number
  comments: { id: number; author: string; body: string; url: string }[]
}

const THREADS_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $number) {
    reviewThreads(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes {
      id isResolved isOutdated path line originalLine
      comments(first: 50) { nodes { databaseId author { login } body url } } } } } } }`

function fetchThreads(ref: PrRef): Thread[] {
  const [owner, repo] = ref.repo === '{owner}/{repo}' ? ['{owner}', '{repo}'] : ref.repo.split('/')
  const threads: Thread[] = []
  let cursor = ''
  for (;;) {
    const page = gh(
      'api',
      'graphql',
      '-F',
      `owner=${owner}`,
      '-F',
      `repo=${repo}`,
      '-F',
      `number=${ref.number}`,
      ...(cursor ? ['-F', `cursor=${cursor}`] : []),
      '-f',
      `query=${THREADS_QUERY}`
    )
    const connection = get(page, 'data', 'repository', 'pullRequest', 'reviewThreads')
    for (const node of list(get(connection, 'nodes'))) {
      threads.push({
        id: str(get(node, 'id')),
        resolved: get(node, 'isResolved') === true,
        outdated: get(node, 'isOutdated') === true,
        path: str(get(node, 'path')),
        line: num(get(node, 'line')) || num(get(node, 'originalLine')),
        comments: list(get(node, 'comments', 'nodes')).map(comment => ({
          id: num(get(comment, 'databaseId')),
          author: str(get(comment, 'author', 'login')),
          body: body(comment),
          url: str(get(comment, 'url'))
        }))
      })
    }
    if (get(connection, 'pageInfo', 'hasNextPage') !== true) return threads
    cursor = str(get(connection, 'pageInfo', 'endCursor'))
  }
}

const repoArgs = (ref: PrRef): string[] => (ref.repo.includes('{') ? [] : ['--repo', ref.repo])

const prDiff: Command = {
  name: 'pr diff',
  summary: 'The patch of a PR, optionally only some files',
  usage: 'pr diff [number|url] [path-substring...]',
  help: [
    'No number: the PR of the current branch. Path args keep only files whose path contains one of them.',
    'Replaces: gh pr diff + filtering the patch by file.'
  ],
  run(positionals): Output {
    const ref = prRef(positionals.find(isPrRef))
    const filters = positionals.filter(arg => !isPrRef(arg))
    const patch = ghText(['pr', 'diff', ref.number, ...repoArgs(ref)])
    const chunks = patch.split(/^(?=diff --git )/m)
    const kept = filters.length ? chunks.filter(chunk => filters.some(f => chunk.split('\n')[0].includes(f))) : chunks
    const text = kept.join('')
    return { data: { number: Number(ref.number), diff: text }, text: text || 'no matching files' }
  }
}

const prView: Command = {
  name: 'pr view',
  summary: 'PR header, labels, checks, thread counts and changed files',
  usage: 'pr view [number|url] [--body]',
  help: [
    'No number: the PR of the current branch. Prints each failed or pending check with its link.',
    'To wait for CI or reviews, use `cli-q pr watch`.',
    'Replaces: gh pr view --json ... + gh pr checks + the reviewThreads GraphQL query.'
  ],
  options: { body: { type: 'boolean' } },
  run(positionals, values): Output {
    const ref = prRef(positionals[0])
    const view = gh(
      'pr',
      'view',
      ref.number,
      ...repoArgs(ref),
      '--json',
      'number,title,state,isDraft,reviewDecision,headRefName,headRefOid,baseRefName,additions,deletions,url,body,labels,files,statusCheckRollup'
    )
    const labels = list(get(view, 'labels')).map(label => str(get(label, 'name')))
    const checks = list(get(view, 'statusCheckRollup')).map(check => ({
      name: str(get(check, 'name')) || str(get(check, 'context')),
      state: checkState(check),
      url: str(get(check, 'detailsUrl')) || str(get(check, 'targetUrl'))
    }))
    const threads = fetchThreads(ref)
    const unresolved = threads.filter(thread => !thread.resolved).length
    const files = list(get(view, 'files')).map(file => ({
      path: str(get(file, 'path')),
      additions: num(get(file, 'additions')),
      deletions: num(get(file, 'deletions'))
    }))
    const tally = (state: string): number => checks.filter(check => check.state === state).length
    const lines = [
      `#${num(get(view, 'number'))} ${str(get(view, 'state'))}${get(view, 'isDraft') === true ? ' DRAFT' : ''} ${str(get(view, 'reviewDecision')) || 'NO_REVIEW'} ${str(get(view, 'headRefName'))}@${str(get(view, 'headRefOid')).slice(0, 7)}→${str(get(view, 'baseRefName'))} +${num(get(view, 'additions'))} -${num(get(view, 'deletions'))} ${str(get(view, 'url'))}`,
      str(get(view, 'title')),
      ...(labels.length ? [`labels: ${labels.join(', ')}`] : []),
      `checks: ${tally('pass')} pass, ${tally('fail')} fail, ${tally('pending')} pending`,
      ...checks.filter(check => check.state === 'fail').map(check => `  FAIL ${check.name} ${check.url}`),
      ...checks.filter(check => check.state === 'pending').map(check => `  PENDING ${check.name} ${check.url}`),
      `threads: ${unresolved} unresolved / ${threads.length} (cli-q thread list ${ref.number})`,
      `files (${files.length}):`,
      ...files.map(file => `  +${file.additions} -${file.deletions} ${file.path}`)
    ]
    if (flag(values, 'body')) lines.push('body:', body(view))
    return {
      data: {
        number: num(get(view, 'number')),
        title: str(get(view, 'title')),
        state: str(get(view, 'state')),
        reviewDecision: str(get(view, 'reviewDecision')),
        head: str(get(view, 'headRefName')),
        headSha: str(get(view, 'headRefOid')),
        base: str(get(view, 'baseRefName')),
        url: str(get(view, 'url')),
        labels,
        body: body(view),
        checks,
        threads: { unresolved, total: threads.length },
        files
      },
      text: lines.join('\n')
    }
  }
}

const COMMENT_ID = /(?:discussion_r|#r)(\d+)/
const ISSUE_COMMENT = /issuecomment-(\d+)/
const REVIEW = /pullrequestreview-(\d+)/
const API_PR_URL = /repos\/([\w.-]+\/[\w.-]+)\/pulls\/(\d+)$/

interface ReviewComment {
  target: Json
  id: string
  /** The first comment of the thread; GitHub replies only to this id. */
  root: number
  ref: PrRef
}

function reviewComment(arg: string | undefined): ReviewComment {
  if (!arg) throw new UsageError('needs a review-comment URL or id')
  const url = PR_URL.exec(arg)
  const id = COMMENT_ID.exec(arg)?.[1] ?? (/^r?\d+$/.test(arg) ? arg.replace('r', '') : undefined)
  if (!id) throw new UsageError(`no review-comment id in: ${arg}`)
  const target = gh('api', `repos/${url ? `${url[1]}/${url[2]}` : '{owner}/{repo}'}/pulls/comments/${id}`)
  const pull = API_PR_URL.exec(str(get(target, 'pull_request_url')))
  if (!pull) throw new Error(`comment ${id} is not on a pull request`)
  const root = num(get(target, 'in_reply_to_id')) || num(get(target, 'id'))
  return { target, id, root, ref: { repo: pull[1], number: pull[2] } }
}

function setResolved(ref: PrRef, root: number, resolved: boolean): Output {
  const thread = fetchThreads(ref).find(candidate => candidate.comments.some(c => c.id === root))
  if (!thread) throw new Error(`no review thread holds comment ${root}`)
  const state = resolved ? 'resolved' : 'unresolved'
  const data = {
    threadId: thread.id,
    path: thread.path,
    line: thread.line,
    resolved,
    changed: thread.resolved !== resolved
  }
  if (!data.changed) return { data, text: `already ${state}: r${root} ${thread.path}:${thread.line}` }
  const mutation = resolved ? 'resolveReviewThread' : 'unresolveReviewThread'
  gh(
    'api',
    'graphql',
    '-f',
    `threadId=${thread.id}`,
    '-f',
    `query=mutation($threadId: ID!) { ${mutation}(input: { threadId: $threadId }) { thread { isResolved } } }`
  )
  return { data, text: `${state}: r${root} ${thread.path}:${thread.line}` }
}

const human = (item: Json): boolean => !str(get(item, 'user', 'login')).endsWith('[bot]') && body(item).trim() !== ''

const lastLines = (text: string, count: number): string => text.split('\n').slice(-count).join('\n')

const threadView: Command = {
  name: 'thread view',
  summary: 'The whole thread of a PR comment, with its diff hunk',
  usage: 'thread view <url|comment-id>',
  help: [
    'Takes a #discussion_r<id>, /changes#r<id>, #issuecomment-<id>, or #pullrequestreview-<id> URL, or a review-comment id (r<id> or <id>).',
    'Replaces: gh api .../pulls/comments/<id> + listing the PR comments and filtering by in_reply_to_id.'
  ],
  run(positionals): Output {
    const arg = positionals[0]
    if (!arg) throw new UsageError('thread view needs a URL or id')
    const url = PR_URL.exec(arg)
    const repo = url ? `${url[1]}/${url[2]}` : '{owner}/{repo}'
    const issueId = ISSUE_COMMENT.exec(arg)?.[1]
    if (issueId) {
      const issue = gh('api', `repos/${repo}/issues/comments/${issueId}`)
      const text = `@${str(get(issue, 'user', 'login'))} ${str(get(issue, 'html_url'))}\n${body(issue)}`
      return { data: issue, text }
    }
    const reviewId = REVIEW.exec(arg)?.[1]
    if (reviewId && url) {
      const review = gh('api', `repos/${repo}/pulls/${url[3]}/reviews/${reviewId}`)
      const inline = ghLines(
        'api',
        '--paginate',
        `repos/${repo}/pulls/${url[3]}/reviews/${reviewId}/comments`,
        '--jq',
        '.[]'
      )
      const text = [
        `review ${reviewId} @${str(get(review, 'user', 'login'))} ${str(get(review, 'state'))}`,
        body(review),
        ...inline.map(
          c =>
            `- r${num(get(c, 'id'))} ${str(get(c, 'path'))}:${num(get(c, 'line')) || num(get(c, 'original_line'))}\n  ${body(c).replaceAll('\n', '\n  ')}`
        )
      ].join('\n')
      return { data: { review, comments: inline }, text }
    }
    const { target, id, root, ref } = reviewComment(arg)
    const number = ref.number
    const thread = ghLines(
      'api',
      '--paginate',
      `repos/${ref.repo}/pulls/${number}/comments`,
      '--jq',
      `.[] | select(.id == ${root} or .in_reply_to_id == ${root})`
    )
    const line = num(get(target, 'line')) || num(get(target, 'original_line'))
    const text = [
      `#${number} ${str(get(target, 'path'))}:${line} r${root}${get(target, 'line') === null ? ' [outdated]' : ''}`,
      ...thread.map(
        c => `@${str(get(c, 'user', 'login'))}${num(get(c, 'id')) === Number(id) ? ' (linked)' : ''}: ${body(c)}`
      ),
      '--- hunk',
      lastLines(str(get(target, 'diff_hunk')), 12)
    ].join('\n')
    return {
      data: {
        pr: Number(number),
        path: str(get(target, 'path')),
        line,
        rootId: root,
        thread: thread.map(c => ({
          id: num(get(c, 'id')),
          author: str(get(c, 'user', 'login')),
          body: body(c)
        })),
        diffHunk: str(get(target, 'diff_hunk'))
      },
      text
    }
  }
}

const threadList: Command = {
  name: 'thread list',
  summary: 'Unresolved review threads of a PR (GraphQL isResolved)',
  usage: 'thread list [number|url] [--all] [--reviews]',
  help: [
    '--all adds resolved threads. --reviews adds review summaries and conversation comments (bots skipped).',
    'Each thread starts with r<id>: pass it to `cli-q thread view <id>` for the full thread and hunk,',
    'or to `cli-q thread reply` / `cli-q thread resolve`.',
    'Replaces: gh api pulls/<n>/comments + gh api graphql reviewThreads + ad-hoc python filters.'
  ],
  options: { all: { type: 'boolean' }, reviews: { type: 'boolean' } },
  run(positionals, values) {
    const ref = prRef(positionals[0])
    const all = fetchThreads(ref)
    const shown = flag(values, 'all') ? all : all.filter(thread => !thread.resolved)
    const lines = [`#${ref.number} threads: ${all.filter(t => !t.resolved).length} unresolved / ${all.length}`]
    for (const thread of shown) {
      const first = thread.comments.at(0)
      const replies = thread.comments.slice(1)
      const tags = [thread.resolved && 'resolved', thread.outdated && 'outdated'].filter(Boolean).join(',')
      lines.push(
        `r${first?.id ?? 0} ${thread.path}:${thread.line} @${first?.author ?? '?'}${replies.length ? ` +${replies.length} replies` : ''}${tags ? ` [${tags}]` : ''}`,
        `  ${oneLine(first?.body ?? '', 220)}`,
        ...replies.slice(-1).map(reply => `  └ @${reply.author}: ${oneLine(reply.body, 160)}`)
      )
    }
    const withReviews = flag(values, 'reviews')
    const reviews = (
      withReviews ? ghLines('api', '--paginate', `repos/${ref.repo}/pulls/${ref.number}/reviews`, '--jq', '.[]') : []
    )
      .filter(human)
      .map(r => ({ author: str(get(r, 'user', 'login')), state: str(get(r, 'state')), body: body(r) }))
    const conversation = (
      withReviews ? ghLines('api', '--paginate', `repos/${ref.repo}/issues/${ref.number}/comments`, '--jq', '.[]') : []
    )
      .filter(human)
      .map(c => ({ id: num(get(c, 'id')), author: str(get(c, 'user', 'login')), body: body(c) }))
    if (withReviews) {
      lines.push(
        `reviews (${reviews.length}):`,
        ...reviews.map(r => `  @${r.author} ${r.state}: ${oneLine(r.body, 220)}`)
      )
      lines.push(
        `conversation (${conversation.length}):`,
        ...conversation.map(c => `  @${c.author} issuecomment-${c.id}: ${oneLine(c.body, 220)}`)
      )
    }
    const data = { number: Number(ref.number), threads: shown, ...(withReviews ? { reviews, conversation } : {}) }
    return { data, text: lines.join('\n') }
  }
}

const threadReply: Command = {
  name: 'thread reply',
  summary: 'Reply to a review thread; --resolve also resolves it',
  usage: 'thread reply <url|comment-id> <body...> [--body-file path] [--resolve]',
  help: [
    'Any comment id in the thread works, e.g. the r<id> from `cli-q thread list`.',
    'Use --body-file for multi-line markdown, so the shell does not mangle backticks or quotes.',
    'Replaces: gh api -X POST pulls/<n>/comments/<id>/replies + the resolveReviewThread mutation.'
  ],
  options: { 'body-file': { type: 'string' }, resolve: { type: 'boolean' } },
  run(positionals, values): Output {
    const [arg, ...words] = positionals
    const file = option(values, 'body-file')
    const message = file ? readText(file) : words.join(' ')
    if (!message.trim()) throw new UsageError(file ? `empty or missing body file: ${file}` : 'reply needs a body')
    const { root, ref } = reviewComment(arg)
    const posted = gh(
      'api',
      '--method',
      'POST',
      `repos/${ref.repo}/pulls/${ref.number}/comments/${root}/replies`,
      '-f',
      `body=${message}`
    )
    const url = str(get(posted, 'html_url'))
    const resolved = flag(values, 'resolve') ? setResolved(ref, root, true) : undefined
    return {
      data: { id: num(get(posted, 'id')), url, ...(resolved ? { thread: resolved.data } : {}) },
      text: [`replied: ${url}`, ...(resolved ? [resolved.text] : [])].join('\n')
    }
  }
}

const threadResolve: Command = {
  name: 'thread resolve',
  summary: 'Resolve the review thread of a comment; --undo reopens it',
  usage: 'thread resolve <url|comment-id> [--undo]',
  help: [
    'Any comment id in the thread works, e.g. the r<id> from `cli-q thread list`.',
    'Replaces: gh api graphql reviewThreads (to find the thread node id) + resolveReviewThread.'
  ],
  options: { undo: { type: 'boolean' } },
  run(positionals, values): Output {
    const { root, ref } = reviewComment(positionals[0])
    return setResolved(ref, root, !flag(values, 'undo'))
  }
}

const PR_EVENTS = ['review.submitted', 'state.changed', 'head.changed', 'merge_conflict', 'check_suite.status.changed']
  .map(event => `com.github.pull_request.${event}.v1`)
  .join(',')

interface WatchState {
  seen: string[]
  /** Check names of the last commit that went green. */
  checks: string[]
}

function readWatchState(file: string): WatchState {
  try {
    const raw = parseJson(readText(file))
    if (Array.isArray(raw)) return { seen: raw.map(str), checks: [] }
    return { seen: list(get(raw, 'seen')).map(str), checks: list(get(raw, 'checks')).map(str) }
  } catch {
    return { seen: [], checks: [] }
  }
}

/**
 * Right after a push, only the fast checks exist and they pass before CI (e.g. Harness) posts its status.
 * So green needs every check name of the last green commit, or a check list with no change for this long.
 */
const SETTLE_SECONDS = 120

class Watch {
  readonly ref: PrRef
  readonly url: string
  private readonly me: string
  private readonly statePath: string
  private readonly seen: Set<string>
  private greenChecks: string[]

  constructor(arg: string | undefined) {
    const view = gh('pr', 'view', ...(arg ? [arg] : []), '--json', 'number,url')
    this.url = str(get(view, 'url'))
    const match = PR_URL.exec(this.url)
    if (!match) throw new Error(`unexpected PR url: ${this.url}`)
    this.ref = { repo: `${match[1]}/${match[2]}`, number: match[3] }
    this.me = must('gh', ['api', 'user', '--jq', '.login']).trim()
    const cache = path.join(process.env.XDG_CACHE_HOME ?? path.join(HOME, '.cache'), 'cli-q', 'watch')
    mkdirSync(cache, { recursive: true })
    this.statePath = path.join(cache, `${match[1]}_${match[2]}_${match[3]}.json`)
    const state = readWatchState(this.statePath)
    this.seen = new Set(state.seen)
    this.greenChecks = state.checks
  }

  /** Merges with the file, so parallel watches of one PR do not undo each other. */
  save(): void {
    const seen = new Set([...readWatchState(this.statePath).seen, ...this.seen])
    writeFileSync(this.statePath, JSON.stringify({ seen: [...seen].toSorted(), checks: this.greenChecks }))
  }

  /**
   * The events that were not yet reported. Own comments and resolved threads only mark as seen.
   * Marks apply only when the whole snapshot succeeds, so a failed GitHub call loses no event.
   */
  snapshot(): string[] {
    const out: string[] = []
    const marked = new Set<string>()
    const once = (key: string, line: string): void => {
      if (this.seen.has(key) || marked.has(key)) return
      marked.add(key)
      out.push(line)
    }
    const { repo, number } = this.ref
    const view = gh('pr', 'view', number, '--repo', repo, '--json', 'state,headRefOid,mergeable')
    const state = str(get(view, 'state'))
    if (state === 'MERGED' || state === 'CLOSED') return [`${state} ${this.url}`]
    const sha = str(get(view, 'headRefOid'))

    for (const thread of fetchThreads(this.ref)) {
      const where = thread.line ? `${thread.path}:${thread.line}` : thread.path
      for (const c of thread.comments) {
        const key = `c${c.id}`
        if (thread.resolved || c.author === this.me) marked.add(key)
        else once(key, `COMMENT ${c.author || 'ghost'} ${where} ${c.url} :: ${oneLine(c.body)}`)
      }
    }

    for (const c of ghLines('api', '--paginate', `repos/${repo}/issues/${number}/comments`, '--jq', '.[]')) {
      const author = str(get(c, 'user', 'login'))
      const key = `i${num(get(c, 'id'))}`
      if (author === this.me) marked.add(key)
      else once(key, `COMMENT ${author} - ${str(get(c, 'html_url'))} :: ${oneLine(body(c))}`)
    }

    for (const r of ghLines('api', '--paginate', `repos/${repo}/pulls/${number}/reviews`, '--jq', '.[]')) {
      const author = str(get(r, 'user', 'login'))
      const reviewState = str(get(r, 'state'))
      const text = oneLine(body(r))
      const verdict = reviewState === 'APPROVED' || reviewState === 'CHANGES_REQUESTED'
      const key = `r${num(get(r, 'id'))}`
      if (author === this.me || !(verdict || (text && !author.endsWith('[bot]')))) marked.add(key)
      else once(key, `REVIEW ${author} ${reviewState} ${str(get(r, 'html_url'))} :: ${text}`)
    }

    // gh pr checks exits non-zero while checks fail or wait, but still prints the JSON.
    const raw = run('gh', ['pr', 'checks', number, '--repo', repo, '--json', 'name,bucket,link,startedAt,completedAt'])
      .stdout
    const checks = raw.trim() ? list(parseJson(raw)) : []
    for (const c of checks) {
      const bucket = str(get(c, 'bucket'))
      const name = str(get(c, 'name'))
      const link = str(get(c, 'link'))
      if (bucket === 'fail' || bucket === 'cancel') once(`f${sha}:${name}:${link}`, `CI_FAILED ${name} ${link}`)
    }
    if (checks.length && checks.every(c => ['pass', 'skipping'].includes(str(get(c, 'bucket'))))) {
      const names = checks.map(c => str(get(c, 'name')))
      const newest = Math.max(
        ...checks.map(c => Date.parse(str(get(c, 'completedAt')) || str(get(c, 'startedAt'))) || 0)
      )
      const settled = Date.now() - newest >= SETTLE_SECONDS * 1000
      if (settled || (this.greenChecks.length && this.greenChecks.every(name => names.includes(name)))) {
        once(`g${sha}`, `CI_GREEN ${sha}`)
        this.greenChecks = names
      }
    }

    if (str(get(view, 'mergeable')) === 'CONFLICTING') once(`x${sha}`, `CONFLICT ${sha}`)
    for (const key of marked) this.seen.add(key)
    return out
  }

  /** Sleeps up to `seconds`, waking early on a GitHub event. Returns whether `gh event listen` works. */
  async wait(seconds: number, listen: boolean): Promise<boolean> {
    if (listen) {
      const started = Date.now()
      const result = run('gh', ['event', 'listen', '--resource', this.url, '--event', PR_EVENTS, '--timeout', `${seconds}s`])
      if (result.status === 0 || result.status === 8) return true
      seconds -= (Date.now() - started) / 1000
      console.error(`watch: gh event listen unavailable, polling only: ${result.stderr.trim().slice(0, 160)}`)
    }
    await new Promise(resolve => setTimeout(resolve, Math.max(seconds, 0) * 1000))
    return false
  }
}

const prWatch: Command = {
  name: 'pr watch',
  summary: 'Block until a PR has news (comments, reviews, CI, conflicts, merge), print it, and exit',
  usage: 'pr watch [number|url] [--timeout 840] [--interval 90] [--once]',
  help: [
    'No number: the PR of the current branch. Prints one event per line. Run it again after you handle them:',
    '  COMMENT <author> <path:line|-> <url> :: <text>   new review-thread comment or PR comment',
    '  REVIEW <author> <state> <url> :: <text>          review with a verdict or a human summary',
    '  CI_FAILED <check> <url>                          a check failed on the head commit',
    '  CI_GREEN <sha>                                   every check on the head commit passed, after CI posted its checks',
    '  CONFLICT <sha>                                   the branch conflicts with its base',
    '  MERGED <url> / CLOSED <url>                      the PR is done; stop watching',
    '  NO_EVENT                                         --timeout passed with no news; run again',
    '  ERROR <message>                                  GitHub stayed unreachable (exit 1)',
    'Each event prints once: ~/.cache/cli-q/watch remembers what was reported, so a new run or chat continues the watch.',
    'The first run reports the open review comments that already exist.',
    'Waits on `gh event listen`, and takes a snapshot every --interval seconds for commit statuses (Harness) and PR comments.',
    'Give the shell a timeout above --timeout: in Cursor, block_until_ms 900000. In Claude Code (10 min limit), pass --timeout 570.',
    'Replaces: gh pr checks/view + gh api comments/reviews polling loops.'
  ],
  options: { timeout: { type: 'string' }, interval: { type: 'string' }, once: { type: 'boolean' } },
  async run(positionals, values): Promise<Output> {
    const timeout = intOption(values, 'timeout', 840)
    const interval = intOption(values, 'interval', 90)
    const watcher = new Watch(positionals[0])
    const deadline = Date.now() + timeout * 1000
    let listen = true
    for (;;) {
      let events: string[] = []
      let error = ''
      try {
        events = watcher.snapshot()
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught)
        console.error(`watch: ${error}`)
      }
      const remaining = (deadline - Date.now()) / 1000
      if (!events.length && !flag(values, 'once') && remaining > 0) {
        listen = await watcher.wait(Math.max(1, Math.floor(Math.min(interval, remaining))), listen)
        continue
      }
      watcher.save()
      if (!events.length) events = [error ? `ERROR ${oneLine(error)}` : 'NO_EVENT']
      return {
        data: events.map(line => ({ event: line.split(' ')[0], line })),
        text: events.join('\n'),
        exitCode: events[0].startsWith('ERROR') ? 1 : 0
      }
    }
  }
}

export const githubCommands = [prView, prDiff, prWatch, threadList, threadView, threadReply, threadResolve]
