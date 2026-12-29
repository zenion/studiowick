import { Buffer } from 'node:buffer'
import { sign } from 'node:crypto'
import { type DocumentChange, type Env, HttpError } from './shared.ts'

// Installation credentials stay on the server. A GitHub login grants no access
// to repository contents. The worker chooses the installation, repo and branch.
const tokenCache = new WeakMap<Env, { key: string; token: string; expires: number }>()

function githubFetch(path: string, token: string, method = 'GET', payload?: object, raw = false) {
  return fetch('https://api.github.com' + path, {
    method,
    headers: {
      Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      Authorization: 'Bearer ' + token,
      'User-Agent': 'Studiowick',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: payload ? JSON.stringify(payload) : undefined,
    redirect: 'manual',
  })
}

async function request(path: string, token: string, method = 'GET', payload?: object, raw = false) {
  const response = await githubFetch(path, token, method, payload, raw)
  if (response.ok) return response
  await response.body?.cancel()
  throw new HttpError(
    502,
    'GitHub could not complete the request (' + response.status + '). Check the app installation and permissions.',
  )
}

async function credentials(env: Env) {
  const key = [env.APP_ID, env.INSTALLATION_ID, env.REPO].join('/')
  const cached = tokenCache.get(env)
  if (cached?.key === key && cached.expires > Date.now() + 60_000) return cached.token
  const now = Math.floor(Date.now() / 1000)
  const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url')
  const data = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ iss: env.APP_ID, iat: now - 60, exp: now + 540 })
  const signature = sign('sha256', Buffer.from(data), env.PRIVATE_KEY.replace(/\\n/g, '\n'))
  const jwt = data + '.' + signature.toString('base64url')
  const response = await request('/app/installations/' + env.INSTALLATION_ID + '/access_tokens', jwt, 'POST', {
    repositories: [env.REPO.split('/')[1]],
    permissions: { contents: 'read' },
  })
  const result = (await response.json()) as { token: string; expires_at: string }
  tokenCache.set(env, { key, token: result.token, expires: Date.parse(result.expires_at) })
  return result.token
}

// /user must identify the person signing in. Owner-initiated username
// lookups use the read-only installation quota instead of a shared egress IP.
export async function githubProfile(env: Env, identity: { login: string } | { userToken: string }) {
  const login = 'login' in identity ? identity.login : undefined
  const token = 'userToken' in identity ? identity.userToken : await credentials(env)
  const result = await githubFetch(login ? '/users/' + encodeURIComponent(login) : '/user', token)
  if (!result.ok) {
    await result.body?.cancel()
    if (login && result.status === 404)
      throw new HttpError(404, 'GitHub could not find that username. Check the spelling and try again.')
    if (
      result.status === 429 ||
      (result.status === 403 &&
        (result.headers.get('X-RateLimit-Remaining') === '0' || result.headers.has('Retry-After')))
    )
      throw new HttpError(429, 'GitHub is limiting account lookups. Please try again later.')
    console.warn(JSON.stringify({ event: 'github_profile_failed', lookup: !!login, status: result.status }))
    throw new HttpError(502, 'GitHub could not verify the account right now. Please try again later.')
  }
  const user = (await result.json()) as { id: number; login: string; type: string }
  if (user.type !== 'User') throw new HttpError(403, 'Use an individual GitHub account.')
  if (
    !Number.isSafeInteger(user.id) ||
    user.id <= 0 ||
    typeof user.login !== 'string' ||
    !user.login ||
    (login && user.login.toLowerCase() !== login.toLowerCase())
  )
    throw new HttpError(502, 'GitHub returned an unexpected account. Please check the username and try again.')
  return { id: String(user.id), login: user.login }
}

export type Entry = { path: string; sha: string; mode: string; type: string; size?: number }
type Tree = { tree: Entry[]; truncated: boolean }
type TextBatch = Record<string, { text: string | null; isTruncated: boolean } | null>
type HistoryBatch = {
  object: Record<string, { nodes: { oid: string; committedDate: string; message: string }[] }>
}
type Commit = {
  sha: string
  author?: { login: string }
  commit: { author: { name: string; date: string }; message: string }
}
type Ref = { object: { sha: string } }

