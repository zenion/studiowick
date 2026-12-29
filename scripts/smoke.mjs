// Run the real local adapter and built UI on an ephemeral database.
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { join } from 'node:path'
import { root } from './config.ts'

const socket = createServer().listen(0, '127.0.0.1')
await once(socket, 'listening')
const port = socket.address().port
socket.close()
await once(socket, 'close')
const origin = 'http://127.0.0.1:' + port
const server = Bun.spawn([process.execPath, 'scripts/preview.ts', '--ephemeral'], {
  cwd: root,
  stderr: 'inherit',
  stdout: 'pipe',
  env: {
    ...process.env,
    STUDIO_PORT: String(port),
    STUDIO_NAME: 'Local test',
    RECORDER_DIR: join(root, '.local', crypto.randomUUID()),
  },
})
const timeout = setTimeout(() => server.kill(), 20000)
try {
  let output = ''
  for await (const chunk of server.stdout) {
    output += new TextDecoder().decode(chunk)
    if (output.includes(origin)) break
  }
  assert.ok(output.includes(origin), 'Local preview did not start.')
  const get = (path) => fetch(origin + path)
  const post = (path, data, from = origin) =>
    fetch(origin + '/api/' + path, {
      method: 'POST',
      headers: { origin: from, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    })
  const page = await get('/')
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /id=["']?root/)
  const js = html.match(/src="([^"]+\.js)"/)?.[1]
  assert.ok(js)
  assert.equal((await fetch(new URL(js, origin))).status, 200)
  const session = await (await get('/api/session')).json()
  assert.equal(session.workspace, 'Local test')
  assert.equal(session.local, true)
  assert.equal((await get('/.env')).status, 404)
  assert.equal((await post('tasks', { title: 'Forbidden' }, 'https://foreign.example')).status, 403)
  const response = await post('tasks', { title: 'Check printer settings' })
  assert.equal(response.status, 201)
  const task = await response.json()
  assert.equal(task.id, 'SW-1')
  const found = await (await post('search', { query: 'printer', sources: ['tasks'] })).json()
  assert.equal(found.results[0].id, task.id)
  const pages = await (await get('/api/docs?include=text')).json()
  assert.ok(pages.documents.some((doc) => doc.path === 'docs/index.md'))
  assert.equal((await get('/api/design-sessions')).status, 200)
  console.log('Local preview passed the startup, asset, task, search, document and recording checks.')
} finally {
  clearTimeout(timeout)
  server.kill()
  await server.exited
}
