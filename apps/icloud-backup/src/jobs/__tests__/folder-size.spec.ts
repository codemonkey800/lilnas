import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { measureFolder } from 'src/jobs/folder-size'

describe('measureFolder', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'icloud-size-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('counts every file under the folder, however deep', async () => {
    await mkdir(join(root, '2023', '01'), { recursive: true })
    await writeFile(join(root, 'a.jpg'), Buffer.alloc(10))
    await writeFile(join(root, '2023', 'b.heic'), Buffer.alloc(20))
    await writeFile(join(root, '2023', '01', 'c.mov'), Buffer.alloc(30))
    expect(await measureFolder(root)).toEqual({ items: 3, bytes: 60 })
  })

  it('leaves out dot-files such as icloudpd leftovers', async () => {
    await writeFile(join(root, 'a.jpg'), Buffer.alloc(10))
    await writeFile(join(root, '.b.jpg.part'), Buffer.alloc(99))
    expect(await measureFolder(root)).toEqual({ items: 1, bytes: 10 })
  })

  it('counts a folder that does not exist as empty', async () => {
    expect(await measureFolder(join(root, 'nobody'))).toEqual({
      items: 0,
      bytes: 0,
    })
  })
})
