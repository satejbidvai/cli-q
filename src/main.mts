import { parseArgs } from 'node:util'
import { executorCommands } from './executor.mts'
import { gitCommands } from './git.mts'
import { githubCommands } from './github.mts'
import { type Command, UsageError } from './lib.mts'
import { sessionCommands } from './session.mts'

/** Every command is `<noun> <verb>`, e.g. `pr view`. */
const COMMANDS: Command[] = [...githubCommands, ...gitCommands, ...executorCommands, ...sessionCommands]
const NOUNS = new Set(COMMANDS.map(command => command.name.split(' ')[0]))

const listing = (commands: Command[]): string[] =>
  commands.map(command => `  ${command.usage}\n      ${command.summary}`)

function overview(noun?: string): string {
  const commands = noun ? COMMANDS.filter(command => command.name.startsWith(`${noun} `)) : COMMANDS
  return [
    `cli-q ${noun ?? '<noun>'} <verb> [args] [--json] [--help]   (run branch and wt inside the repo; pr and thread too, unless you pass a URL)`,
    ...listing(commands)
  ].join('\n')
}

const commandHelp = (command: Command): string =>
  [`cli-q ${command.usage} [--json]`, command.summary, ...command.help].join('\n')

const isHelp = (arg: string | undefined): boolean => arg === 'help' || arg === '--help' || arg === '-h'

async function main(argv: string[]): Promise<number> {
  if (!argv[0] || isHelp(argv[0])) {
    const [noun, verb] = argv.slice(1)
    const target = COMMANDS.find(command => command.name === `${noun} ${verb}`)
    console.log(target ? commandHelp(target) : overview(noun && NOUNS.has(noun) ? noun : undefined))
    return 0
  }
  const [noun, verb, ...rest] = argv
  if (!NOUNS.has(noun)) {
    console.error(`unknown command: ${noun}\n${overview()}`)
    return 1
  }
  if (!verb || isHelp(verb)) {
    console.log(overview(noun))
    return 0
  }
  const command = COMMANDS.find(candidate => candidate.name === `${noun} ${verb}`)
  if (!command) {
    console.error(`unknown command: ${noun} ${verb}\n${overview(noun)}`)
    return 1
  }
  const end = rest.indexOf('--')
  let json = (end === -1 ? rest : rest.slice(0, end)).includes('--json')
  try {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { ...command.options, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }
    })
    json = values.json === true
    if (values.help === true) {
      console.log(commandHelp(command))
      return 0
    }
    const output = await command.run(positionals, values)
    console.log(json ? JSON.stringify(output.data) : output.text)
    return output.exitCode ?? 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const usage = error instanceof UsageError || (error instanceof TypeError && 'code' in error)
    if (json) console.log(JSON.stringify({ error: message }))
    else console.error(usage ? `${message}\n${commandHelp(command)}` : `error: ${message}`)
    return 1
  }
}

process.exitCode = await main(process.argv.slice(2))
