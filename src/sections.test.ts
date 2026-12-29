import assert from 'node:assert/strict'
import { test } from 'node:test'
import { headings, sectionRange } from './sections.ts'

function read(source: string, name: string) {
  const range = sectionRange(source, name)
  return range && source.slice(range.start, range.end)
}

test('a section read includes its heading and descendants until a peer or ancestor', () => {
  const parent = '  ## Schedule ###\n\nPlan.\n'
  const child = '### Milestones\n\n#### Export\nStart here.\n\n'
  const last = '## Branding\nRun.'
  const source = '# Vision\n' + parent + child + last
  assert.equal(read(source, ' SCHEDULE '), parent + child)
  assert.equal(read(source, 'Milestones'), child)
  assert.equal(read(source, 'Branding'), last)
  assert.equal(read(source, 'Vision'), source)
})

test('ignore code and diagrams until a matching fence at least as long as the opener', () => {
  const code = [
    '````md',
    '```',
    '## Too short',
    '    ````',
    '## Too indented',
    '```` more',
    '## Trailing text',
    '  ````` ',
    '~~~mermaid',
    '```',
    '## Wrong marker',
    '~~~',
  ].join('\n')
  const source = '## First\n' + code + '\n## Next\n```\n## Still inside'
  assert.deepEqual(
    headings(source).map((h) => h.name),
    ['First', 'Next'],
  )
  assert.equal(read(source, 'First'), '## First\n' + code + '\n')
})

test('reads return the first matching heading and handle missing sections', () => {
  const source = '# Vision\n## Goals\nFirst\n### GOALS\nSecond\n## End'
  assert.equal(read(source, 'goals'), '## Goals\nFirst\n### GOALS\nSecond\n')
  assert.equal(read(source, 'Missing'), null)
})

test('section reads preserve the original line endings', () => {
  const source = '# Vision\r\n## Goals\r\n\r\nRun.\r\n\r\n## End\r\n'
  assert.equal(read(source, 'Goals'), '## Goals\r\n\r\nRun.\r\n\r\n')
})
