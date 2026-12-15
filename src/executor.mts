import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import {
  type Command,
  get,
  type Json,
  list,
  num,
  oneLine,
  option,
  type Output,
  parseJson,
  run,
  str,
  UsageError
} from './lib.mts'

/** Org-specific values. Change them here when Executor, a connection, or the Jira site changes. */
const EXECUTOR = '/Applications/Executor.app/Contents/Resources/executor/executor'
const JIRA_TOOLS = ['tools', 'atlassian_mcp', 'org', 'localatlassianmcp']
const JIRA_SITE = 'aurasell.atlassian.net'
const JIRA_PROJECTS = ['ROC']
const HARNESS_DIAGNOSE = ['tools', 'harness_mcp', 'org', 'harnessaurasell', 'harness_diagnose']
const SAVE_DIR = '/tmp/cli-q'

/**
 * Run `executor call <path...> <json>` (the CLI bundled with Executor v1) and keep its whole reply in
 * `SAVE_DIR/<name>.json`, so a trimmed view never hides data.
 * The CLI exits 0 on failure too; `ok: false` in its JSON is the failure signal.
 */
function callTool(toolPath: string[], input: Json, name: string): { text: string; file: string } {
  if (!existsSync(EXECUTOR)) throw new Error(`Executor CLI not found at ${EXECUTOR}`)
  const tool = toolPath.slice(1).join('.')
  const file = path.join(SAVE_DIR, `${name.replaceAll(/[^\w.-]/g, '_')}.json`)
  mkdirSync(SAVE_DIR, { recursive: true })
  // The CLI stops after 64 KB when stdout is a pipe, so its stdout goes straight to the file.
  const out = openSync(file, 'w')
  let result
  try {
    result = spawnSync(EXECUTOR, ['call', ...toolPath, JSON.stringify(input)], {
      stdio: ['ignore', out, 'pipe'],
      encoding: 'utf8'
    })
  } finally {
    closeSync(out)
  }
  const raw = readFileSync(file, 'utf8')
  let reply: Json
  try {
    reply = parseJson(raw)
  } catch {
    throw new Error(`executor call ${tool} printed no JSON (exit ${result.status}): ${(result.stderr || raw).trim().slice(0, 300)}`)
  }
  if (get(reply, 'ok') !== true) {
    throw new Error(
      `executor call ${tool}: ${str(get(reply, 'error', 'code'))} ${oneLine(str(get(reply, 'error', 'message')), 400)}`
    )
  }
  const text = list(get(reply, 'data', 'content'))
    .filter(block => str(get(block, 'type')) === 'text')
    .map(block => str(get(block, 'text')))
    .join('\n')
  return { text, file }
}

const BRANCH_KEY = new RegExp(`\\b(?:${JIRA_PROJECTS.join('|')})-\\d+`, 'i')
const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9]+-\d+$/
const ISSUE_FIELDS = [
  'summary',
  'status',
  'issuetype',
  'priority',
  'assignee',
  'parent',
  'labels',
  'description',
  'comment',
  'issuelinks',
  'attachment'
]
const SHOWN_COMMENTS = 5

function issueLink(link: Json): string {
  const outward = get(link, 'outwardIssue')
  const other = outward ?? get(link, 'inwardIssue')
  const relation = str(get(link, 'type', outward ? 'outward' : 'inward'))
  return `${relation} ${str(get(other, 'key'))} [${str(get(other, 'fields', 'status', 'name'))}] ${oneLine(str(get(other, 'fields', 'summary')), 120)}`
}

function ticket(key: string): { data: Json; text: string } {
  const { text, file } = callTool(
    [...JIRA_TOOLS, 'getjiraissue'],
    { cloudId: JIRA_SITE, issueIdOrKey: key, responseContentFormat: 'markdown', fields: ISSUE_FIELDS },
    `jira-${key}`
  )
  const issue = parseJson(text)
  const fields = get(issue, 'fields')
  const comments = list(get(fields, 'comment', 'comments')).map(comment => ({
    author: str(get(comment, 'author', 'displayName')),
    created: str(get(comment, 'created')).slice(0, 10),
    body: str(get(comment, 'body')).trim()
  }))
  const data = {
    key: str(get(issue, 'key')),
    summary: str(get(fields, 'summary')),
    type: str(get(fields, 'issuetype', 'name')),
    status: str(get(fields, 'status', 'name')),
    priority: str(get(fields, 'priority', 'name')),
    assignee: str(get(fields, 'assignee', 'displayName')),
    parent: get(fields, 'parent')
      ? { key: str(get(fields, 'parent', 'key')), summary: str(get(fields, 'parent', 'fields', 'summary')) }
      : null,
    labels: list(get(fields, 'labels')).map(label => str(label)),
    links: list(get(fields, 'issuelinks')).map(issueLink),
    attachments: list(get(fields, 'attachment')).map(file => str(get(file, 'filename'))),
    description: str(get(fields, 'description')).trim(),
    comments,
    savedTo: file
  }
  const shown = comments.slice(-SHOWN_COMMENTS)
  const lines = [
    `${data.key} ${data.type} [${data.status}] ${data.priority} @${data.assignee || 'unassigned'}`,
    data.summary,
    ...(data.parent ? [`parent: ${data.parent.key} ${data.parent.summary}`] : []),
    ...(data.labels.length ? [`labels: ${data.labels.join(', ')}`] : []),
    ...(data.links.length ? ['links:', ...data.links.map(link => `  ${link}`)] : []),
    ...(data.attachments.length ? [`attachments: ${data.attachments.join(', ')}`] : []),
    'description:',
    data.description || '(none)',
    `comments (${comments.length}${comments.length > shown.length ? `, last ${shown.length}` : ''}):`,
    ...shown.map(comment => `@${comment.author} ${comment.created}:\n${comment.body}`),
    `full json: ${data.savedTo}`
  ]
  return { data, text: lines.join('\n') }
}

