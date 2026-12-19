import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { executorCommands, harnessUrl } from '../src/executor.mts'
import { gitCommands } from '../src/git.mts'
import { githubCommands } from '../src/github.mts'
import { sessionCommands } from '../src/session.mts'

const ROOT = path.join(import.meta.dirname, '..')
const MAIN = path.join(ROOT, 'src', 'main.mts')
const COMMANDS = [...githubCommands, ...gitCommands, ...executorCommands, ...sessionCommands]
const NOUNS = [...new Set(COMMANDS.map(command => command.name.split(' ')[0]))]

/** Not a git repo, no HOME data, and only `node` on PATH: a command that gets past arg checks fails, it does not act. */
const SCRATCH = mkdtempSync(path.join(tmpdir(), 'cli-q-test-'))
after(() => rmSync(SCRATCH, { recursive: true, force: true }))
const SAFE_ENV = {
  PATH: path.dirname(process.execPath),
  HOME: SCRATCH,
  NO_COLOR: '1',
  CLIQ_EXECUTOR: path.join(SCRATCH, 'no-executor'),
  CLIQ_JIRA_TOOLS: 'test.none',
  CLIQ_JIRA_SITE: 'test.invalid',
  CLIQ_JIRA_PROJECTS: 'TEST',
  CLIQ_JIRA_SPRINT_FIELD: 'customfield_0',
  CLIQ_HARNESS_DIAGNOSE: 'test.none'
}

