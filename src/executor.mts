import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import {
  type Command,
  env,
  flag,
  get,
  intOption,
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

const jiraTool = (tool: string): string[] => ['tools', ...env('CLIQ_JIRA_TOOLS').split('.'), tool]
const jiraSite = (): string => env('CLIQ_JIRA_SITE')
/** The first project is the default for new tickets. */
const jiraProjects = (): string[] =>
  env('CLIQ_JIRA_PROJECTS')
    .split(',')
    .map(project => project.trim())
    .filter(Boolean)
const sprintField = (): string => env('CLIQ_JIRA_SPRINT_FIELD')
const SAVE_DIR = '/tmp/cli-q'

/**
 * Run `executor call <path...> <json>` (the CLI bundled with Executor v1) and keep its whole reply in
 * `SAVE_DIR/<name>.json`, so a trimmed view never hides data.
 * The CLI exits 0 on failure too; `ok: false` in its JSON is the failure signal.
 */
function callTool(toolPath: string[], input: Json, name: string): { text: string; file: string } {
  const executor = env('CLIQ_EXECUTOR')
  if (!existsSync(executor)) throw new Error(`Executor CLI not found at ${executor} (CLIQ_EXECUTOR)`)
  const tool = toolPath.slice(1).join('.')
  const file = path.join(SAVE_DIR, `${name.replaceAll(/[^\w.-]/g, '_')}.json`)
  mkdirSync(SAVE_DIR, { recursive: true })
  // The CLI stops after 64 KB when stdout is a pipe, so its stdout goes straight to the file.
  const out = openSync(file, 'w')
  let result
  try {
    result = spawnSync(executor, ['call', ...toolPath, JSON.stringify(input)], {
      stdio: ['ignore', out, 'pipe'],
      encoding: 'utf8'
    })
  } finally {
    closeSync(out)
  }
  const raw = readFileSync(file, 'utf8')
  if (!raw.trim()) {
    throw new Error(
      `executor call ${tool} printed nothing (exit ${result.status}); check that the Executor app runs: ${result.stderr.trim().slice(0, 300)}`
    )
  }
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

interface Transition {
  id: string
  name: string
  to: string
  required: { key: string; name: string; allowed: string[] }[]
}

function transitions(key: string): Transition[] {
  const { text } = callTool(
    jiraTool('gettransitionsforjiraissue'),
    { cloudId: jiraSite(), issueIdOrKey: key, expand: 'transitions.fields' },
    `jira-${key}-transitions`
  )
  return list(get(parseJson(text), 'transitions')).map(transition => {
    const fields = get(transition, 'fields')
    const required =
      fields !== null && typeof fields === 'object' && !Array.isArray(fields)
        ? Object.entries(fields)
            .filter(([, field]) => get(field, 'required') === true)
            .map(([fieldKey, field]) => ({
              key: fieldKey,
              name: str(get(field, 'name')),
              allowed: list(get(field, 'allowedValues')).map(value => str(get(value, 'name')))
            }))
        : []
    return {
      id: str(get(transition, 'id')),
      name: str(get(transition, 'name')),
      to: str(get(transition, 'to', 'name')),
      required
    }
  })
}

/** An exact transition or status name first, then the only one that contains the words. */
function pickTransition(options: Transition[], wanted: string): Transition | undefined {
  const names = (t: Transition) => [t.name.toLowerCase(), t.to.toLowerCase()]
  const exact = options.find(t => names(t).includes(wanted))
  if (exact) return exact
  const partial = options.filter(t => names(t).some(name => name.includes(wanted)))
  return partial.length === 1 ? partial[0] : undefined
}

function ticket(key: string): { data: Json; text: string } {
  const { text, file } = callTool(
    jiraTool('getjiraissue'),
    { cloudId: jiraSite(), issueIdOrKey: key, responseContentFormat: 'markdown', fields: ISSUE_FIELDS },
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
    jiraTool('searchjiraissuesusingjql'),
    { cloudId: jiraSite(), jql, maxResults: limit, fields: ['summary', 'status', 'issuetype', 'assignee'] },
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
    `${issues.length} issues${more ? ` (more exist: raise --limit)` : ''}`,
    ...issues.map(
      issue =>
        `${issue.key} [${issue.status}] ${issue.type} @${issue.assignee || 'unassigned'} ${oneLine(issue.summary, 140)}`
    ),
    `full json: ${savedTo}`
  ]
  return { data: { issues, more, savedTo }, text: lines.join('\n') }
}

const EXECUTOR_HELP = 'Only reads. Runs `executor call` with the Executor desktop app CLI.'

const jiraSearch: Command = {
  name: 'jira search',
  summary: 'Jira issues that match a JQL query, one per line, via Executor',
  usage: 'jira search <jql...> [--limit 20]',
  help: [
    '--limit (or -n) sets the most to return (1 to 100). Quote the JQL, or pass it as several words.',
    `The whole reply is saved under ${SAVE_DIR}; the path is the last line.`,
    EXECUTOR_HELP,
    'Replaces: Executor search + describe + execute of atlassian searchjiraissuesusingjql.'
  ],
  options: { limit: { type: 'string', short: 'n' } },
  run(positionals, values): Output {
    const jql = positionals.join(' ').trim()
    if (!jql) throw new UsageError('jira search needs a JQL query')
    const limit = intOption(values, 'limit', 20)
    if (limit > 100) throw new UsageError('--limit must be 1 to 100')
    return search(jql, limit)
  }
}

const jiraView: Command = {
  name: 'jira view',
  summary: 'Jira tickets: summary, status, links, description and last comments, via Executor',
  usage: 'jira view [KEY...]',
  help: [
    'No KEY: the key in the current branch name (a project of CLIQ_JIRA_PROJECTS).',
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

const jiraMove: Command = {
  name: 'jira move',
  summary: 'Move a Jira ticket to a status (review, done, ...), via Executor',
  usage: 'jira move [KEY] <status...> [--resolution Done]',
  help: [
    'No KEY: the key in the current branch name (a project of CLIQ_JIRA_PROJECTS).',
    '<status> matches a transition or target status name, in any case. It finds the transition id for you.',
    'A required Resolution gets --resolution (default Done). Prints the old and the new status.',
    'No match: lists the statuses the ticket can move to, and exits 1. Already in that status: exits 0.',
    'Writes to Jira. Runs `executor call` with the Executor desktop app CLI.',
    'Replaces: Executor gettransitionsforjiraissue + transitionjiraissue with a hard-coded transition id.'
  ],
  options: { resolution: { type: 'string' } },
  run(positionals, values): Output {
    const hasKey = positionals[0] !== undefined && ISSUE_KEY.test(positionals[0])
    const key = (hasKey ? positionals[0] : branchKey()).toUpperCase()
    const wanted = (hasKey ? positionals.slice(1) : positionals).join(' ').trim().toLowerCase()
    if (!wanted) throw new UsageError('jira move needs a status, e.g. review or done')
    const { text } = callTool(
      jiraTool('getjiraissue'),
      { cloudId: jiraSite(), issueIdOrKey: key, fields: ['status'] },
      `jira-${key}-status`
    )
    const from = str(get(parseJson(text), 'fields', 'status', 'name'))
    if (from.toLowerCase() === wanted) {
      return { data: { key, from, to: from, changed: false }, text: `${key} already in ${from}` }
    }
    const options = transitions(key)
    const transition = pickTransition(options, wanted)
    if (!transition) {
      return {
        data: { key, from, options: options.map(t => t.to) },
        text: `${key} [${from}] has no move to "${wanted}". It can move to: ${options.map(t => t.to).join(', ')}`,
        exitCode: 1
      }
    }
    const fields: Record<string, Json> = {}
    for (const field of transition.required) {
      if (field.key !== 'resolution') {
        throw new UsageError(`moving ${key} to ${transition.to} needs ${field.name}; set it in Jira`)
      }
      const resolution = option(values, 'resolution') ?? 'Done'
      if (field.allowed.length && !field.allowed.includes(resolution)) {
        throw new UsageError(`--resolution must be one of: ${field.allowed.join(', ')}`)
      }
      fields.resolution = { name: resolution }
    }
    callTool(
      jiraTool('transitionjiraissue'),
      {
        cloudId: jiraSite(),
        issueIdOrKey: key,
        transition: { id: transition.id },
        ...(Object.keys(fields).length ? { fields } : {})
      },
      `jira-${key}-move`
    )
    return {
      data: { key, from, to: transition.to, transitionId: transition.id, changed: true },
      text: `${key}: ${from} -> ${transition.to}`
    }
  }
}

interface Draft {
  summary: string
  description: string
  type: string
  parent: string
  labels: string[]
  links: string[]
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter(item => typeof item === 'string') : typeof value === 'string' ? [value] : []

function jql(query: string, fields: string[], limit: number, name: string): Json[] {
  const { text } = callTool(
    jiraTool('searchjiraissuesusingjql'),
    { cloudId: jiraSite(), jql: query, fields, maxResults: limit },
    name
  )
  return list(get(parseJson(text), 'issues'))
}

const activeSprints = (issues: Json[]): Json[] =>
  issues.flatMap(issue => list(get(issue, 'fields', sprintField()))).filter(s => str(get(s, 'state')) === 'active')

/** The active sprint of my tickets, else the only active sprint of the project. */
function activeSprint(): { id: number; name: string } {
  let sprints = activeSprints(
    jql('assignee = currentUser() AND sprint in openSprints() ORDER BY updated DESC', [sprintField()], 5, 'jira-sprint')
  )
  if (!sprints.length) {
    const all = activeSprints(
      jql(`project = ${jiraProjects()[0]} AND sprint in openSprints()`, [sprintField()], 50, 'jira-sprint')
    )
    const ids = new Set(all.map(s => num(get(s, 'id'))))
    if (ids.size !== 1) throw new UsageError('cannot tell your active sprint; pass --sprint <id>')
    sprints = all
  }
  return { id: num(get(sprints[0], 'id')), name: str(get(sprints[0], 'name')) }
}

/** A Jira key as it is, or the newest open epic whose summary has these words. */
function resolveParent(parent: string): { key: string; summary: string } {
  if (ISSUE_KEY.test(parent)) return { key: parent.toUpperCase(), summary: '' }
  const [epic] = jql(
    `issuetype = Epic AND summary ~ "${jqlText(parent)}" AND statusCategory != Done ORDER BY created DESC`,
    ['summary'],
    1,
    'jira-epic'
  )
  if (!epic) throw new UsageError(`no open epic matches "${parent}"; pass --parent <KEY>`)
  return { key: str(get(epic, 'key')), summary: str(get(epic, 'fields', 'summary')) }
}

/** Text for a JQL `~` search, without the characters that Lucene reads as syntax. */
const jqlText = (text: string): string =>
  text
    .replaceAll(/[\\"+\-&|!(){}[\]^~*?:/]/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim()

function drafts(positionals: string[], values: Record<string, string | boolean | string[] | undefined>): Draft[] {
  const defaults = {
    type: option(values, 'type') ?? 'Story',
    parent: option(values, 'parent') ?? '',
    labels: strings(values.label),
    links: strings(values.link)
  }
  const file = option(values, 'file')
  if (file) {
    let items: Json
    try {
      items = parseJson(readFileSync(file, 'utf8'))
    } catch {
      throw new UsageError(`--file must be a JSON array of tickets: ${file}`)
    }
    if (!Array.isArray(items) || !items.length) throw new UsageError(`--file must be a JSON array of tickets: ${file}`)
    return items.map(item => {
      const summary = str(get(item, 'summary')).trim()
      if (!summary) throw new UsageError('each ticket in --file needs a summary')
      if (!str(get(item, 'parent')) && !defaults.parent) throw new UsageError(`needs --parent, or a parent for "${summary}"`)
      return {
        summary,
        description: str(get(item, 'description')),
        type: str(get(item, 'type')) || defaults.type,
        parent: str(get(item, 'parent')) || defaults.parent,
        labels: [...defaults.labels, ...list(get(item, 'labels')).map(str)],
        links: [...defaults.links, ...list(get(item, 'links')).map(str)]
      }
    })
  }
  const summary = positionals.join(' ').trim()
  if (!summary) throw new UsageError('jira create needs a summary, or --file')
  if (!defaults.parent) throw new UsageError('jira create needs --parent')
  const descriptionFile = option(values, 'description-file')
  const description = descriptionFile ? readFileSync(descriptionFile, 'utf8') : (option(values, 'description') ?? '')
  return [{ summary, description, ...defaults }]
}

const jiraCreate: Command = {
  name: 'jira create',
  summary: 'Create Jira tickets in your active sprint under a parent, assigned to you, via Executor',
  usage:
    'jira create <summary...> --parent <KEY|epic words> [--description-file path] [--type Story] [--label x] [--link KEY] [--file tickets.json] [--force]',
  help: [
    'Defaults: the first project of CLIQ_JIRA_PROJECTS, type Story, you as assignee, and your active sprint.',
    '--parent takes a key (ABC-123), or words of an epic summary: the newest open epic that matches (--parent "Billing revamp").',
    '--description-file (or --description) takes markdown. --label and --link (a Relates link) can repeat. --sprint <id> sets the sprint.',
    '--file creates many: a JSON array of {summary, description, type?, parent?, labels?, links?}. The other options are defaults.',
    'First it looks for tickets with a similar summary in the open sprints. If it finds one, it creates nothing,',
    '  prints DUPLICATE with the matches, and exits 1. Show them to the user; pass --force to create anyway.',
    'Then it creates each ticket, checks its parent and sprint, and prints the key and the URL. A WARN line means the check failed.',
    'Writes to Jira. Runs `executor call` with the Executor desktop app CLI.',
    'Replaces: Executor schema lookups + sprint, epic and duplicate searches + createjiraissue + getjiraissue + createissuelink.'
  ],
  options: {
    description: { type: 'string' },
    'description-file': { type: 'string' },
    parent: { type: 'string' },
    type: { type: 'string' },
    label: { type: 'string', multiple: true },
    link: { type: 'string', multiple: true },
    sprint: { type: 'string' },
    file: { type: 'string' },
    force: { type: 'boolean' }
  },
  run(positionals, values): Output {
    const items = drafts(positionals, values)
    for (const key of items.flatMap(item => item.links)) {
      if (!ISSUE_KEY.test(key)) throw new UsageError(`--link needs a Jira key: ${key}`)
    }
    if (!flag(values, 'force')) {
      const duplicates = items.flatMap(item => {
        const words = jqlText(item.summary)
        const matches = words
          ? jql(
              `project = ${jiraProjects()[0]} AND sprint in openSprints() AND summary ~ "${words}"`,
              ['summary', 'status'],
              5,
              'jira-duplicates'
            )
          : []
        return matches.length ? [{ summary: item.summary, matches }] : []
      })
      if (duplicates.length) {
        const lines = duplicates.flatMap(d => [
          `DUPLICATE? "${d.summary}" is like:`,
          ...d.matches.map(
            m =>
              `  ${str(get(m, 'key'))} [${str(get(m, 'fields', 'status', 'name'))}] ${oneLine(str(get(m, 'fields', 'summary')), 120)}`
          )
        ])
        lines.push('Created nothing. Show the matches to the user; pass --force to create anyway.')
        return { data: { created: [], duplicates }, text: lines.join('\n'), exitCode: 1 }
      }
    }
    const sprintArg = option(values, 'sprint')
    const sprint = sprintArg ? { id: intOption(values, 'sprint', 0), name: `sprint ${sprintArg}` } : activeSprint()
    const me = str(get(parseJson(callTool(jiraTool('atlassianuserinfo'), {}, 'jira-me').text), 'account_id'))
    const parents = new Map<string, { key: string; summary: string }>()
    const created: Json[] = []
    const lines: string[] = []
    let problems = 0
    for (const item of items) {
      const parent = parents.get(item.parent) ?? resolveParent(item.parent)
      parents.set(item.parent, parent)
      const reply = callTool(
        jiraTool('createjiraissue'),
        {
          cloudId: jiraSite(),
          projectKey: jiraProjects()[0],
          issueTypeName: item.type,
          summary: item.summary,
          ...(item.description.trim() ? { description: item.description, contentFormat: 'markdown' } : {}),
          parent: parent.key,
          assignee_account_id: me,
          additional_fields: {
            [sprintField()]: sprint.id,
            ...(item.labels.length ? { labels: item.labels } : {})
          }
        },
        'jira-create'
      )
      const key = str(get(parseJson(reply.text), 'key')) || (/[A-Z]+-\d+/.exec(reply.text)?.[0] ?? '')
      if (!key) throw new Error(`createjiraissue gave no key; see ${reply.file}`)
      for (const link of item.links) {
        callTool(
          jiraTool('createissuelink'),
          { cloudId: jiraSite(), inwardIssue: key, outwardIssue: link.toUpperCase(), type: 'Relates' },
          `jira-${key}-link`
        )
      }
      const check = callTool(
        jiraTool('getjiraissue'),
        { cloudId: jiraSite(), issueIdOrKey: key, fields: ['parent', sprintField()] },
        `jira-${key}-check`
      )
      const fields = get(parseJson(check.text), 'fields')
      const parentOk = str(get(fields, 'parent', 'key')) === parent.key
      const sprintOk = list(get(fields, sprintField())).some(s => num(get(s, 'id')) === sprint.id)
      if (!parentOk || !sprintOk) problems++
      const url = `https://${jiraSite()}/browse/${key}`
      created.push({ key, url, summary: item.summary, parent: parent.key, sprint: sprint.id, parentOk, sprintOk })
      lines.push(
        `${key} ${url}`,
        `  ${item.type} "${oneLine(item.summary, 100)}" parent ${parent.key}${parent.summary ? ` (${parent.summary})` : ''}, ${sprint.name}${item.labels.length ? `, labels ${item.labels.join(',')}` : ''}${item.links.length ? `, relates ${item.links.join(',')}` : ''}`,
        ...(parentOk ? [] : [`  WARN parent is not ${parent.key}`]),
        ...(sprintOk ? [] : [`  WARN not in ${sprint.name}`])
      )
    }
    return { data: { created }, text: lines.join('\n'), exitCode: problems ? 1 : 0 }
  }
}

function branchKey(): string {
  const branch = run('git', ['branch', '--show-current']).stdout.trim()
  const projects = jiraProjects().join('|')
  const key = new RegExp(`\\b(?:${projects})-\\d+`, 'i').exec(branch)?.[0]
  if (!key) throw new UsageError(`no ${projects}-<n> key in branch "${branch}"; pass a KEY`)
  return key.toUpperCase()
}

const HARNESS_URL =
  /\/account\/([^/]+)\/(?:module\/)?([^/]+)\/orgs\/([^/]+)\/projects\/([^/]+)\/pipelines\/([^/]+)\/(?:executions|deployments)\/([^/?#]+)/

/** Harness links come in several forms (`/ng/#/account/...`, `/module/ci/`, `?stage=...`); diagnose accepts only the plain one. */
export function harnessUrl(arg: string): { url: string; executionId: string } {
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
    'Harness gives no logs while the run continues: then it prints RUNNING (or the other status) and exits 1.',
    `Slow: Harness takes 30-60 s. ${EXECUTOR_HELP}`,
    'Replaces: Executor search + describe + harness_diagnose / harness_get execution_log + regex over logs.'
  ],
  options: { lines: { type: 'string' }, grep: { type: 'string' } },
  run(positionals, values): Output {
    if (!positionals[0]) throw new UsageError('harness logs needs an execution link')
    const { url, executionId } = harnessUrl(positionals[0])
    const count = intOption(values, 'lines', 40)
    const grepArg = option(values, 'grep')
    const grep = grepArg ? new RegExp(grepArg, 'i') : null
    let reply
    try {
      reply = callTool(
        ['tools', ...env('CLIQ_HARNESS_DIAGNOSE').split('.')],
        { url, options: { include_logs: true, log_snippet_lines: 200, max_failed_steps: 50 } },
        `harness-${executionId}`
      )
    } catch (error) {
      const status = /execution with status '(\w+)'/.exec(error instanceof Error ? error.message : '')?.[1]
      if (!status) throw error
      return {
        data: { executionId, status, url },
        text: `${status.toUpperCase()} ${url}\nHarness gives logs only after the whole run ends. Run this again in a few minutes.`,
        exitCode: 1
      }
    }
    const { text, file: savedTo } = reply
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

export const executorCommands = [jiraView, jiraSearch, jiraCreate, jiraMove, harnessLogs]
