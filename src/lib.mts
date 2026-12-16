import { spawnSync, type SpawnSyncOptions } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { ParseArgsOptionsConfig } from 'node:util'
import { stripVTControlCharacters } from 'node:util'

export const HOME = homedir()

/** Org values (Jira site, tool paths) live here, outside git. `.env.example` lists the keys. */
const ENV_FILE = path.join(import.meta.dirname, '..', '.env')
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE)

export function env(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`set ${name} in ${ENV_FILE} (see .env.example)`)
  return value
}

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json }

export interface Output {
  /** Printed by --json; any JSON-serialisable value. */
  data: unknown
  text: string
  /** Non-zero when the answer is "something is wrong" (failed checks, no matches). */
  exitCode?: number
}

export interface Command {
  name: string
  summary: string
  usage: string
  help: string[]
  options?: ParseArgsOptionsConfig
  run: (
    positionals: string[],
    values: Record<string, string | boolean | string[] | undefined>
  ) => Output | Promise<Output>
}

export class UsageError extends Error {}

export function run(command: string, args: string[], options: SpawnSyncOptions = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...options })
  return {
    status: result.status ?? 1,
    stdout: stripVTControlCharacters(String(result.stdout)),
    stderr: stripVTControlCharacters(String(result.stderr))
  }
}

/** stdout of a command that must succeed. */
export function must(command: string, args: string[], options: SpawnSyncOptions = {}): string {
  const result = run(command, args, options)
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed: ${(result.stderr || result.stdout).trim().slice(0, 500)}`)
  }
  return result.stdout
}

export function parseJson(raw: string): Json {
  const value: unknown = JSON.parse(raw)
  if (!isJson(value)) throw new Error('not JSON')
  return value
}

function isJson(value: unknown): value is Json {
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return true
  if (Array.isArray(value)) return value.every(isJson)
  return typeof value === 'object' && Object.values(value).every(isJson)
}

/** Read `value.a.b.c` from untyped JSON. */
export function get(value: Json | undefined, ...keys: (string | number)[]): Json | undefined {
  let current = value
  for (const key of keys) {
    if (Array.isArray(current) && typeof key === 'number') current = current[key]
    else if (current !== null && typeof current === 'object' && !Array.isArray(current)) current = current[key]
    else return undefined
  }
  return current
}

export const str = (value: Json | undefined): string =>
  typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : ''
export const num = (value: Json | undefined): number => (typeof value === 'number' ? value : 0)
export const list = (value: Json | undefined): Json[] => (Array.isArray(value) ? value : [])

export function oneLine(text: string, max = 160): string {
  const flat = text.replaceAll(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

export function flag(values: Record<string, string | boolean | string[] | undefined>, key: string): boolean {
  return values[key] === true
}

export function option(
  values: Record<string, string | boolean | string[] | undefined>,
  key: string
): string | undefined {
  const value = values[key]
  return typeof value === 'string' ? value : undefined
}

/** A whole-number option of at least `min`; anything else is a usage error. */
export function intOption(
  values: Record<string, string | boolean | string[] | undefined>,
  key: string,
  fallback: number,
  min = 1
): number {
  const raw = option(values, key)
  const value = raw === undefined ? fallback : Number(raw)
  if (!Number.isInteger(value) || value < min) throw new UsageError(`--${key} must be a whole number of at least ${min}`)
  return value
}
