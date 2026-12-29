import { type Env, HttpError } from './shared.ts'

type Page = { path: string; sha: string; text: string; title: string; status: string }
type Collection = { revision: string; documents: Page[] }
type Loader = (env: Env, previous?: string) => Promise<Collection>
type Cached = { revision: string | null; checked: number; page: string | null }
type Snapshot = {
  revision: string
  checkedAt?: string
  refreshing?: boolean
  documents?: Page[]
  unchanged?: boolean
}

const recheck = 120_000
const maxAge = 600_000
const source = (env: Env) => env.REPO + ':' + env.BRANCH

export async function invalidate(env: Env) {
  await env.DB.prepare('DELETE FROM doc_cache WHERE source=?').bind(source(env)).run()
}

// A short lease coalesces reads across Workers. Deleting the header cancels
// any in-flight rebuild. Every statement checks the same unique lease so a
// slow response cannot overwrite a newer publication, even after a timeout.
export async function refreshCache(env: Env, load: Loader) {
  const key = source(env)
  const lease = crypto.randomUUID()
  const now = Date.now()
  const claimed = await env.DB.prepare(
    `INSERT INTO doc_cache(source,lease,lease_until) VALUES (?,?,?)
     ON CONFLICT(source) DO UPDATE SET lease=excluded.lease,lease_until=excluded.lease_until
     WHERE lease_until <= ? AND checked <= ? RETURNING revision`,
  )
    .bind(key, lease, now + 45_000, now, now - recheck)
    .first<{ revision: string | null }>()
  if (!claimed) return
  try {
    const fresh = await load(env, claimed.revision ?? undefined)
    const revision = fresh.revision
    const statements = []
    if (revision !== claimed.revision) {
      statements.push(
        env.DB.prepare(
          'DELETE FROM doc_pages WHERE source IN (SELECT source FROM doc_cache WHERE source=? AND lease=?)',
        ).bind(key, lease),
      )
      const insert = env.DB.prepare(
        'INSERT INTO doc_pages(source,position,page) SELECT source,?,? FROM doc_cache WHERE source=? AND lease=?',
      )
      fresh.documents.forEach((page, i) => statements.push(insert.bind(i, JSON.stringify(page), key, lease)))
    }
    statements.push(
      env.DB.prepare(
        'UPDATE doc_cache SET revision=?, checked=?, lease=NULL, lease_until=0 WHERE source=? AND lease=?',
      ).bind(revision, Date.now(), key, lease),
    )
    await env.DB.batch(statements)
  } catch (error) {
    await env.DB.prepare('UPDATE doc_cache SET lease=NULL, lease_until=0 WHERE source=? AND lease=?')
      .bind(key, lease)
      .run()
    throw error
  }
}

export function backgroundRefresh(env: Env, ctx: Pick<ExecutionContext, 'waitUntil'>, load: Loader) {
  ctx.waitUntil(
    refreshCache(env, load).catch((error) => {
      console.warn(
        JSON.stringify({ event: 'docs_refresh_failed', status: error instanceof HttpError ? error.status : 500 }),
      )
    }),
  )
}

export async function cachedCollection(
  env: Env,
  load: Loader,
  known: string | null,
  ctx?: Pick<ExecutionContext, 'waitUntil'>,
): Promise<Snapshot | null> {
  if (env.LOCAL_DOCS) return load(env)
  // A single consistent read. For an unchanged browser poll, only the
  // revision and timestamp travel from D1 to the Worker.
  const read = async () =>
    (
      await env.DB.prepare(
        `SELECT c.revision,c.checked,p.page FROM doc_cache c
     LEFT JOIN doc_pages p ON p.source=c.source AND c.revision<>?
     WHERE c.source=? AND c.revision IS NOT NULL ORDER BY p.position`,
      )
        .bind(known ?? '', source(env))
        .all<Cached>()
    ).results
  let rows = await read()
  const age = Date.now() - (rows[0]?.checked ?? 0)
  const refreshing = !!ctx && age >= recheck && age < maxAge
  if (refreshing) backgroundRefresh(env, ctx, load)
  else if (!rows.length || age >= recheck) {
    // No stale data on cold starts, known changes or MCP reads.
    await refreshCache(env, load)
    rows = await read()
    if (!rows.length || Date.now() - rows[0].checked >= recheck) {
      if (ctx) return null
      throw new HttpError(503, 'Published documents are refreshing. Try again shortly.')
    }
  }
  const header = {
    revision: rows[0].revision!,
    checkedAt: new Date(rows[0].checked).toISOString(),
    refreshing,
  }
  return header.revision === known
    ? { ...header, unchanged: true }
    : { ...header, documents: rows.map((row) => JSON.parse(row.page!) as Page) }
}