function search(jql: string, limit: number): Output {
  const { text, file: savedTo } = callTool(
    [...JIRA_TOOLS, 'searchjiraissuesusingjql'],
    { cloudId: JIRA_SITE, jql, maxResults: limit, fields: ['summary', 'status', 'issuetype', 'assignee'] },
    'jira-search'
  )
  const page = parseJson(text)
  const issues = list(get(page, 'issues')).map(issue => ({
    key: str(get(issue, 'key')),
    type: str(get(issue, 'fields', 'issuetype', 'name')),
    status: str(get(issue, 'fields', 'status', 'name')),
    assignee: str(get(issue, 'fields', 'assignee', 'displayName')),
    summary: str(get(issue, 'fields', 'summary'))
  }))
  const more = get(page, 'isLast') === false
  const lines = [
    `${issues.length} issues${more ? ` (more exist: raise -n)` : ''}`,
    ...issues.map(
      issue =>
        `${issue.key} [${issue.status}] ${issue.type} @${issue.assignee || 'unassigned'} ${oneLine(issue.summary, 140)}`
    ),
    `full json: ${savedTo}`
  ]
  return { data: { issues, more, savedTo }, text: lines.join('\n') }
}

const EXECUTOR_HELP = 'Read-only. Runs `executor call` with the Executor desktop app CLI.'

const jiraSearch: Command = {
  name: 'jira search',
  summary: 'Jira issues that match a JQL query, one per line, via Executor',
  usage: 'jira search <jql...> [-n 20]',
  help: [
    '-n sets the most to return (1 to 100). Quote the JQL, or pass it as several words.',
    `The whole reply is saved under ${SAVE_DIR}; the path is the last line.`,
    EXECUTOR_HELP,
    'Replaces: Executor search + describe + execute of atlassian searchjiraissuesusingjql.'
  ],
  options: { n: { type: 'string', short: 'n' } },
  run(positionals, values): Output {
    const jql = positionals.join(' ').trim()
    if (!jql) throw new UsageError('jira search needs a JQL query')
    const limit = Number(option(values, 'n') ?? 20)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new UsageError('-n must be 1 to 100')
    return search(jql, limit)
  }
}

const jiraView: Command = {
  name: 'jira view',
  summary: 'Jira tickets: summary, status, links, description and last comments, via Executor',
  usage: 'jira view [KEY...]',
  help: [
    `No KEY: the ${JIRA_PROJECTS.join('/')}-<n> key in the current branch name.`,
    `Shows the last ${SHOWN_COMMENTS} comments. The whole reply is saved under ${SAVE_DIR}; the path is the last line.`,
    EXECUTOR_HELP,
    'Replaces: Executor search + describe + execute of atlassian getjiraissue.'
  ],
  run(positionals): Output {
    const keys = positionals.length ? positionals : [branchKey()]
    for (const key of keys) if (!ISSUE_KEY.test(key)) throw new UsageError(`not a Jira key: ${key}`)
    const tickets = keys.map(key => ticket(key.toUpperCase()))
    return {
      data: tickets.length === 1 ? tickets[0].data : tickets.map(item => item.data),
      text: tickets.map(item => item.text).join('\n\n')
    }
  }
}

function branchKey(): string {
  const branch = run('git', ['branch', '--show-current']).stdout.trim()
  const key = BRANCH_KEY.exec(branch)?.[0]
  if (!key) throw new UsageError(`no ${JIRA_PROJECTS.join('/')}-<n> key in branch "${branch}"; pass a KEY`)
  return key.toUpperCase()
}

