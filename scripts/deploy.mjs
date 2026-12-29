import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { hostingPath, hostingSettings, readSettings, root } from './config.ts'

const { values } = parseArgs({
  options: { migrate: { type: 'boolean' }, 'secrets-file': { type: 'string' }, 'dry-run': { type: 'boolean' } },
})
const dry = values['dry-run']
const file = values['secrets-file']
if (!dry && !values.migrate) {
  const { worker, domain, repo, branch } = hostingSettings(readSettings(hostingPath), process.env)
  console.log('Deploying ' + worker + ' to ' + domain + ' using ' + repo + ' at ' + branch)
  process.env.STUDIO_DEPLOY = '1'
}
const cli = fileURLToPath(import.meta.resolve('cf/package.json').replace(/package\.json$/, 'bin/cf'))
function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, windowsHide: true, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
if (values.migrate) {
  const { db, worker } = hostingSettings(readSettings(hostingPath), process.env)
  console.log('Applying sql/ to D1 database ' + db + ' for ' + worker)
  run(process.execPath, [cli, 'd1', 'migrations', 'apply', db, '--dir', 'sql', ...(dry ? ['--dry-run'] : [])])
  process.exit(0)
}
run(process.execPath, [cli, 'build', '--mode', 'production'])
run(process.execPath, [
  cli,
  'deploy',
  '--prebuilt',
  '--no-provision',
  ...(dry ? ['--dry-run'] : []),
  ...(file ? ['--secrets-file', file] : []),
])
