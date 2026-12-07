// @vitest-environment node
/** Layer 1: native stderr bypasses console spies. Capture a fresh process with
 * BAML_LOG=warn and apply the reviewer's zero-occurrence native-output check. */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('captures zero configured credential occurrences in native output', () => {
  const base = process.env.TMPDIR || join(homedir(), 'scratch')
  mkdirSync(base, { recursive: true })
  const scratch = mkdtempSync(join(base, 'bedrock-log-'))
  try {
    const config = join(scratch, 'native.config.mjs')
    writeFileSync(
      config,
      `export default { test: {
      environment: 'node',
      include: ['src/__tests__/lib/inference/reviewer-native-credential-redaction.test.ts'],
      maxWorkers: 1,
    } }`,
    )
    const child = spawnSync(
      process.execPath,
      [
        join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs'),
        'run',
        '--config',
        config,
      ],
      {
        cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
        env: { ...process.env, BAML_LOG: 'warn', TMPDIR: scratch },
        encoding: 'utf8',
        timeout: 30_000,
      },
    )
    const output = child.stdout + child.stderr
    // Same exact synthetic markers as assert-native-log-redaction.py. Do not
    // include output in assertions: a failed check must not repeat credentials.
    for (const marker of [
      'synthetic-session-token',
      'synthetic-bedrock-secret',
      'ASIASYNTHETICEXAMPLE',
    ]) {
      expect.soft(output.split(marker).length - 1, 'native credential occurrences').toBe(0)
    }
    expect(child.error).toBeUndefined()
    expect(child.status, 'native contract subprocess exit').toBe(0)
    expect(output).toContain('4 passed')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}, 40_000)
