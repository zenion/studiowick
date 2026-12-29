import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { recentDocumentChanges } from './document-changes.ts'

test('preview groups edits by commit, limited to the requested documents', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'studio-changes-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: root,
      windowsHide: true,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' },
    }).trim()
  assert.deepEqual(await recentDocumentChanges(root, ['docs/page.md'], 1), [])
  git('init', '-q')
  assert.deepEqual(await recentDocumentChanges(root, ['docs/page.md'], 1), [])
  git('config', 'user.name', 'Tester')
  git('config', 'user.email', 'tester@example.com')
  mkdirSync(join(root, 'docs'))
  const paths = ['docs/Ideas.md', 'docs/星 空.md']
  for (const file of [...paths, 'docs/Other.md']) writeFileSync(join(root, file), 'Initial')
  git('add', 'docs')
  git('commit', '-qm', 'Write drafts')
  writeFileSync(join(root, paths[1]), 'Revised')
  git('commit', '-qam', 'Review 星 空', '-m', 'Details')
  const sha = git('rev-parse', 'HEAD')
  writeFileSync(join(root, 'docs/Other.md'), 'Unrelated')
  git('commit', '-qam', 'Other edit')
  const changes = await recentDocumentChanges(root, paths, 2)
  assert.equal(changes.length, 2)
  assert.equal(changes[0].sha, sha)
  assert.ok(Number.isFinite(Date.parse(changes[0].at)))
  assert.equal(changes[0].message, 'Review 星 空')
  assert.deepEqual(changes[0].paths, [paths[1]])
  assert.deepEqual(changes[1].paths, paths)
  assert.deepEqual(await recentDocumentChanges(root, paths, 1), changes.slice(0, 1))
  assert.deepEqual(await recentDocumentChanges(root, [], 1), [])
  assert.deepEqual(await recentDocumentChanges(root, ['docs/Untracked.md'], 1), [])
  await assert.rejects(recentDocumentChanges(join(root, 'missing'), paths, 1), { status: 503 })
})
