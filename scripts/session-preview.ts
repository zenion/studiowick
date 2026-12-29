import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { registerSession, type SessionFiles } from '../src/design-sessions.ts'
import { prepared, fileInside, scanRecordings } from './sessions.ts'

export async function sessionPreview(
  db: D1Database,
  root = prepared,
  identitiesFile?: string,
): Promise<SessionFiles> {
  // Never serve stale database entries from a previous recording directory.
  const available = new Set<string>()
  const resolve = async (key: string) => {
    const [prefix, id, name, ...extra] = key.split('/')
    if (prefix !== 'design-sessions' || !name || extra.length || !/^[a-z0-9.-]+$/.test(name))
      throw Error('Unknown session key.')
    if (!available.has(id)) return null
    try {
      const folder = await fileInside(root, id)
      return await fileInside(folder, name)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw e
    }
  }
  const files: SessionFiles = {
    async head(key) {
      const path = await resolve(key)
      return path ? { size: (await stat(path)).size } : null
    },
    async get(key, options) {
      const path = await resolve(key)
      if (!path) return null
      const r = options?.range
      return {
        get body() {
          return Readable.toWeb(
            createReadStream(path, r ? { start: r.offset, end: r.offset + r.length - 1 } : {}),
          ) as ReadableStream<Uint8Array>
        },
        text: () => readFile(path, 'utf8'),
      }
    },
  }
  for (const manifest of await scanRecordings(root, identitiesFile)) {
    try {
      await registerSession(db, manifest)
      available.add(manifest.id)
    } catch {
      console.warn('Could not register a recording. Check for duplicate IDs and database errors.')
    }
  }
  return files
}
