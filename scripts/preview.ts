import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { sessionPreview } from './session-preview.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, mkdirSync } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { resolve, relative, isAbsolute, join, sep, extname } from 'node:path'
import { database } from './database.ts'
import { recentDocumentChanges } from './document-changes.ts'
import { route } from '../src/router.ts'
import type { Env } from '../src/shared.ts'

import { root, localSettings, readSettings, settingsPath } from './config.ts'
const docs = await realpath(join(root, 'docs'))
const dist = await realpath(join(root, '.local/bun-dist'))
const { name, port } = localSettings(readSettings(settingsPath), process.env)
const origin = 'http://127.0.0.1:' + port
const store = join(root, '.local')
mkdirSync(store, { recursive: true })
const ephemeral = process.argv.includes('--ephemeral')
const DB = database(ephemeral ? ':memory:' : join(store, 'preview.sqlite'))
await DB.prepare("INSERT OR IGNORE INTO members(id,login,role) VALUES ('local','local','owner')").run()
const mime: Record<string, string> = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain',
}
async function contained(parent: string, part: string) {
  const name = await realpath(resolve(parent, part))
  const sub = relative(parent, name)
  if (!sub || sub.startsWith('..') || isAbsolute(sub) || sub.includes(':')) throw Error('Outside preview')
  return name
}
async function scan(parent: string) {
  const files: string[] = []
  for (const file of await readdir(parent, { withFileTypes: true })) {
    if (file.isSymbolicLink() || file.name.startsWith('.')) continue
    const path = await contained(docs, join(parent, file.name))
    if (file.isDirectory()) files.push(...(await scan(path)))
    if (file.isFile()) files.push('docs/' + relative(docs, path).split(sep).join('/'))
  }
  return files
}
const env: Env = {
  DB,
  LOCAL_SESSIONS: !process.argv.includes('--no-sessions') ? await sessionPreview(DB) : undefined,
  ORIGIN: origin,
  STUDIO_NAME: name,
  REPO: '',
  BRANCH: 'main',
  APP_ID: '',
  PRIVATE_KEY: '',
  INSTALLATION_ID: '',
  OWNER_ID: 'local',
  CLIENT_ID: '',
  CLIENT_SECRET: '',
  LOCAL_DOCS: {
    list: () => scan(docs),
    recent: (paths, limit) => recentDocumentChanges(root, paths, limit),
    async read(path) {
      const file = await contained(docs, path.slice(5))
      if ((await stat(file)).size > 16 * 1024 * 1024) return null
      return readFile(file)
    },
    async history(path) {
      if (!existsSync(join(root, '.git'))) return []
      try {
        const { stdout } = await promisify(execFile)(
          'git',
          ['log', '-15', '--format=%H%x09%an%x09%aI%x09%s', '--', path],
          { cwd: root, windowsHide: true },
        )
        return stdout
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [sha, author, at, message] = line.split('\t')
            return { sha, author, at, message }
          })
      } catch {
        return []
      }
    },
  },
  ASSETS: {
    async fetch(req) {
      const name = new URL(req.url).pathname.slice(1) || 'index.html'
      try {
        if (!/^[\w./-]+$/.test(name) || !mime[extname(name)]) throw Error('invalid')
        const file = await contained(dist, name)
        return new Response(await readFile(file), { headers: { 'Content-Type': mime[extname(file)] } })
      } catch {
        return new Response('Not found', { status: 404 })
      }
    },
  },
}
createServer(async (incoming, outgoing) => {
  try {
    if (
      incoming.headers.host !== '127.0.0.1:' + port ||
      !/^\/(?!\/)/.test(incoming.url || '') ||
      (incoming.headers.origin && incoming.headers.origin !== origin)
    ) {
      outgoing.writeHead(403).end()
      return
    }
    const buffers: Buffer[] = []
    let size = 0
    for await (const chunk of incoming) {
      size += chunk.length
      if (size > 600_000) {
        outgoing.writeHead(413).end()
        return
      }
      buffers.push(chunk)
    }
    const req = new Request(origin + incoming.url, {
      method: incoming.method,
      headers: incoming.headers as Record<string, string>,
      body: buffers.length ? Buffer.concat(buffers) : undefined,
    })
    const response = await route(req, env)
    outgoing.writeHead(response.status, Object.fromEntries(response.headers.entries()))
    if (response.body)
      await pipeline(
        Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>),
        outgoing,
      )
    else outgoing.end()
  } catch {
    if (!outgoing.headersSent) outgoing.writeHead(400).end()
    else outgoing.destroy()
  }
})
  .on('error', (error: NodeJS.ErrnoException) => {
    console.error(
      error.code === 'EADDRINUSE'
        ? 'Port ' + port + ' is in use. Run bun run setup to choose another.'
        : error.message,
    )
    process.exitCode = 1
  })
  .listen(port, '127.0.0.1', () => {
    console.log(name + ' is running at ' + origin + '/')
    console.log('Open Getting started in Documents. Edit the Markdown files in docs/ to make them yours.')
  })