const HARNESS_URL =
  /\/account\/([^/]+)\/([^/]+)\/orgs\/([^/]+)\/projects\/([^/]+)\/pipelines\/([^/]+)\/(?:executions|deployments)\/([^/?#]+)/

/** Harness links come in several forms (`/ng/#/account/...`, `?stage=...`); diagnose accepts only the plain one. */
function harnessUrl(arg: string): { url: string; executionId: string } {
  const match = HARNESS_URL.exec(arg)
  if (!match) throw new UsageError(`not a Harness execution link: ${arg}`)
  const [, account, module, org, project, pipeline, executionId] = match
  return {
    url: `https://app.harness.io/ng/account/${account}/${module}/orgs/${org}/projects/${project}/pipelines/${pipeline}/executions/${executionId}/pipeline`,
    executionId
  }
}

const LOG_PREFIX = /^\[[^\]]+\] info: /

interface StepLog {
  step: string
  lines: string[]
  totalLines: number
}

function stepLog(step: string, value: Json): StepLog {
  const snippet = typeof value === 'string' ? value : str(get(value, 'log_snippet'))
  const lines =
    snippet === '(empty log output)'
      ? []
      : snippet.split('\n').map(line => stripVTControlCharacters(line).replace(LOG_PREFIX, ''))
  return { step, lines, totalLines: num(get(value, 'total_lines')) || lines.length }
}

const harnessLogs: Command = {
  name: 'harness logs',
  summary: 'Why a Harness CI run failed: failed steps and the end of each failed log, via Executor',
  usage: 'harness logs <execution-url> [--lines 40] [--grep regex]',
  help: [
    'Takes the Harness link of a CI_FAILED line (cli-q pr watch) or a FAIL line (cli-q pr view). Any link form works.',
    'Prints the run status, every failed step, and the last --lines lines of each failed step log.',
    '--grep prints the matching lines (with line numbers) instead of the last lines.',
    '  Vitest failures: --grep " FAIL |Test Files|Tests  |AssertionError|Error:"',
    `Harness returns the last 200 lines of each failed step. The whole reply is saved under ${SAVE_DIR}.`,
    `Slow: Harness takes 30-60 s. ${EXECUTOR_HELP}`,
    'Replaces: Executor search + describe + harness_diagnose / harness_get execution_log + regex over logs.'
  ],
  options: { lines: { type: 'string' }, grep: { type: 'string' } },
  run(positionals, values): Output {
    if (!positionals[0]) throw new UsageError('harness logs needs an execution link')
    const { url, executionId } = harnessUrl(positionals[0])
    const count = Number(option(values, 'lines') ?? 40)
    if (!Number.isInteger(count) || count < 1) throw new UsageError('--lines must be a positive integer')
    const grepArg = option(values, 'grep')
    const grep = grepArg ? new RegExp(grepArg, 'i') : null
    const { text, file: savedTo } = callTool(
      HARNESS_DIAGNOSE,
      { url, options: { include_logs: true, log_snippet_lines: 200, max_failed_steps: 50 } },
      `harness-${executionId}`
    )
    const report = parseJson(text)
    const execution = get(report, 'execution')
    const failures = list(get(execution, 'all_failures')).map(failure => ({
      step: `${str(get(failure, 'stage'))}/${str(get(failure, 'step'))}`,
      error: oneLine(str(get(failure, 'error')), 200)
    }))
    const stepLogs = get(report, 'failed_step_logs')
    const logs =
      stepLogs !== null && typeof stepLogs === 'object' && !Array.isArray(stepLogs)
        ? Object.entries(stepLogs).map(([step, value]) => stepLog(step, value))
        : []
    const lines = [
      `${str(get(execution, 'pipeline', 'identifier'))} #${num(get(execution, 'execution', 'run_sequence'))} ${str(get(execution, 'execution', 'status'))} ${str(get(execution, 'timing', 'duration_human'))} ${url}`,
      `failed steps (${failures.length}):`,
      ...failures.map(failure => `  ${failure.step}: ${failure.error}`)
    ]
    for (const log of logs) {
      if (!log.lines.length) {
        lines.push(`--- ${log.step}: empty log`)
        continue
      }
      const offset = log.totalLines - log.lines.length
      if (grep) {
        const hits = log.lines.flatMap((line, index) => (grep.test(line) ? [`${offset + index + 1}: ${line}`] : []))
        lines.push(`--- ${log.step}: ${hits.length} lines match /${grepArg}/`, ...hits)
      } else {
        const tail = log.lines.slice(-count)
        lines.push(`--- ${log.step}: last ${tail.length} of ${log.totalLines} lines`, ...tail)
      }
    }
    lines.push(`full json: ${savedTo}`)
    return {
      data: {
        pipeline: str(get(execution, 'pipeline', 'identifier')),
        executionId,
        status: str(get(execution, 'execution', 'status')),
        url,
        failures,
        logs,
        savedTo
      },
      text: lines.join('\n')
    }
  }
}

export const executorCommands = [jiraView, jiraSearch, harnessLogs]
