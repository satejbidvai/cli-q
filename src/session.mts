import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  type Command,
  flag,
  get,
  HOME,
  type Json,
  list,
  oneLine,
  option,
  parseJson,
  readText,
  run,
  str,
  UsageError
} from './lib.mts'

const ROOT = run('git', ['rev-parse', '--show-toplevel']).stdout.trim() || process.cwd()

export interface Session {
  id: string
  agent: string
  /** Working folder without the home prefix, `/` as `-`, e.g. `Work-Personal-cli-q`. */
  project: string
  /** Transcript file, or the database that holds the session. */
  file: string
  mtime: number
}

export interface ToolCall {
  name: string
  input: Json
}

interface Parsed {
  asks: string[]
  calls: ToolCall[]
}

/**
 * One agent's session store. Agents do not document these formats, so each source reads only
 * the fields it needs and skips records it does not know. To support a new agent, add a source.
 */
interface Source {
  agent: string
  /** Sessions whose working folder is `root`, a subfolder of it, or a sibling worktree (`<root>-…`). All with no root. */
  sessions: (root?: string) => Session[]
  /** User asks and tool calls. Shell commands become `Shell {command}` and file reads `Read {path}`. */
  parse: (session: Session) => Parsed
}

const inRepo = (cwd: string, root?: string) =>
  !root || cwd === root || cwd.startsWith(`${root}/`) || cwd.startsWith(`${root}-`)
const projectOf = (cwd: string) => path.relative(HOME, cwd).replaceAll('/', '-') || '~'

function jsonLines(file: string): Json[] {
  return readText(file)
    .split('\n')
    .flatMap(raw => {
      if (!raw) return []
      try {
        return [parseJson(raw)]
      } catch {
        return []
      }
    })
}

/** Cursor and Claude Code keep one folder per working folder, named by a slug of its path. */
function slugSessions(
  base: string,
  slug: (dir: string) => string,
  files: (dir: string) => { id: string; file: string }[]
) {
  return (agent: string, root?: string): Session[] => {
    if (!existsSync(base)) return []
    const prefix = root && slug(root)
    const home = slug(HOME)
    return readdirSync(base)
      .filter(name => !prefix || name === prefix || name.startsWith(`${prefix}-`))
      .flatMap(name => {
        const project = name.slice(home.length).replace(/^-/, '') || '~'
        return files(path.join(base, name)).map(({ id, file }) => ({
          id,
          agent,
          project,
          file,
          mtime: statSync(file).mtimeMs
        }))
      })
  }
}

const CURSOR_QUERY = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/g
const CLAUDE_COMMAND = /<command-name>([^<]*)<\/command-name>\s*<command-args>([^<]*)<\/command-args>/

/** Claude slash commands become `/name args`. */
function parseAnthropic(session: Session): Parsed {
  const asks: string[] = []
  const calls: ToolCall[] = []
  for (const entry of jsonLines(session.file)) {
    const role = session.agent === 'cursor' ? str(get(entry, 'role')) : str(get(entry, 'type'))
    const content = get(entry, 'message', 'content')
    if (role === 'user' && typeof content === 'string') {
      const command = CLAUDE_COMMAND.exec(content)
      if (command) asks.push(`${command[1]} ${command[2]}`.trim())
      else if (!content.startsWith('<')) asks.push(content)
    }
    for (const part of list(content)) {
      const type = str(get(part, 'type'))
      if (role === 'user' && type === 'text') {
        const text = str(get(part, 'text'))
        if (session.agent === 'cursor') for (const match of text.matchAll(CURSOR_QUERY)) asks.push(match[1])
        else if (!text.startsWith('<') && !text.startsWith('Base directory for this skill')) asks.push(text)
      } else if (type === 'tool_use') {
        calls.push({ name: str(get(part, 'name')), input: get(part, 'input') ?? null })
      }
    }
  }
  return { asks, calls }
}