export async function github(env: Env) {
  const { REPO: repo, BRANCH: branch } = env
  if (
    !/^[\w-]+\/[\w-][\w.-]*$/.test(repo) ||
    !/^[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/.test(branch) ||
    branch.includes('..') ||
    !env.APP_ID ||
    !env.PRIVATE_KEY ||
    !/^\d+$/.test(env.INSTALLATION_ID)
  ) {
    throw new HttpError(503, 'Configure the Studio GitHub App and repository before opening published documents.')
  }
  const token = await credentials(env)
  const root = '/repos/' + repo
  const api = async <T>(path: string): Promise<T> => {
    const res = await request(root + path, token)
    return res.json() as Promise<T>
  }
  async function repository<T>(fields: string) {
    const [owner, name] = repo.split('/')
    const response = await request('/graphql', token, 'POST', {
      query: 'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){' + fields + '}}',
      variables: { owner, name },
    })
    const result = (await response.json()) as { data?: { repository?: T }; errors?: unknown[] }
    if (result.errors?.length || !result.data?.repository)
      throw new HttpError(502, 'Unable to load this document revision from GitHub.')
    return result.data.repository
  }
  return {
    async tree() {
      // Resolve the branch once so every file in this request comes from one commit.
      // Only walk docs recursively. The repository may contain many large assets.
      const commit = (await api<Ref>('/git/ref/heads/' + branch)).object.sha
      const rootTree = await api<Tree>('/git/trees/' + commit)
      const folder = rootTree.tree.find((item) => item.path === 'docs' && item.type === 'tree')
      if (!folder) throw new HttpError(503, 'No published docs directory was found.')
      const files = await api<Tree>('/git/trees/' + folder.sha + '?recursive=1')
      if (files.truncated) throw new HttpError(503, 'GitHub returned an incomplete directory listing.')
      return {
        commit,
        revision: folder.sha,
        files: files.tree.map((item) => ({ ...item, path: 'docs/' + item.path })),
      }
    },
    async bytes(sha: string) {
      // The only accepted identifiers are immutable Git object IDs from a checked tree.
      if (!/^[a-z0-9]+$/i.test(sha)) throw new HttpError(502, 'Unexpected Git object identifier.')
      const response = await request(root + '/git/blobs/' + sha, token, 'GET', undefined, true)
      return new Uint8Array(await response.arrayBuffer())
    },
    async texts(shas: string[]) {
      // Fetch several previously unseen files in a single GitHub request.
      // Resolve immutable blob IDs from the tree, never arbitrary client refs.
      const fields = shas
        .map((sha, i) => 'f' + i + ':object(oid:' + JSON.stringify(sha) + '){... on Blob {text isTruncated}}')
        .join('\n')
      const files = await repository<TextBatch>(fields)
      return shas.map((_, i) => {
        const file = files['f' + i]
        if (!file || file.isTruncated || typeof file.text !== 'string') {
          throw new HttpError(422, 'A document could not be read as complete UTF-8 Markdown.')
        }
        return file.text
      })
    },
    async recent(paths: string[], commit: string, limit: number) {
      // A folder log includes media, retired paths and unrelated merge subjects.
      // Batch the histories of visible pages at the same commit as the tree.
      const changes = new Map<string, DocumentChange>()
      for (let start = 0; start < paths.length; start += 20) {
        const batch = paths.slice(start, start + 20)
        const fields = batch.map(
          (path, i) =>
            `p${i}:history(first:${limit},path:${JSON.stringify(path)}){nodes{oid committedDate message}}`,
        )
        const { object } = await repository<HistoryBatch>(
          `object(oid:${JSON.stringify(commit)}){... on Commit {${fields.join('\n')}}}`,
        )
        batch.forEach((path, i) => {
          for (const { oid, committedDate, message } of object['p' + i].nodes) {
            const change = changes.get(oid)
            if (change) change.paths.push(path)
            else changes.set(oid, { sha: oid, at: committedDate, message: message.split('\n')[0], paths: [path] })
          }
        })
      }
      return [...changes.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, limit)
    },
    async history(path: string, commit: string) {
      const commits = await api<Commit[]>('/commits?' + new URLSearchParams({ path, sha: commit, per_page: '20' }))
      return commits.map((c) => ({
        sha: c.sha,
        author: c.author?.login || c.commit.author.name,
        at: c.commit.author.date,
        message: c.commit.message.split('\n')[0],
      }))
    },
  }
}
