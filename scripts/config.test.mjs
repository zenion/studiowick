import assert from 'node:assert/strict'
import { test } from 'node:test'
import { localSettings, hostingSettings, readSettings } from './config.ts'

test('a new checkout starts on loopback defaults, with optional per-run overrides', () => {
  assert.deepEqual(localSettings({}), { name: 'Studiowick', port: 4919 })
  const saved = { name: '  The workshop  ', port: 5100 }
  assert.deepEqual(localSettings(saved), { name: 'The workshop', port: 5100 })
  assert.deepEqual(localSettings(saved, { STUDIO_NAME: 'Example', STUDIO_PORT: '8080' }), {
    name: 'Example',
    port: 8080,
  })
  assert.deepEqual(readSettings('nonexistent-' + crypto.randomUUID()), {})
})

test('invalid names and ports fail before the preview can listen', () => {
  for (const port of ['-1', 80, 65536, 2048.5, '4e3', '8080/path']) assert.throws(() => localSettings({ port }))
  for (const name of ['', ' ', 'x'.repeat(61), 'line\nbreak', 3]) assert.throws(() => localSettings({ name }))
})

test('hosting requires explicit targets and rejects paths or schemes in the hostname', () => {
  const saved = {
    repo: 'example/team',
    domain: 'team.example.com',
    db: crypto.randomUUID(),
    grants: 'a'.repeat(32),
  }
  assert.deepEqual(hostingSettings(saved), { ...saved, branch: 'main', worker: 'studiowick' })
  assert.equal(hostingSettings(saved, { STUDIO_BRANCH: 'docs/published' }).branch, 'docs/published')
  for (const key of Object.keys(saved)) assert.throws(() => hostingSettings({ ...saved, [key]: '' }))
  for (const domain of ['https://example.com', 'example.com/api', 'example.com:8443', 'localhost'])
    assert.throws(() => hostingSettings({ ...saved, domain }))
  for (const repo of ['../other', 'user/team.git/other', 'user/..', 'https://example.com/team', '<owner>/team'])
    assert.throws(() => hostingSettings({ ...saved, repo }))
})
