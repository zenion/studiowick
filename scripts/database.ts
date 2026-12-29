// Test and local preview adapter. Live requests always use the Worker's D1 binding.
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export function database(path = ':memory:'): D1Database & { close(): void } {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;')
  const root = join(import.meta.dirname, '..', 'sql')
  for (const file of readdirSync(root)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    db.exec(readFileSync(join(root, file), 'utf8'))
  }
  function prepare(query: string, args: SQLInputValue[] = []) {
    function execute() {
      const before = Number(db.prepare('SELECT total_changes() AS n').get()!.n)
      const results = db
        .prepare(query)
        .all(...args)
        .map((row) => ({ ...row }))
      const row = db.prepare('SELECT total_changes() AS n, last_insert_rowid() AS key, changes() AS delta').get()!
      const changes = Number(row.n) === before ? 0 : Number(row.delta)
      return { success: true, results, meta: { changes, last_row_id: Number(row.key), changed_db: changes > 0 } }
    }
    return {
      bind: (...values: (SQLInputValue | undefined)[]) => {
        // Reject missing values even on Node versions that coerce them to SQL NULL.
        if (!values.every((value) => value !== undefined))
          throw new TypeError('Use null for empty database values.')
        return prepare(query, values)
      },
      execute,
      run: async () => execute(),
      all: async () => execute(),
      first: async (key?: string) => {
        const item = execute().results[0]
        return key ? (item?.[key] ?? null) : (item ?? null)
      },
    }
  }
  return {
    prepare,
    async batch(items: ReturnType<typeof prepare>[]) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = items.map((x) => x.execute())
        db.exec('COMMIT')
        return result
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK')
        throw error
      }
    },
    async exec(sql: string) {
      db.exec(sql)
      return { count: 0, duration: 0 }
    },
    close: () => db.close(),
  } as unknown as D1Database & { close(): void }
}
