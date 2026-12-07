// @vitest-environment node
/** The actual incremental ALTER, applied to existing rows in a rollback-only schema. */
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { expect, it } from 'vitest'
import { resolveTestDatabase } from '../../test-database'

const database = resolveTestDatabase('hames_test', { skipInCi: true })
it.runIf(database.source !== 'none')(
  'the shipped migration locks every pre-existing history by default',
  async () => {
    if (database.source === 'none') throw new Error('test database was not selected')
    const source = readFileSync(
      new URL('../../../lib/db/client.server.ts', import.meta.url),
      'utf8',
    )
    const migration = source.match(
      /ALTER TABLE conversations\s+ADD COLUMN IF NOT EXISTS private_history_locked\b[^;]+;/,
    )?.[0]
    expect(migration).toBeDefined()
    const schema = `reviewer_eu_${randomUUID().replaceAll('-', '')}`
    const client = new pg.Client({ connectionString: database.url })
    await client.connect()
    try {
      await client.query('BEGIN')
      await client.query(`CREATE SCHEMA "${schema}"`)
      await client.query(`SET LOCAL search_path TO "${schema}"`)
      await client.query('CREATE TABLE conversations (id text PRIMARY KEY)')
      await client.query(
        "INSERT INTO conversations(id) VALUES ('private'),('legacy-null'),('legacy-public')",
      )
      await client.query(migration!)
      const result = await client.query(
        'SELECT id, private_history_locked FROM conversations ORDER BY id',
      )
      expect(result.rows).toHaveLength(3)
      expect(result.rows.map((row) => row.private_history_locked)).toEqual([true, true, true])
      await client.query("INSERT INTO conversations(id) VALUES ('new-unclassified')")
      const next = await client.query(
        "SELECT private_history_locked FROM conversations WHERE id = 'new-unclassified'",
      )
      expect(next.rows[0].private_history_locked).toBe(true)
    } finally {
      await client.query('ROLLBACK')
      const leftover = await client.query(
        'SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS present',
        [schema],
      )
      expect(leftover.rows[0].present).toBe(false)
      await client.end()
    }
  },
)
