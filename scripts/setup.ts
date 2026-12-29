import { createInterface } from 'node:readline/promises'
import { mkdirSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname } from 'node:path'
import { parseArgs } from 'node:util'
import { root, hostingPath, hostingSettings, localSettings, readSettings, settingsPath } from './config.ts'

async function main() {
  const { values } = parseArgs({
    options: {
      hosted: { type: 'boolean' },
      defaults: { type: 'boolean' },
      name: { type: 'string' },
      port: { type: 'string' },
    },
  })
  const hosted = values.hosted
  const path = hosted ? hostingPath : settingsPath
  const saved = readSettings(path)
  const prompt =
    !values.defaults && process.stdin.isTTY
      ? createInterface({ input: process.stdin, output: process.stdout })
      : null
  const ask = async (key: string, label: string, fallback = '') => {
    const current = String(saved[key] ?? fallback)
    if (!prompt) return current
    const answer = await prompt.question(label + (current ? ' [' + current + ']' : '') + ' ')
    return answer.trim() || current
  }

  try {
    console.log(
      hosted
        ? 'Team hosting\nUse the resources from guides/hosting.md. Keep passwords and keys out of these settings.'
        : 'Welcome to Studiowick. Press Enter to keep each default.\nThis workspace runs on your computer. Team hosting and Discord are optional.',
    )
    const config = hosted
      ? hostingSettings({
          worker: await ask('worker', 'Worker name', 'studiowick'),
          repo: await ask('repo', 'GitHub repository (owner/repository)'),
          branch: await ask('branch', 'Branch to publish', 'main'),
          domain: await ask('domain', 'Workspace hostname (team.example.com)'),
          db: await ask('db', 'D1 database UUID'),
          grants: await ask('grants', 'KV namespace ID'),
        })
      : localSettings({
          name: values.name ?? (await ask('name', 'Workspace name', 'Studiowick')),
          port: values.port ?? (await ask('port', 'Local port', '4919')),
        })
    if (!hosted) {
      console.log('Installing the versions in bun.lock...')
      const install = spawnSync(process.execPath, ['ci', '--ignore-scripts'], {
        cwd: root,
        stdio: 'inherit',
        windowsHide: true,
      })
      if (install.status !== 0)
        throw Error('Install failed. Check your Bun version and network, then run bun run setup again.')
    }
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 })
    if ('repo' in config) {
      console.log('Saved .local/hosting.json for ' + config.repo + '. Nothing was deployed.')
      console.log(
        'Next, apply the database schema with bun run cf:migrate, then register the GitHub apps. See guides/hosting.md.',
      )
    } else {
      console.log('Saved .local/settings.json. Run bun start, then open http://127.0.0.1:' + config.port + '/')
      console.log('Start with a task or edit docs/project-brief.md. For Discord, open recorder/README.md.')
    }
  } finally {
    prompt?.close()
  }
}
main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
