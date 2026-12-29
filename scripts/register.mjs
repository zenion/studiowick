// One-time GitHub App registration, outside the hosted Worker.
// Never print the manifest conversion result or put credentials in this checkout.
import { createServer } from 'node:http'
import { registrationManifest } from './manifest.mjs'
import { randomBytes, sign } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { mkdirSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

import { hostingPath, hostingSettings, readSettings } from './config.ts'

const { repo, domain } = hostingSettings(readSettings(hostingPath), process.env)
const org = repo.split('/')[0]
const origin = 'https://' + domain
const dir = join(process.env.LOCALAPPDATA || homedir(), 'Studiowick')
mkdirSync(dir, { mode: 0o700, recursive: true })
const output = join(dir, domain + '-deployment.json')
const login = process.argv[2] === '--login'
if (login && !existsSync(output)) throw Error('Register the private repository app first.')
if (!login && existsSync(output))
  throw Error('A deployment file exists for this domain. Use it or rotate the registration deliberately.')
const repository = login ? JSON.parse(readFileSync(output, 'utf8')) : null
if (repository?.CLIENT_ID || repository?.CLIENT_SECRET)
  throw Error('Team sign-in is already configured. Rotate credentials deliberately.')

async function profile(username) {
  if (!/^[a-z0-9][a-z0-9-]{0,38}$/i.test(username ?? ''))
    throw Error('Pass the GitHub username of the workspace owner.')
  const res = await fetch('https://api.github.com/users/' + username, {
    headers: { 'User-Agent': 'Studiowick-Setup' },
    redirect: 'error',
  })
  if (!res.ok) throw Error('GitHub lookup failed. Check the account name and try again.')
  const user = await res.json()
  if (user.login.toLowerCase() !== username.toLowerCase() || !Number.isSafeInteger(user.id))
    throw Error('Check the GitHub account.')
  return user
}
const account = await profile(org)
const organization = account.type === 'Organization'
const registration = organization
  ? 'https://github.com/organizations/' + org + '/settings/apps/new'
  : 'https://github.com/settings/apps/new'
const ownerProfile = login ? null : await profile(process.argv[2])
if (ownerProfile && ownerProfile.type !== 'User')
  throw Error('Use an individual GitHub account as the workspace owner.')
const owner = login ? repository.OWNER_ID : String(ownerProfile.id)
if (
  login &&
  (repository.ORIGIN !== origin || !repository.INSTALLATION_ID || !repository.APP_ID || !repository.PRIVATE_KEY)
)
  throw Error('Check the private repository registration for this hostname.')
const base = 'http://127.0.0.1:4921'
const state = randomBytes(32).toString('base64url')
const manifest = registrationManifest(origin, base, login)
const html = (text) => String(text).replace(/[&"<>']/g, (c) => '&#' + c.charCodeAt(0) + ';')
function page(res, content) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy':
      "default-src 'none'; frame-ancestors 'none'; form-action https://github.com; style-src 'unsafe-inline'",
  })
  res.end(
    '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect Studiowick</title><style>body{max-width:38rem;margin:12vh auto;padding:2rem;font:17px/1.6 system-ui;color:#1c2923;background:#f9faf8}p{color:#3d5147}a,button{font:inherit;display:inline-block;padding:.6em 1em;border:none;border-radius:8px;color:#fff;background:#116450;cursor:pointer;text-decoration:none}</style><h1>Connect Studiowick</h1>' +
      content,
  )
}
let app,
  converting = false,
  closed = false
