import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

export interface FolderTotals {
  items: number
  bytes: number
}

/**
 * What is on disk under a person's backup folder: every regular file and its
 * size. This, not the files a run happened to download, is what "backed up"
 * means. icloudpd skips what it already has, so counting a run's downloads
 * undercounts after the first backup. Dot-files (icloudpd's `.part` leftovers,
 * lock files) are not photos and are left out.
 */
export async function measureFolder(dir: string): Promise<FolderTotals> {
  const totals: FolderTotals = { items: 0, bytes: 0 }
  const pending = [dir]
  while (pending.length > 0) {
    const current = pending.pop()!
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch (err) {
      // A folder that does not exist yet has nothing in it.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw err
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const path = join(current, entry.name)
      if (entry.isDirectory()) {
        pending.push(path)
      } else if (entry.isFile()) {
        try {
          totals.bytes += (await stat(path)).size
          totals.items++
        } catch (err) {
          // Gone between the listing and the stat.
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
        }
      }
    }
  }
  return totals
}
