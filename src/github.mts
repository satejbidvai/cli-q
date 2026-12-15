import {
  flag,
  get,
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
  const current = parseJson(must('gh', ['pr', 'view', '--json', 'number']))
  return { repo: '{owner}/{repo}', number: str(get(current, 'number')) }
}

const isPrRef = (arg: string): boolean => /^#?\d+$/.test(arg) || PR_URL.test(arg)

/** Comment markdown without HTML comments (bot metadata). */
const body = (item: Json | undefined): string =>
  str(get(item, 'body'))
    .replaceAll(/<!--[\s\S]*?-->/g, '')
    .replaceAll(/\n{3,}/g, '\n\n')
    .trim()

const gh = (...args: string[]): Json => parseJson(must('gh', args))

/** One JSON value per line, from `gh api --paginate --jq '.[]'`. */
const ghLines = (...args: string[]): Json[] =>
  must('gh', args)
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
  comments: { id: number; author: string; body: string }[]
}

const THREADS_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $number) {
    reviewThreads(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes {
      id isResolved isOutdated path line originalLine
      comments(first: 50) { nodes { databaseId author { login } body } } } } } } }`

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
          body: body(comment)
        }))
      })
    }
    if (get(connection, 'pageInfo', 'hasNextPage') !== true) return threads
    cursor = str(get(connection, 'pageInfo', 'endCursor'))
  }
}

const pr: Command = {
  name: 'pr',
  summary: 'PR header, checks, thread counts, files; --diff for the patch',
  usage: 'pr [number|url] [--body] [--wait] [--diff [path-substring...]]',
  help: [
    'No number: the PR of the current branch.',
    '--wait blocks until no check is pending or one fails (gh pr checks --watch --fail-fast), then prints the PR.',
    '  Exits 1 when a check failed. It can take many minutes: give the shell a long timeout.',
    '--diff prints the patch. Extra args keep only files whose path contains one of them.',
    'Replaces: gh pr view --json ... + gh pr diff + gh pr checks [--watch] + sleep loops.'
  ],
  options: { body: { type: 'boolean' }, diff: { type: 'boolean' }, wait: { type: 'boolean' } },
  run(positionals, values): Output {
    const ref = prRef(positionals.find(isPrRef))
    const filters = positionals.filter(arg => !isPrRef(arg))
    const repoArgs = ref.repo.includes('{') ? [] : ['--repo', ref.repo]
    if (flag(values, 'wait')) {
      run('gh', ['pr', 'checks', ref.number, ...repoArgs, '--watch', '--fail-fast', '--interval', '30'], {
        stdio: 'ignore'
      })
    }
    if (flag(values, 'diff')) {
      const patch = must('gh', ['pr', 'diff', ref.number, ...repoArgs])
      const chunks = patch.split(/^(?=diff --git )/m)
      const kept = filters.length ? chunks.filter(chunk => filters.some(f => chunk.split('\n')[0].includes(f))) : chunks
      const text = kept.join('')
      return { data: { number: Number(ref.number), diff: text }, text: text || 'no matching files' }
    }
    const view = gh(
      'pr',
      'view',
      ref.number,
      ...repoArgs,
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
      `threads: ${unresolved} unresolved / ${threads.length} (cli-q threads ${ref.number})`,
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
      text: lines.join('\n'),
      exitCode: flag(values, 'wait') && tally('fail') > 0 ? 1 : 0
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
  const id = COMMENT_ID.exec(arg)?.[1] ?? (/^\d+$/.test(arg) ? arg : undefined)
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

const comment: Command = {
  name: 'comment',
  summary: 'One PR comment with its whole thread and diff hunk',
  usage: 'comment <url|comment-id>',
  help: [
    'Takes a #discussion_r<id>, /changes#r<id>, #issuecomment-<id>, or #pullrequestreview-<id> URL, or a bare review-comment id.',
    'Replaces: gh api .../pulls/comments/<id> + listing the PR comments and filtering by in_reply_to_id.'
  ],
  run(positionals): Output {
    const arg = positionals[0]
    if (!arg) throw new UsageError('comment needs a URL or id')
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

const threads: Command = {
  name: 'threads',
  summary: 'Unresolved review threads of a PR (GraphQL isResolved)',
  usage: 'threads [number|url] [--all] [--reviews]',
  help: [
    '--all adds resolved threads. --reviews adds review summaries and conversation comments (bots skipped).',
    'Each thread starts with r<id>: pass it to `cli-q comment <id>` for the full thread and hunk,',
    'or to `cli-q reply` / `cli-q resolve`.',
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

const reply: Command = {
  name: 'reply',
  summary: 'Reply to a review thread; --resolve also resolves it',
  usage: 'reply <url|comment-id> <body...> [--body-file path] [--resolve]',
  help: [
    'Any comment id in the thread works, e.g. the r<id> from `cli-q threads`.',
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

const resolve: Command = {
  name: 'resolve',
  summary: 'Resolve the review thread of a comment; --undo reopens it',
  usage: 'resolve <url|comment-id> [--undo]',
  help: [
    'Any comment id in the thread works, e.g. the r<id> from `cli-q threads`.',
    'Replaces: gh api graphql reviewThreads (to find the thread node id) + resolveReviewThread.'
  ],
  options: { undo: { type: 'boolean' } },
  run(positionals, values): Output {
    const { root, ref } = reviewComment(positionals[0])
    return setResolved(ref, root, !flag(values, 'undo'))
  }
}

export const githubCommands = [pr, comment, threads, reply, resolve]