const b64 = (x) => Buffer.from(JSON.stringify(x)).toString('base64url')
async function check() {
  if (!app || closed) return
  const now = Math.floor(Date.now() / 1000)
  const payload = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ iat: now - 60, exp: now + 300, iss: app.id })
  const token = payload + '.' + sign('sha256', Buffer.from(payload), app.pem).toString('base64url')
  const response = await fetch('https://api.github.com/repos/' + repo + '/installation', {
    headers: {
      Authorization: 'Bearer ' + token,
      'User-Agent': 'Studiowick-Setup',
      Accept: 'application/vnd.github+json',
    },
    redirect: 'error',
  })
  if (!response.ok) {
    await response.body?.cancel()
    return
  }
  const installation = await response.json()
  if (
    installation.app_id !== app.id ||
    installation.account?.id !== account.id ||
    installation.repository_selection !== 'selected' ||
    installation.permissions?.contents !== 'read' ||
    Object.entries(installation.permissions).some(
      ([key, value]) => !['metadata', 'contents'].includes(key) || value !== 'read',
    )
  )
    return
  if (closed) return
  const secrets = {
    ORIGIN: origin,
    OWNER_ID: owner,
    APP_ID: String(app.id),
    INSTALLATION_ID: String(installation.id),
    PRIVATE_KEY: app.pem,
  }
  writeFileSync(output, JSON.stringify(secrets), { mode: 0o600, flag: 'wx' })
  closed = true
  app = null
  console.log('Verified the selected-repository installation. Run node scripts/register.mjs --login next.')
  server.close()
  clearInterval(timer)
  clearTimeout(expiry)
}
function install(res) {
  page(
    res,
    '<p>The app is registered. Choose <strong>Only select repositories</strong>, select <strong>' +
      repo +
      '</strong> alone, then choose Install. Studio checks for the installation automatically.</p><a href="https://github.com/apps/' +
      encodeURIComponent(app.slug) +
      '/installations/new">Install on GitHub</a>',
  )
}
const server = createServer(async (req, res) => {
  if (req.headers.host !== '127.0.0.1:4921' || req.method !== 'GET') return res.writeHead(403).end()
  const url = new URL(req.url, base)
  if (url.pathname === '/') {
    if (app) return install(res)
    const instructions = login
      ? '<p>Signed in as an administrator of <strong>' +
        org +
        '</strong>, create the separate <strong>Studiowick Sign-In</strong> app. This public registration lets invited teammates use GitHub to sign in. It requests no account permissions or repository contents. Keep the repository app private.</p><p>Choose Create GitHub App, then return here automatically. No installation is needed. The helper saves the sign-in credentials privately on this computer.</p>'
      : '<p>Sign into GitHub as an administrator of <strong>' +
        org +
        '</strong>. Create the private app with the generated name. The next screen lets you install it on <strong>' +
        repo +
        '</strong> only.</p><p>Studio needs read-only access to Contents to display published documents. The setup helper saves the deployment credentials privately on this computer.</p>'
    res.setHeader('Set-Cookie', 'setup=' + state + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=1800')
    return page(
      res,
      instructions +
        '<form method="post" action="' +
        registration +
        '?state=' +
        state +
        '"><input type="hidden" name="manifest" value="' +
        html(JSON.stringify(manifest)) +
        '"><button>Review on GitHub</button></form>',
    )
  }
  const code = url.searchParams.get('code')
  if (
    url.pathname !== '/registered' ||
    url.searchParams.get('state') !== state ||
    !req.headers.cookie?.split('; ').includes('setup=' + state) ||
    !code ||
    converting ||
    app
  )
    return res.writeHead(403).end()
  converting = true
  try {
    const r = await fetch('https://api.github.com/app-manifests/' + encodeURIComponent(code) + '/conversions', {
      method: 'POST',
      redirect: 'error',
      headers: { 'User-Agent': 'Studiowick-Setup', Accept: 'application/vnd.github+json' },
    })
    if (!r.ok) throw Error('Conversion declined')
    const record = await r.json()
    if (
      record.owner?.id !== account.id ||
      !record.slug ||
      !record.pem ||
      !record.client_id ||
      !record.client_secret
    )
      throw Error('Unexpected owner')
    if (login) {
      if (
        record.id === Number(repository.APP_ID) ||
        !record.html_url ||
        Object.keys(record.permissions ?? {}).some((p) => p !== 'metadata')
      )
        throw Error('Unexpected login permissions')
      // Retain only the browser client credentials from the identity app.
      const temp = join(dir, randomBytes(16).toString('hex') + '.tmp')
      const combined = { ...repository, CLIENT_ID: record.client_id, CLIENT_SECRET: record.client_secret }
      writeFileSync(temp, JSON.stringify(combined), { mode: 0o600, flag: 'wx' })
      renameSync(temp, output)
      closed = true
      clearInterval(timer)
      clearTimeout(expiry)
      page(res, '<p>Team sign-in is registered. No installation is needed. You can close this tab.</p>')
      console.log('Registered the separate team sign-in app. Use this file for the first deployment: ' + output)
      server.close()
      return
    }
    app = record
    console.log('Registered the GitHub App. Waiting for installation on ' + repo + '.')
    res.writeHead(303, { Location: '/', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' }).end()
  } catch {
    page(
      res,
      '<p>Could not verify the GitHub App. Check that the GitHub owner is correct and reopen the setup page.</p>',
    )
  } finally {
    converting = false
  }
})
const timer = setInterval(() => check().catch(() => console.error('Installation check could not complete.')), 6000)
const expiry = setTimeout(
  () => {
    console.log('Setup expired.')
    clearInterval(timer)
    server.close()
  },
  30 * 60 * 1000,
)
server.listen(4921, '127.0.0.1', () =>
  console.log('Register apps for ' + repo + ' at ' + base + '/. Workspace owner ID: ' + owner),
)
