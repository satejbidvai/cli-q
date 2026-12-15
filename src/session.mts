import { existsSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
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

/** Project folders whose slug is the repo's slug, or a subfolder or sibling worktree of it (`<slug>-…`). */
function projectDirs(base: string, slug: string): string[] {
  if (!existsSync(base)) return []
  return readdirSync(base)
    .filter(name => name === slug || name.startsWith(`${slug}-`))
    .map(name => path.join(base, name))
}

const CURSOR_QUERY = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/g
const CLAUDE_COMMAND = /<command-name>([^<]*)<\/command-name>\s*<command-args>([^<]*)<\/command-args>/

interface Session {
  id: string
  agent: 'cursor' | 'claude'
  file: string
  mtime: number
}

function cursorSessions(): Session[] {
  return projectDirs(path.join(HOME, '.cursor/projects'), ROOT.slice(1).replaceAll('/', '-')).flatMap(dir => {
    const root = path.join(dir, 'agent-transcripts')
    return existsSync(root)
      ? readdirSync(root).flatMap(id => {
          const file = path.join(root, id, `${id}.jsonl`)
          return existsSync(file) ? [{ id, agent: 'cursor' as const, file, mtime: statSync(file).mtimeMs }] : []
        })
      : []
  })
}

/** Claude Code stores one jsonl per session under a slug of the working directory. */
function claudeSessions(): Session[] {
  return projectDirs(path.join(HOME, '.claude/projects'), ROOT.replaceAll(/[^A-Za-z0-9]/g, '-')).flatMap(root =>
    readdirSync(root)
      .filter(name => name.endsWith('.jsonl'))
      .map(name => {
        const file = path.join(root, name)
        return { id: name.slice(0, -6), agent: 'claude' as const, file, mtime: statSync(file).mtimeMs }
      })
  )
}

/** User asks and tool calls of one session. Claude slash commands become `/name args`. */
function parseSession(session: Session, withTools: boolean): { asks: string[]; tools: string[] } {
  const asks: string[] = []
  const tools: string[] = []
  for (const raw of readText(session.file).split('\n')) {
    if (!raw) continue
    let entry: Json
    try {
      entry = parseJson(raw)
    } catch {
      continue
    }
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
      } else if (withTools && type === 'tool_use') {
        tools.push(`${str(get(part, 'name'))} ${JSON.stringify(get(part, 'input') ?? null)}`)
      }
    }
  }
  return { asks, tools }
}

const history: Command = {
  name: 'history',
  summary:
    'Search past Cursor and Claude Code sessions for this repo by what the user asked (or, --tools, what was run)',
  usage: 'history <regex> [--tools] [--agent cursor|claude] [-n 15]',
  help: [
    'Prints agent, session id, date, first ask, and the matching snippet, newest first.',
    'Claude slash commands match as `/name args` (e.g. history "pr-review.*18072").',
    'A regex that starts with - goes after --, with all options before it: history --tools -n 50 -- "--attach".',
    'Cite a Cursor session to the user as [title](<session id>). Replaces: rg/python over transcript *.jsonl.'
  ],
  options: { tools: { type: 'boolean' }, agent: { type: 'string' }, n: { type: 'string', short: 'n' } },
  run(positionals, values) {
    if (!positionals[0]) throw new UsageError('history needs a regex')
    const pattern = new RegExp(positionals[0], 'i')
    const limit = Number(option(values, 'n') ?? 15)
    const agent = option(values, 'agent')
    if (agent && agent !== 'cursor' && agent !== 'claude') throw new UsageError(`unknown agent: ${agent}`)
    const sessions = [...(agent === 'claude' ? [] : cursorSessions()), ...(agent === 'cursor' ? [] : claudeSessions())]
    const hits: Json[] = []
    const lines: string[] = []
    for (const session of sessions.toSorted((a, b) => b.mtime - a.mtime)) {
      if (hits.length >= limit) break
      const { asks, tools } = parseSession(session, flag(values, 'tools'))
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
