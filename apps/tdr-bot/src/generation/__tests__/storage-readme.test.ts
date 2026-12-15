import { spawnSync } from 'child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const README = join(__dirname, '../../..', 'README.md')

/** Every fenced bash block that runs `docker exec` on the storage container. */
function storageBlocks(): string[] {
  const blocks = [
    ...readFileSync(README, 'utf8').matchAll(/```bash\n([\s\S]*?)```/g),
  ]
    .map(m => m[1])
    .filter(block => block.includes('docker exec'))
  return blocks
}

/**
 * A stand-in `docker` that behaves like the real client for `-e NAME`: the
 * variable is only passed on when it is exported in the caller's environment.
 * It fails the call when such a variable is empty.
 */
const FAKE_DOCKER = `#!/bin/bash
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  if [ "\${args[$i]}" = "-e" ]; then
    name="\${args[$((i + 1))]}"
    if [ -z "\${!name}" ]; then
      echo "docker: $name is not in the environment" >&2
      exit 1
    fi
  fi
done
cat > /dev/null
`

describe('storage setup blocks in the README', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'storage-readme-'))
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'docker'), FAKE_DOCKER)
    writeFileSync(join(bin, 'curl'), '#!/bin/bash\necho 000\n')
    chmodSync(join(bin, 'docker'), 0o755)
    chmodSync(join(bin, 'curl'), 0o755)
    mkdirSync(join(dir, 'apps/tdr-bot'), { recursive: true })
    writeFileSync(
      join(dir, 'apps/tdr-bot/.env.prod.decrypted'),
      'MINIO_ACCESS_KEY=test-access\nMINIO_SECRET_KEY=test-secret\n',
    )
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('finds the recreate and check blocks', () => {
    expect(storageBlocks()).toHaveLength(2)
  })

  it.each([0, 1])('block %i hands the key variables to docker exec', index => {
    const result = spawnSync('bash', ['-c', storageBlocks()[index]], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        AK: undefined,
        SK: undefined,
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      },
    })

    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
  })
})
