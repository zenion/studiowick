import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { type DocumentChange, HttpError } from '../src/shared.ts'

export async function recentDocumentChanges(
  root: string,
  paths: string[],
  limit: number,
): Promise<DocumentChange[]> {
  if (!paths.length || limit <= 0) return []
  // ZIP downloads have no local history. Avoid walking into a parent repository.
  if (existsSync(root) && !existsSync(join(root, '.git'))) return []
  try {
    // Each NUL starts a commit. Studio paths cannot contain line breaks, and
    // quotePath=false keeps Unicode filenames identical to the checkout list.
    const { stdout } = await promisify(execFile)(
      'git',
      [
        '--literal-pathspecs',
        '-c',
        'core.quotePath=false',
        'log',
        '--no-merges',
        '--no-renames',
        '--name-only',
        '--encoding=UTF-8',
        '--format=%x00%H%n%cI%n%s',
        '--max-count=' + limit,
        '--',
        ...paths,
      ],
      { cwd: root, windowsHide: true },
    )
    const allowed = new Set(paths)
    return stdout
      .split('\0')
      .slice(1)
      .map((entry) => {
        const [sha, at, message, ...files] = entry.split(/\r?\n/)
        return { sha, at, message, paths: files.filter((path) => allowed.has(path)) }
      })
      .filter((change) => change.paths.length)
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT' && existsSync(root)) return []
    if (existsSync(join(root, '.git'))) {
      try {
        await promisify(execFile)('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, windowsHide: true })
      } catch {
        return [] // Newly initialized repository with no first commit yet.
      }
    }
    throw new HttpError(503, 'Local Git history is unavailable.')
  }
}
