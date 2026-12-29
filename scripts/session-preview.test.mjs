import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { route } from '../src/router.ts'
import { database } from './database.ts'
import { sessionPreview } from './session-preview.ts'

test('local sessions serve a finished mix, skip broken imports and hide stale entries', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'studiowick-session-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const DB = database()
  t.after(() => DB.close())
  await DB.exec("INSERT INTO members(id,login,role) VALUES ('local','local','owner')")
  const folder = join(root, 'recordings')
  const sample = join(folder, 'demo')
  const identities = join(root, 'speakers.json')
  const manifest = {
    id: 'demo',
    version: 1,
    title: 'Microphone test',
    recordedAt: '2026-01-01T00:00:00Z',
    durationMs: 1000,
    speakers: [
      {
        name: 'Guest',
        discordId: '123',
        source: 'source/0.flac',
        chunks: [{ key: 'chunks/0/0.flac', startMs: 0, durationMs: 1000 }],
      },
    ],
  }
  await mkdir(sample, { recursive: true })
  await writeFile(join(sample, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(join(sample, 'audio.m4a'), '123456789')
  await writeFile(identities, JSON.stringify({ 123: { login: 'editor', id: '42', name: 'Editor' } }))
  await mkdir(join(folder, 'unfinished'))
  await mkdir(join(folder, 'broken'))
  await writeFile(join(folder, 'broken', 'manifest.json'), 'confidential')
  const warning = t.mock.method(console, 'warn', () => {})
  const env = {
    DB,
    OWNER_ID: 'local',
    LOCAL_DOCS: {},
    LOCAL_SESSIONS: await sessionPreview(DB, folder, identities),
    ORIGIN: 'http://127.0.0.1',
  }
  const get = (path = '', headers = {}) =>
    route(new Request(env.ORIGIN + '/api/design-sessions' + path, { headers }), env)
  assert.equal(warning.mock.callCount(), 1)
  assert.doesNotMatch(warning.mock.calls[0].arguments.join(' '), /confidential/)
  const { sessions } = await (await get()).json()
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].status, 'prepared')
  assert.deepEqual(sessions[0].speakers, ['Editor'])
  assert.equal((await get('/demo/manifest.json')).status, 404)
  const audio = await get('/demo/audio', { Range: 'bytes=2-4' })
  assert.equal(audio.status, 206)
  assert.equal(await audio.text(), '345')
  await writeFile(join(sample, 'transcript.json'), '[]')
  assert.equal((await (await get('/demo')).json()).status, 'no_speech')
  await writeFile(join(sample, 'manifest.json'), JSON.stringify({ ...manifest, id: 'other' }))
  env.LOCAL_SESSIONS = await sessionPreview(DB, folder, identities)
  assert.deepEqual((await (await get()).json()).sessions, [])
  assert.equal((await get('/demo/audio')).status, 404)
})
