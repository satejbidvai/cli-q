import { parseArgs } from 'node:util'
import { executorCommands } from './executor.mts'
import { gitCommands } from './git.mts'
import { githubCommands } from './github.mts'
import { type Command, UsageError } from './lib.mts'
import { sessionCommands } from './session.mts'

const COMMANDS: Command[] = [...githubCommands, ...gitCommands, ...executorCommands, ...sessionCommands]

function overview(): string {
  return [
    'cli-q <command> [args] [--json] [--help]   (run inside the repo you are asking about)',
    ...COMMANDS.map(command => `  ${command.usage}\n      ${command.summary}`)
  ].join('\n')
}

const commandHelp = (command: Command): string =>
  [`cli-q ${command.usage} [--json]`, command.summary, ...command.help].join('\n')

async function main(argv: string[]): Promise<number> {
  const [name, ...rest] = argv
  if (!name || name === 'help' || name === '--help' || name === '-h') {
    const target = COMMANDS.find(command => command.name === rest[0])
    console.log(target ? commandHelp(target) : overview())
    return 0
  }
  const command = COMMANDS.find(candidate => candidate.name === name)
  if (!command) {
    console.error(`unknown command: ${name}\n${overview()}`)
    return 1
  }
  let json = false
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
