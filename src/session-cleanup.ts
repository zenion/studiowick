import { prefix } from './session-core.ts'

export async function isDeleted(db: D1Database, id: string) {
  return !!(await db.prepare('SELECT 1 FROM design_session_deletions WHERE id=?').bind(id).first())
}

// Only accept a validated session ID. Always include the trailing slash so a
// "trial" deletion cannot remove data from "trial-2". A failed sweep is safe
// to repeat and must leave the database marker in place.
export async function purgeFiles(bucket: R2Bucket, id: string) {
  const base = prefix(id)
  for (const folder of [base, 'archive/' + base]) {
    // Re-list from the start after removal. Each page must make progress.
    // Even a 6-hour, 12-person session fits comfortably within this bound.
    for (let n = 0; ; n++) {
      const page = await bucket.list({ prefix: folder, limit: 500 })
      const keys = page.objects.map(({ key }) => key)
      if (!keys.length && !page.truncated) break
      if (n >= 32 || !keys.length || keys.some((key) => !key.startsWith(folder)))
        throw Error('Cleanup incomplete.')
      await bucket.delete(keys)
    }
  }
  await bucket.delete('recorder-progress/' + id + '.json')
}
