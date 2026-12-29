import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registrationManifest } from './manifest.mjs'

const origin = 'https://studio.example'
const local = 'http://127.0.0.1:4921'

test('app registration supplies a homepage and omits the unused webhook', () => {
  for (const login of [true, false]) {
    const manifest = registrationManifest(origin, local, login)
    assert.equal(manifest.url, origin)
    assert.equal(manifest.redirect_url, local + '/registered')
    assert.equal(Object.hasOwn(manifest, 'hook_attributes'), false)
    assert.deepEqual(manifest.default_events, [])
    assert.equal(manifest.request_oauth_on_install, false)
  }
})

test('only the private repository app requests access to read contents', () => {
  const login = registrationManifest(origin, local, true)
  const reader = registrationManifest(origin, local, false)
  assert.equal(login.public, true)
  assert.deepEqual(login.default_permissions, {})
  assert.deepEqual(login.callback_urls, [origin + '/auth/callback'])
  assert.equal(reader.public, false)
  assert.deepEqual(reader.default_permissions, { contents: 'read' })
  assert.equal(reader.callback_urls, undefined)
})
