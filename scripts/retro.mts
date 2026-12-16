/**
 * Retro input: the shell commands, MCP tools and file reads that repeat across
 * the sessions of all agents in src/session.mts. See RETRO.md.
 * Usage: node scripts/retro.mts [--since 30] [--min 3] [--limit 30] [--json]
 */
import path from 'node:path'
import { parseArgs } from 'node:util'
import { get, HOME, type Json, oneLine, str } from '../src/lib.mts'
import { AGENTS, listSessions, parseSession, type ToolCall } from '../src/session.mts'

const { values } = parseArgs({
  options: {
    since: { type: 'string', default: '30' },
    min: { type: 'string', default: '3' },
    limit: { type: 'string', short: 'n', default: '30' },
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }
  }
})

if (values.help) {
  console.log(
    [
      'node scripts/retro.mts [--since 30] [--min 3] [--limit 30] [--json]',
      'Counts repeated shell commands, MCP tools and file reads in all sessions of the last --since days.',
      'Shows the top --limit (or -n) of each group that occur in at least --min sessions, most sessions first.',
      'Rows marked (cli-q) already use cli-q. See RETRO.md for what to do with the output.'
    ].join('\n')
  )
  process.exit(0)
}

/** Programs whose second word is a subcommand worth keeping in the signature. */
const SUBCOMMANDS = new Set([
  'gh',
  'git',
  'pnpm',
  'npm',
  'npx',
  'yarn',
  'bun',
  'docker',
  'kubectl',
  'cli-q',
  'executor',
  'agent-browser',
  'rex',
  'turbo',
  'nx'
])
/** Shell plumbing and file reading tools. Agents use them in every session, so they hide the real signals. */
const SKIP = new Set(
  (
    'cd export echo printf sleep true false set source test [ for while if do done then else fi case esac ' +
    'cat head tail sed awk grep rg ls find wc sort uniq cut tr xargs jq diff stat file mkdir rm cp mv touch ' +
    'chmod ln pwd which command date basename dirname realpath readlink tee python python3 node ' +
    'const let var return import await function'
  ).split(' ')
)
const PREFIX = /^(?:[A-Za-z_]\w*=\S*|rtk|do|then|else|time|sudo)$/
const HEREDOC = /<<-?\s*['"]?(\w+)['"]?[\s\S]*?\n\1\b/g

/**
 * Program and subcommand of the first stage of each pipeline, with numbers and SHAs masked:
 * `gh api repos/a/b/pulls/123/comments --paginate | jq` becomes `gh api repos/a/b/pulls/N/comments`.
 */
function shellSignatures(command: string): string[] {
  return command
    .replaceAll(HEREDOC, '')
    .split(/\s*(?:&&|\|\||;|\n)\s*/)
    .map(segment => segment.split(/\s\|\s?/)[0].trim().split(/\s+/))
    .map(words => {
      while (words.length > 0 && PREFIX.test(words[0])) words.shift()
      return words
    })
    .filter(words => words.length > 0 && /^[\w./~][\w./~-]*$/.test(words[0]) && !SKIP.has(path.basename(words[0])))
    .map(words => {
      const program = path.basename(words[0])
      const rest = words.slice(1).filter(word => !/^[-$"']/.test(word))
      const depth = (program === 'gh' && rest[0] === 'api') || program === 'cli-q' ? 2 : SUBCOMMANDS.has(program) ? 1 : 0
      const args = rest
        .slice(0, depth)
        .map(word => word.replaceAll(/['"]/g, '').replaceAll(/\b[0-9a-f]{7,40}\b/g, 'SHA').replaceAll(/\d+/g, 'N'))
      return [program, ...args].join(' ')
    })
}

const EXECUTOR_TOOL = /tools\.([\w.]+)\s*\(/g

/** Cursor calls MCP through CallDynamicTool; Claude Code names MCP tools `mcp__<server>__<tool>`. */
function mcpSignatures(call: ToolCall): string[] {
  const cursor = call.name === 'CallDynamicTool'
  if (!cursor && !call.name.startsWith('mcp__')) return []
  const server = cursor ? str(get(call.input, 'namespace')) : call.name.split('__')[1]
  const tool = cursor ? str(get(call.input, 'toolName')) : call.name.split('__').slice(2).join('__')
  const code = str(get(call.input, cursor ? 'arguments' : 'code')) || str(get(call.input, 'arguments', 'code'))
  const inner = [...code.matchAll(EXECUTOR_TOOL)]
    .map(match => match[1])
    .filter(name => name.includes('.') || name === 'search')
    .map(name => `${server} ${tool} → ${name}`)
  return inner.length > 0 ? [...new Set(inner)] : [`${server} ${tool}`]
}

function readSignature(call: ToolCall): string | undefined {
  if (call.name !== 'Read') return undefined
  const file = str(get(call.input, 'path')) || str(get(call.input, 'file_path'))
  return file ? file.replace(HOME, '~') : undefined
}

interface Row {
  signature: string
  calls: number
  sessions: Set<string>
  projects: Set<string>
  example: string
}

const groups = { shell: new Map<string, Row>(), mcp: new Map<string, Row>(), reads: new Map<string, Row>() }

function count(group: Map<string, Row>, signature: string, session: string, project: string, example: string) {
  const row = group.get(signature) ?? {
    signature,
    calls: 0,
    sessions: new Set<string>(),
    projects: new Set<string>(),
    example
  }
  row.calls += 1
  row.sessions.add(session)
  row.projects.add(project)
  group.set(signature, row)
}

const since = Date.now() - Number(values.since) * 86_400_000
const sessions = listSessions().filter(session => session.mtime >= since)
for (const session of sessions) {
  for (const call of parseSession(session).calls) {
    const command = str(get(call.input, 'command'))
    if ((call.name === 'Shell' || call.name === 'Bash') && command) {
      for (const signature of shellSignatures(command)) {
        count(groups.shell, signature, session.id, session.project, oneLine(command, 160))
      }
    }
    for (const signature of mcpSignatures(call)) {
      count(groups.mcp, signature, session.id, session.project, oneLine(JSON.stringify(call.input as Json), 160))
    }
    const file = readSignature(call)
    if (file) count(groups.reads, file, session.id, session.project, file)
  }
}

const min = Number(values.min)
const limit = Number(values.limit)
const top = (group: Map<string, Row>) =>
  [...group.values()]
    .filter(row => row.sessions.size >= min)
    .toSorted((a, b) => b.sessions.size - a.sessions.size || b.calls - a.calls)
    .slice(0, limit)

const projects = new Set(sessions.map(session => session.project))
const agents = Object.fromEntries(AGENTS.map(agent => [agent, sessions.filter(s => s.agent === agent).length]))
const result = Object.fromEntries(
  Object.entries(groups).map(([name, group]) => [
    name,
    top(group).map(row => ({
      signature: row.signature,
      calls: row.calls,
      sessions: row.sessions.size,
      projects: [...row.projects],
      cliQ: row.signature.startsWith('cli-q'),
      example: row.example
    }))
  ])
)

if (values.json) {
  console.log(
    JSON.stringify({ days: Number(values.since), sessions: sessions.length, agents, projects: [...projects], ...result })
  )
} else {
  const perAgent = Object.entries(agents)
    .map(([agent, n]) => `${agent} ${n}`)
    .join(', ')
  const lines = [`${sessions.length} sessions (${perAgent}) in ${projects.size} projects, last ${values.since} days`]
  for (const [name, rows] of Object.entries(result)) {
    lines.push('', `${name} (sessions calls projects signature):`)
    for (const row of rows) {
      lines.push(
        `  ${row.sessions} ${row.calls} ${row.projects.length} ${row.signature}${row.cliQ ? ' (cli-q)' : ''}`,
        ...(row.example === row.signature ? [] : [`      e.g. ${row.example}`])
      )
    }
  }
  console.log(lines.join('\n'))
}
