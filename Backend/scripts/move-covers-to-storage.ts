/**
 * Moves legacy cover bytes from public.cover_objects into Deadwax's Garage
 * bucket under the same path. For each row that still has bytes it writes the
 * object, reads it back and compares SHA-256 and size, then clears bytes and
 * records size, sha256 and stored_at. Each row is moved in its own short
 * transaction holding the row lock, so a concurrent PUT of the same cover
 * waits instead of racing it. Safe to re-run: moved rows are skipped, and a
 * row is only changed after its copy is verified.
 *
 * Needs the database OWNER credential (deadwaxclub_owner), because only the
 * owner can read and clear bytes outside the per-user RLS policies, plus the
 * API's storage.env. See deploy/README.md ("Cover storage") for the command.
 *
 * Prints counts only, never paths, bytes or credentials. Exits non-zero if
 * any cover failed.
 */
import { Pool } from 'pg'
import { type CoverStore, s3CoverStore, sha256Hex } from '../src/cover-store'

export type MoveResult = { moved: number, skipped: number, failed: number }

export async function moveCovers(pool: Pool, store: CoverStore, batchSize = 25): Promise<MoveResult> {
  const result: MoveResult = { moved: 0, skipped: 0, failed: 0 }
  let after = ''
  for (;;) {
    const batch = (await pool.query<{ path: string }>(
      'select path from public.cover_objects where bytes is not null and path > $1 order by path limit $2',
      [after, batchSize]
    )).rows
    if (!batch.length) break
    after = batch.at(-1)!.path
    for (const { path } of batch) {
      const client = await pool.connect()
      try {
        await client.query('begin')
        const row = (await client.query<{ bytes: Buffer }>(
          'select bytes from public.cover_objects where path = $1 and bytes is not null for update',
          [path]
        )).rows[0]
        if (!row) {
          // Replaced by a PUT since the batch was listed; it is already in Garage.
          await client.query('rollback')
          result.skipped++
          continue
        }
        const source = await sha256Hex(row.bytes)
        await store.put(path, row.bytes)
        const stored = await store.get(path)
        if (!stored) throw new Error('missing after upload')
        const copy = await sha256Hex(stored.body)
        if (copy.hash !== source.hash || copy.size !== source.size) throw new Error('read-back did not match')
        await client.query(
          'update public.cover_objects set bytes = null, size = $2, sha256 = $3, stored_at = now() where path = $1',
          [path, source.size, source.hash]
        )
        await client.query('commit')
        result.moved++
      } catch {
        await client.query('rollback').catch(() => {})
        result.failed++
      } finally {
        client.release()
      }
    }
  }
  return result
}

if (import.meta.main) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL (owner credential) is required')
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 })
  try {
    const before = (await pool.query<{ count: number }>(
      'select count(*)::int as count from public.cover_objects where bytes is not null'
    )).rows[0]!.count
    const result = await moveCovers(pool, s3CoverStore())
    const remaining = (await pool.query<{ count: number }>(
      'select count(*)::int as count from public.cover_objects where bytes is not null'
    )).rows[0]!.count
    console.log(`${before} legacy covers: ${result.moved} moved, ${result.skipped} already moved, ${result.failed} failed, ${remaining} remaining`)
    process.exitCode = result.failed ? 1 : 0
  } finally {
    await pool.end()
  }
}
