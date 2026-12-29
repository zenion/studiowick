import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { database } from '../scripts/database.ts'
import { registerSession } from './design-sessions.ts'
import { route } from './router.ts'
import { isDeleted } from './session-cleanup.ts'
import type { SessionListing } from './session-types.ts'
import type { Env } from './shared.ts'

const manifest = {
  id: 'trial',
  version: 1 as const,
  recordedAt: '2026-12-16T00:00:00Z',
  durationMs: 1500,
  title: 'Solo test',
  speakers: [
    {
      name: 'Speaker',
      source: 'source/0.flac',
      chunks: [{ key: 'chunks/0/0.flac', startMs: 0, durationMs: 1500 }],
    },
  ],
}
const base = 'design-sessions/trial/'
const url = '/api/design-sessions'
const keep = [
  'design-sessions/trial-2/audio.m4a',
  'archive/design-sessions/trial-2/transcript.vtt',
  'recorder-progress/trial-2.json',
  'unrelated',
]

async function fixture(t: TestContext) {
  const DB = database()
  t.after(() => DB.close())
  await DB.exec(
    "INSERT INTO members(id,login,role) VALUES ('42','primary','owner'), ('23','second','lead'),('25','third','lead'),('24','former','owner'), ('local','local','owner')",
  )
  await DB.prepare('INSERT INTO studio_co_owners(memberId,ownerId) VALUES (?,?)').bind('23', '42').run()
  for (const id of ['42', '23', '25', '24']) {
    await DB.prepare("INSERT INTO sessions(hash,memberId,expires,kind) VALUES (?,?,?,'web')")
      .bind(
        createHash('sha256')
          .update('cookie-' + id)
          .digest('base64url'),
        id,
        Date.now() + 60_000,
      )
      .run()
  }
  await registerSession(DB, manifest)
  await registerSession(DB, { ...manifest, id: 'trial-2' })
  await DB.exec(`INSERT INTO design_parts VALUES('trial','chunks/0/0.flac','[]');
  INSERT INTO design_reviews VALUES('trial','23','item-1',1,'one'),('trial','42','item-2',1,'two'),('trial-2','42','item-1',0,'keep');
  UPDATE design_sessions SET status='ready';`)
  const keys = new Set([
    ...keep,
    'archive/' + base + 'source/0.flac',
    'recorder-progress/trial.json',
    ...[
      'manifest.json',
      'source/0.flac',
      'audio.m4a',
      'chunks/0/0.flac',
      'transcript.vtt',
      'transcript.json',
      'summary.json',
      'generated-claim.json',
      'generated-response.json',
      'notification.json',
      'narrative.json',
    ].map((k) => base + k),
    ...Array.from({ length: 1004 }, (_, n) => base + 'whisper/0/' + n + '.json'),
  ])
  let fail = false
  const env = {
    DB,
    OWNER_ID: '42',
    ORIGIN: 'https://studio.example',
    SESSION_REVIEWERS: '25',
    RECORDER: { fetch: async () => Response.json({ state: 'ready' }) },
    SESSION_BUCKET: {
      async head(key: string) {
        return keys.has(key) ? { size: 10 } : null
      },
      async list({ prefix, limit }: { prefix: string; limit: number }) {
        const all = [...keys].filter((k) => k.startsWith(prefix))
        return { objects: all.slice(0, limit).map((key) => ({ key })), truncated: all.length > limit }
      },
      async delete(input: string | string[]) {
        for (const key of [input].flat()) {
          if (fail && key.endsWith('audio.m4a')) throw Error('private detail')
          keys.delete(key)
        }
      },
    },
  } as unknown as Env
  const send = (id: string, path = '', method = 'GET', body?: unknown, origin = env.ORIGIN) =>
    route(
      new Request(env.ORIGIN + url + path, {
        method,
        headers: { Cookie: '__Host-studio=cookie-' + id, Origin: origin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env,
    )
  const remove = (id = '42') => send(id, '/trial', 'DELETE', { confirm: 'trial' })
  async function archive(id: string) {
    const response = await send(id)
    assert.equal(response.status, 200)
    return response.json<{ sessions: SessionListing[]; canDelete?: true }>()
  }
  return {
    DB,
    env,
    send,
    archive,
    remove,
    keys,
    fail: (state: boolean) => {
      fail = state
    },
  }
}

test('deletion requires a hosted owner, same origin, exact ID and explicit confirmation', async (t) => {
  const { env, DB, send, archive, remove, keys } = await fixture(t)
  const total = keys.size
  assert.equal((await remove('24')).status, 401)
  assert.equal((await remove('25')).status, 404)
  assert.equal((await remove('unsigned')).status, 401)
  assert.equal((await send('42', '/trial', 'DELETE', { confirm: 'trial' }, 'https://other.example')).status, 403)
  for (const [path, confirm] of [
    ['/trial', 'other'],
    ['/trial?test=1', 'trial'],
    ['/trial/audio', 'trial'],
    ['/trial/', 'trial'],
    ['/unknown', 'unknown'],
  ]) {
    assert.ok((await send('42', path, 'DELETE', { confirm })).status >= 400)
  }
  assert.equal((await send('42', '/trial', 'DELETE', { confirm: 'trial', key: 'archive/' })).status, 400)
  assert.equal((await send('42', '/trial', 'DELETE')).status, 400)
  assert.equal((await archive('25')).canDelete, undefined)
  env.LOCAL_DOCS = {} as Env['LOCAL_DOCS']
  env.OWNER_ID = 'local'
  assert.equal((await remove()).status, 404)
  assert.equal((await archive('42')).canDelete, undefined)
  assert.equal(await isDeleted(DB, 'trial'), false)
  assert.equal(keys.size, total)
})

test('both owners manage the recorder and can permanently remove only one session across pages, files, parts and reviews', async (t) => {
  const { DB, send, archive, remove, keys } = await fixture(t)
  for (const id of ['42', '23']) {
    assert.equal((await archive(id)).canDelete, true)
    assert.equal((await send(id, '/recorder/status')).status, 200)
  }
  assert.deepEqual(await (await remove('23')).json(), { ok: true })
  assert.equal((await remove('42')).status, 200)
  assert.equal(await isDeleted(DB, 'trial'), true)
  assert.deepEqual(keys, new Set(keep))
  assert.equal((await send('42', '/trial')).status, 404)
  assert.equal((await send('25', '/trial/audio')).status, 404)
  await assert.rejects(registerSession(DB, manifest))
  for (const table of ['design_reviews', 'design_parts', 'design_sessions']) {
    const col = table === 'design_sessions' ? 'id' : 'sessionId'
    assert.equal(
      await DB.prepare('SELECT COUNT(*) AS n FROM ' + table + ' WHERE ' + col + '=?')
        .bind('trial')
        .first('n'),
      0,
    )
  }
  assert.equal(await DB.prepare('SELECT note FROM design_reviews').first('note'), 'keep')
  assert.deepEqual(
    (await archive('42')).sessions.map((s) => s.id),
    ['trial-2'],
  )
})

test('partial cleanup is hidden except for an owner retry and resumes without reaching sibling sessions', async (t) => {
  const { DB, send, archive, remove, keys, fail } = await fixture(t)
  fail(true)
  const res = await remove()
  assert.equal(res.status, 503)
  assert.doesNotMatch(await res.text(), /private detail/)
  assert.equal(await isDeleted(DB, 'trial'), true)
  assert.equal((await send('42', '/trial/audio')).status, 404)
  assert.equal((await archive('23')).sessions[0].deleting, true)
  assert.equal((await archive('25')).sessions.length, 1)
  fail(false)
  assert.equal((await remove('23')).status, 200)
  assert.deepEqual(keys, new Set(keep))
})