const cursorSessions = slugSessions(
  path.join(HOME, '.cursor/projects'),
  dir => dir.slice(1).replaceAll('/', '-'),
  dir => {
    const root = path.join(dir, 'agent-transcripts')
    return existsSync(root)
      ? readdirSync(root)
          .map(id => ({ id, file: path.join(root, id, `${id}.jsonl`) }))
          .filter(({ file }) => existsSync(file))
      : []
  }
)

const claudeSessions = slugSessions(
  path.join(HOME, '.claude/projects'),
  dir => dir.replaceAll(/[^A-Za-z0-9]/g, '-'),
  dir =>
    readdirSync(dir)
      .filter(name => name.endsWith('.jsonl'))
      .map(name => ({ id: name.slice(0, -6), file: path.join(dir, name) }))
)

const CODEX = process.env.CODEX_HOME ?? path.join(HOME, '.codex')

/** The first line of a file, without reading the rest. Codex puts ~30 KB of metadata there. */
function firstLine(file: string): string {
  const fd = openSync(file, 'r')
  try {
    const chunks: Buffer[] = []
    const chunk = Buffer.alloc(1 << 16)
    for (let total = 0; total < 1 << 24; ) {
      const read = readSync(fd, chunk, 0, chunk.length, total)
      if (read === 0) break
      const end = chunk.subarray(0, read).indexOf(10)
      chunks.push(Buffer.from(chunk.subarray(0, end === -1 ? read : end)))
      if (end !== -1) break
      total += read
    }
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/** A JS string literal at `start` (quotes, apostrophes or backticks), with common escapes decoded. */
function stringLiteral(code: string, start: number): string | undefined {
  const quote = code[start]
  if (!'"\'`'.includes(quote)) return undefined
  let value = ''
  for (let i = start + 1; i < code.length; i++) {
    if (code[i] === quote) return value
    if (code[i] === '\\') {
      i++
      value += code[i] === 'n' ? '\n' : code[i] === 't' ? '\t' : code[i]
    } else value += code[i]
  }
  return undefined
}

/**
 * Codex runs most tools from JavaScript in its `exec` tool: `tools.exec_command({cmd: "git status"})`.
 * Finds `cmd` as a literal, or as `{cmd}` shorthand for an earlier `const cmd = "…"`.
 * Commands built at run time (`tools.exec_command(job)`) stay only in the raw `exec` call.
 */
function codexCommands(code: string): string[] {
  const commands: string[] = []
  for (const match of code.matchAll(/tools\.exec_command\(\s*\{\s*cmd\b\s*(:\s*)?/g)) {
    const end = match.index + match[0].length
    if (match[1]) {
      const literal = stringLiteral(code, end)
      if (literal) commands.push(literal)
      continue
    }
    const declarations = [...code.slice(0, match.index).matchAll(/\b(?:const|let|var)\s+cmd\s*=\s*/g)]
    const last = declarations.at(-1)
    const literal = last && stringLiteral(code, last.index + last[0].length)
    if (literal) commands.push(literal)
  }
  return commands
}

/** A resumed Codex session replays its earlier calls into a new rollout file with the same call ids. */
const codexSeen = new Set<string>()

function parseCodex(session: Session): Parsed {
  const asks: string[] = []
  const calls: ToolCall[] = []
  for (const entry of jsonLines(session.file)) {
    const payload = get(entry, 'payload')
    const type = str(get(payload, 'type'))
    if (str(get(entry, 'type')) === 'event_msg') {
      if (type === 'user_message') asks.push(str(get(payload, 'message')))
      if (type === 'item_completed' && str(get(payload, 'item', 'type')) === 'UserMessage') {
        asks.push(
          list(get(payload, 'item', 'content'))
            .map(part => str(get(part, 'text')))
            .join('\n')
        )
      }
      continue
    }
    if (type !== 'custom_tool_call' && type !== 'function_call') continue
    const callId = str(get(payload, 'call_id'))
    if (callId) {
      if (codexSeen.has(callId)) continue
      codexSeen.add(callId)
    }
    const name = str(get(payload, 'name'))
    if (type === 'custom_tool_call') {
      const code = str(get(payload, 'input'))
      calls.push({ name, input: { code } })
      if (name !== 'exec') continue
      for (const command of codexCommands(code)) calls.push({ name: 'Shell', input: { command } })
      for (const match of code.matchAll(/tools\.(mcp__\w+)\s*\(/g)) calls.push({ name: match[1], input: { code } })
    } else {
      const namespace = str(get(payload, 'namespace'))
      const raw = str(get(payload, 'arguments'))
      let input: Json
      try {
        input = parseJson(raw)
      } catch {
        input = raw
      }
      const full = !namespace ? name : namespace.startsWith('mcp__') ? `${namespace}__${name}` : `${namespace}.${name}`
      calls.push({ name: full, input })
    }
  }
  return { asks: asks.filter(Boolean), calls }
}

/** Codex files sessions by date. The working folder is in the `session_meta` first line. */
function codexSessions(root?: string): Session[] {
  return ['sessions', 'archived_sessions'].flatMap(folder => {
    const base = path.join(CODEX, folder)
    if (!existsSync(base)) return []
    return readdirSync(base, { recursive: true, encoding: 'utf8' })
      .filter(name => name.endsWith('.jsonl'))
      .flatMap(name => {
        const file = path.join(base, name)
        let meta: Json
        try {
          meta = parseJson(firstLine(file))
        } catch {
          return []
        }
        const payload = get(meta, 'payload')
        const source = str(get(payload, 'thread_source'))
        const cwd = str(get(payload, 'cwd'))
        if (str(get(meta, 'type')) !== 'session_meta' || (source && source !== 'user') || !inRepo(cwd, root)) return []
        const id = str(get(payload, 'id')) || path.basename(name, '.jsonl')
        return [{ id, agent: 'codex', project: projectOf(cwd), file, mtime: statSync(file).mtimeMs }]
      })
  })
}

const OPENCODE_DB =
  process.env.OPENCODE_DB ??
  path.join(process.env.XDG_DATA_HOME ?? path.join(HOME, '.local/share'), 'opencode/opencode.db')
let opencodeDb: DatabaseSync | undefined

/** Read-only, because OpenCode writes to the database while it runs. */
function openOpencode(): DatabaseSync {
  const sqlite = process.getBuiltinModule('node:sqlite')
  opencodeDb ??= new sqlite.DatabaseSync(OPENCODE_DB, { readOnly: true })
  return opencodeDb
}

/** OpenCode 2 keeps sessions in `session_v2` and messages in `session_message`. Child sessions are subagents. */
function opencodeSessions(root?: string): Session[] {
  if (!existsSync(OPENCODE_DB)) return []
  return openOpencode()
    .prepare('select id, directory, time_updated from session_v2 where parent_id is null')
    .all()
    .flatMap(row => {
      const cwd = String(row.directory)
      return inRepo(cwd, root)
        ? [{ id: String(row.id), agent: 'opencode', project: projectOf(cwd), file: OPENCODE_DB, mtime: Number(row.time_updated) }]
        : []
    })
}

/** OpenCode renamed `bash` to `shell`, and the `read` input `filePath` to `path`. */
function parseOpencode(session: Session): Parsed {
  const asks: string[] = []
  const calls: ToolCall[] = []
  const rows = openOpencode()
    .prepare('select type, data from session_message where session_id = ? order by seq')
    .all(session.id)
  for (const row of rows) {
    let data: Json
    try {
      data = parseJson(String(row.data))
    } catch {
      continue
    }
    if (row.type === 'user') asks.push(str(get(data, 'text')))
    for (const part of list(get(data, 'content'))) {
      if (str(get(part, 'type')) !== 'tool') continue
      const name = str(get(part, 'name'))
      const input = get(part, 'state', 'input') ?? null
      if (name === 'bash' || name === 'shell') calls.push({ name: 'Shell', input: { command: str(get(input, 'command')) } })
      else if (name === 'read') {
        calls.push({ name: 'Read', input: { path: str(get(input, 'path')) || str(get(input, 'filePath')) } })
      } else calls.push({ name, input })
    }
  }
  return { asks: asks.filter(Boolean), calls }
}

const SOURCES: Source[] = [
  { agent: 'cursor', sessions: root => cursorSessions('cursor', root), parse: parseAnthropic },
  { agent: 'claude', sessions: root => claudeSessions('claude', root), parse: parseAnthropic },
  { agent: 'codex', sessions: codexSessions, parse: parseCodex },
  { agent: 'opencode', sessions: opencodeSessions, parse: parseOpencode }
]
export const AGENTS = SOURCES.map(source => source.agent)

const warn = (agent: string, error: unknown) =>
  console.error(`warning: skipped ${agent} sessions: ${error instanceof Error ? error.message : String(error)}`)

/** Sessions of the current repo, or of every project with `all`. A source that fails is skipped with a warning. */
export function listSessions(agent?: string, all = false): Session[] {
  return SOURCES.filter(source => !agent || source.agent === agent).flatMap(source => {
    try {
      return source.sessions(all ? undefined : ROOT)
    } catch (error) {
      warn(source.agent, error)
      return []
    }
  })
}

export function parseSession(session: Session): Parsed {
  const source = SOURCES.find(candidate => candidate.agent === session.agent)
  try {
    return source ? source.parse(session) : { asks: [], calls: [] }
  } catch (error) {
    warn(session.agent, error)
    return { asks: [], calls: [] }
  }
}

const history: Command = {
  name: 'history search',
  summary: `Search past ${AGENTS.join(', ')} sessions for this repo by what the user asked (or, --tools, what was run)`,
  usage: `history search <regex> [--tools] [--agent ${AGENTS.join('|')}] [-n 15]`,
  help: [
    'Prints agent, session id, date, first ask, and the matching snippet, newest first.',
    'Claude slash commands match as `/name args` (e.g. history search "pr-review.*18072").',
    'A regex that starts with - goes after --, with all options before it: history search --tools -n 50 -- "--attach".',
    'Cite a Cursor session to the user as [title](<session id>). Replaces: rg/python over transcript *.jsonl.'
  ],
  options: { tools: { type: 'boolean' }, agent: { type: 'string' }, n: { type: 'string', short: 'n' } },
  run(positionals, values) {
    if (!positionals[0]) throw new UsageError('history search needs a regex')
    const pattern = new RegExp(positionals[0], 'i')
    const limit = Number(option(values, 'n') ?? 15)
    const agent = option(values, 'agent')
    if (agent !== undefined && !AGENTS.includes(agent)) throw new UsageError(`unknown agent: ${agent}`)
    const hits: Json[] = []
    const lines: string[] = []
    for (const session of listSessions(agent).toSorted((a, b) => b.mtime - a.mtime)) {
      if (hits.length >= limit) break
      const { asks, calls } = parseSession(session)
      const tools = flag(values, 'tools') ? calls.map(call => `${call.name} ${JSON.stringify(call.input)}`) : []
      const match = [...asks, ...tools].find(text => pattern.test(text))
      if (!match) continue
      const at = Math.max(0, (pattern.exec(match)?.index ?? 0) - 40)
      const date = new Date(session.mtime).toISOString().slice(0, 10)
      lines.push(
        `${session.agent} ${session.id} ${date} "${oneLine(asks[0] ?? '', 80)}"`,
        `  … ${oneLine(match.slice(at), 140)}`
      )
      hits.push({
        agent: session.agent,
        id: session.id,
        date,
        firstAsk: oneLine(asks[0] ?? '', 200),
        match: oneLine(match.slice(at), 300)
      })
    }
    return { data: hits, text: lines.join('\n') || `history: no session matches /${positionals[0]}/` }
  }
}

export const sessionCommands = [history]
