import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export const root = resolve(import.meta.dirname, '..')
export const settingsPath = resolve(root, '.local/settings.json')
export const hostingPath = resolve(root, '.local/hosting.json')

export function readSettings(path: string): Record<string, unknown> {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'))
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
  }
  throw Error('Check the JSON in ' + path + ' before continuing.')
}

export function localSettings(saved: Record<string, unknown>, env: Record<string, string | undefined> = {}) {
  const name = env.STUDIO_NAME ?? saved.name ?? 'Studiowick'
  const value = env.STUDIO_PORT ?? saved.port ?? 4919
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 60 || /\p{Cc}/u.test(name))
    throw Error('Choose a workspace name of 1 to 60 characters.')
  const port = Number(value)
  if (!/^\d+$/.test(String(value)) || port < 1024 || port > 65535) throw Error('Choose a port from 1024 to 65535.')
  return { name: name.trim(), port }
}

export function hostingSettings(saved: Record<string, unknown>, env: Record<string, string | undefined> = {}) {
  function field(key: string, variable: string, pattern: RegExp, help: string, fallback = '') {
    const value = env[variable] ?? saved[key] ?? fallback
    if (typeof value !== 'string' || !pattern.test(value)) throw Error(variable + ' needs ' + help + '.')
    return value
  }
  const repo = field('repo', 'STUDIO_REPO', /^[\w-]+\/[\w-][\w.-]*$/, 'a GitHub owner/repository')
  const branch = field('branch', 'STUDIO_BRANCH', /^[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/, 'a branch name', 'main')
  if (branch.includes('..')) throw Error('Check the branch name.')
  const domain = field(
    'domain',
    'STUDIO_DOMAIN',
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
    'a hostname like team.example.com',
  )
  const db = field('db', 'STUDIO_D1_ID', /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i, 'the D1 database UUID')
  const grants = field('grants', 'STUDIO_KV_ID', /^[a-f\d]{32}$/i, 'the 32-character KV namespace ID')
  const worker = field('worker', 'STUDIO_WORKER', /^[a-z][a-z0-9-]{0,62}$/, 'a Worker name', 'studiowick')
  return { repo, branch, domain, db, grants, worker }
}