function cli(...args: string[]) {
  const result = spawnSync(process.execPath, [MAIN, ...args], {
    cwd: SCRATCH,
    env: SAFE_ENV,
    encoding: 'utf8',
    timeout: 10_000
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function assertNoCrash(stderr: string) {
  assert.doesNotMatch(stderr, /\n\s+at .+:\d+:\d+/, 'stack trace in stderr')
}

describe('command list', () => {
  test('names are unique and are `<noun> <verb>`', () => {
    const names = COMMANDS.map(command => command.name)
    assert.equal(new Set(names).size, names.length)
    for (const name of names) assert.match(name, /^[a-z]+ [a-z]+$/)
  })

  test('each command has a summary, help, and a usage that starts with its name', () => {
    for (const command of COMMANDS) {
      assert.ok(command.summary.trim(), `${command.name}: empty summary`)
      assert.ok(command.help.length, `${command.name}: empty help`)
      assert.ok(command.usage.startsWith(command.name), `${command.name}: usage is "${command.usage}"`)
    }
  })

  test('README names each command', () => {
    const readme = readFileSync(path.join(ROOT, 'README.md'), 'utf8')
    for (const command of COMMANDS) assert.ok(readme.includes(`**${command.name}**`), `README misses ${command.name}`)
  })
})

describe('overview help', () => {
  for (const args of [[], ['--help'], ['-h'], ['help']]) {
    test(`cli-q ${args.join(' ')} lists every command`, () => {
      const { status, stdout } = cli(...args)
      assert.equal(status, 0)
      for (const command of COMMANDS) {
        assert.ok(stdout.includes(command.usage), `missing usage: ${command.usage}`)
        assert.ok(stdout.includes(command.summary), `missing summary: ${command.name}`)
      }
    })
  }

  test('bin/cli-q runs from the shell wrapper', () => {
    const result = spawnSync(path.join(ROOT, 'bin', 'cli-q'), ['--help'], { cwd: SCRATCH, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.ok(result.stdout.includes(COMMANDS[0].usage))
  })
})

describe('noun help', () => {
  for (const noun of NOUNS) {
    const own = COMMANDS.filter(command => command.name.startsWith(`${noun} `))
    const other = COMMANDS.filter(command => !own.includes(command))
    for (const args of [[noun], [noun, '--help'], ['help', noun]]) {
      test(`cli-q ${args.join(' ')} lists only ${noun} commands`, () => {
        const { status, stdout } = cli(...args)
        assert.equal(status, 0)
        for (const command of own) assert.ok(stdout.includes(command.usage), `missing ${command.name}`)
        for (const command of other) assert.ok(!stdout.includes(command.usage), `extra ${command.name}`)
      })
    }
  }
})

describe('command help', () => {
  for (const command of COMMANDS) {
    for (const args of [[...command.name.split(' '), '--help'], [...command.name.split(' '), '-h'], ['help', ...command.name.split(' ')]]) {
      test(`cli-q ${args.join(' ')}`, () => {
        const { status, stdout } = cli(...args)
        assert.equal(status, 0)
        assert.ok(stdout.startsWith(`cli-q ${command.usage}`))
        assert.ok(stdout.includes(command.summary))
        for (const line of command.help) assert.ok(stdout.includes(line), `missing help line: ${line}`)
      })
    }
  }
})

describe('bad input fails cleanly', () => {
  test('unknown noun', () => {
    const { status, stderr } = cli('nope')
    assert.equal(status, 1)
    assert.match(stderr, /unknown command: nope/)
  })

  for (const noun of NOUNS) {
    test(`unknown ${noun} verb`, () => {
      const { status, stderr } = cli(noun, 'nope')
      assert.equal(status, 1)
      assert.match(stderr, new RegExp(`unknown command: ${noun} nope`))
    })
  }

  for (const command of COMMANDS) {
    const words = command.name.split(' ')

    test(`${command.name} rejects an unknown flag and shows its help`, () => {
      const { status, stdout, stderr } = cli(...words, '--no-such-flag')
      assert.equal(status, 1)
      assert.equal(stdout, '')
      assert.match(stderr, /no-such-flag/)
      assert.ok(stderr.includes(`cli-q ${command.usage}`))
      assertNoCrash(stderr)
    })

    test(`${command.name} --json prints a JSON error on stdout`, () => {
      const { status, stdout } = cli(...words, '--json', '--no-such-flag')
      assert.equal(status, 1)
      assert.ok(typeof JSON.parse(stdout).error === 'string')
    })
  }

  const usageErrors: [string[], RegExp][] = [
    [['jira', 'search'], /needs a JQL query/],
    [['jira', 'search', 'x', '--limit', '0'], /--limit must be/],
    [['jira', 'search', 'x', '--limit', '101'], /--limit must be 1 to 100/],
    [['jira', 'view', 'not-a-key'], /not a Jira key/],
    [['harness', 'logs'], /needs an execution link/],
    [['harness', 'logs', 'https://example.com'], /not a Harness execution link/],
    [['session', 'search'], /needs a query/],
    [['call', 'search'], /needs a regex/],
    [['call', 'search', 'x', '--since', 'soon'], /--since must be/],
    [['call', 'search', 'x', '--harness', 'nope'], /unknown harness/],
    [['thread', 'view'], /needs a URL or id/],
    [['thread', 'reply', '123'], /reply needs a body/],
    [['thread', 'resolve'], /needs a review-comment URL or id/],
    [['pr', 'view', 'not-a-pr'], /not a PR number or URL/]
  ]
  for (const [args, message] of usageErrors) {
    test(`cli-q ${args.join(' ')} is a usage error`, () => {
      const { status, stderr } = cli(...args)
      assert.equal(status, 1)
      assert.match(stderr, message)
      assertNoCrash(stderr)
    })
  }

  for (const command of COMMANDS) {
    test(`${command.name} with no args exits without a crash`, () => {
      const { status, stderr } = cli(...command.name.split(' '), '--json')
      assert.ok(status === 0 || status === 1, `exit ${status}`)
      assertNoCrash(stderr)
    })
  }
})

describe('harness links', () => {
  const plain = 'https://app.harness.io/ng/account/A/ci/orgs/default/projects/P/pipelines/L/executions/E/pipeline'
  for (const link of [
    plain,
    'https://app.harness.io/ng/#/account/A/ci/orgs/default/projects/P/pipelines/L/executions/E/pipeline',
    'https://app.harness.io/ng/account/A/module/ci/orgs/default/projects/P/pipelines/L/executions/E/pipeline?stage=S',
    'https://app.harness.io/ng/account/A/ci/orgs/default/projects/P/pipelines/L/deployments/E/pipeline'
  ]) {
    test(`normalizes ${link}`, () => {
      assert.deepEqual(harnessUrl(link), { url: plain, executionId: 'E' })
    })
  }
})
