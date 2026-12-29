import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { setup } from '../setup.mjs'

const ask =
  (...values) =>
  async () =>
    values.shift()

test('setup creates a local-only environment once and doctor reads it offline', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'studiowick-setup-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 2 }))
  const path = join(dir, '.env')
  const ids = ['1', '2', '3', '4'].map((n) => n.repeat(18))
  await assert.rejects(setup(ask('not-a-discord-id'), path), /DISCORD_APPLICATION_ID/)
  await assert.rejects(setup(ask(...ids, 'bad\nlabel'), path), /label/)
  await setup(ask(...ids, 'Lee'), path)
  const saved = await readFile(path, 'utf8')
  assert.match(saved, /^DISCORD_BOT_TOKEN=$/m)
  assert.match(saved, /^RECORDER_UPLOAD=0$/m)
  assert.ok(saved.includes(JSON.stringify({ [ids[3]]: 'Lee' })))
  await assert.rejects(setup(ask(...ids, 'Taylor'), path), { code: 'EEXIST' })
  assert.equal(await readFile(path, 'utf8'), saved)
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(DISCORD_|RECORDER_|R2_|STUDIO_)/.test(key)) delete env[key]
  }
  env.DISCORD_BOT_TOKEN = 'fixture-secret'
  const check = (extra) =>
    execFileSync(process.execPath, ['--env-file=' + path, join(import.meta.dirname, '../doctor.mjs')], {
      env: { ...env, ...extra },
      cwd: dir,
      encoding: 'utf8',
      windowsHide: true,
      stdio: 'pipe',
    })
  assert.match(check(), /Audio stays on this machine/)
  assert.throws(
    () => check({ RECORDER_UPLOAD: '1' }),
    (error) => {
      assert.match(error.stderr, /Missing STUDIO_ORIGIN/)
      assert.doesNotMatch(error.stderr, /fixture-secret/)
      return true
    },
  )
})
