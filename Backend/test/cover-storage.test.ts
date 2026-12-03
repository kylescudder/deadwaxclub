import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { connectDatabase } from '../src/database'
import { createApplication } from '../src/application'
import { createAuth } from '../src/auth'
import { type CoverStore, s3CoverStore, sha256Hex } from '../src/cover-store'
import { moveCovers } from '../scripts/move-covers-to-storage'

const databaseURL = process.env.TEST_DATABASE_URL
if (!databaseURL || new URL(databaseURL).pathname !== '/deadwax_test') {
  throw new Error('Set TEST_DATABASE_URL to a disposable deadwax_test database')
}

// Storage tests run against a real Garage (./start-storage.sh) when
// TEST_S3_ENDPOINT is set, and are skipped otherwise.
const garageEndpoint = process.env.TEST_S3_ENDPOINT
const garage = garageEndpoint
  ? s3CoverStore({
    S3_ENDPOINT: garageEndpoint,
    S3_REGION: 'garage',
    S3_BUCKET: process.env.TEST_S3_BUCKET || 'deadwax-covers',
    // The development-only key from start-storage.sh.
    S3_ACCESS_KEY_ID: 'GK0000000000000000000000de',
    S3_SECRET_ACCESS_KEY: '00000000000000000000000000000000000000000000000000000000000000de'
  })
  : undefined
const withGarage = garage ? test : test.skip

const { db, pool } = connectDatabase(databaseURL)
const origin = 'http://localhost:3147'
const verifyLinks = new Map<string, string>()
const auth = createAuth(db, {
  baseURL: origin,
  powerSyncURL: 'https://sync.example.test',
  secret: 'deadwax-disposable-test-secret-only',
  sendEmail: async (email, kind, url) => {
    if (kind === 'verify') verifyLinks.set(email, url)
  }
})

/** In-memory bucket that records calls, for tests that need no Garage. */
function memoryStore(overrides: Partial<CoverStore> = {}) {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>()
  const calls: string[] = []
  const store: CoverStore = {
    async put(key, body) {
      calls.push('put ' + key)
      objects.set(key, new Uint8Array(body))
    },
    async get(key) {
      calls.push('get ' + key)
      const body = objects.get(key)
      return body ? { body: new Response(body).body!, size: body.byteLength } : null
    },
    async delete(key) {
      calls.push('delete ' + key)
      objects.delete(key)
    },
    ...overrides
  }
  return { store, objects, calls }
}

const refreshLease = () => pool.query(
  "insert into public.recovery_lease values (1, now(), now(), 'cover-storage-test') on conflict (id) do update set snapshot_started_at = now(), verified_at = now()"
)
beforeAll(refreshLease)
beforeEach(async () => {
  await refreshLease()
  await pool.query('truncate public.auth_rate_limit')
})
afterAll(() => pool.end())

const authApp = createApplication(auth, pool, origin)

function call(app: (request: Request) => Promise<Response>, path: string, options?: { body?: unknown, token?: string }) {
  const headers = new Headers()
  if (options?.body) headers.set('content-type', 'application/json')
  if (options?.token) headers.set('authorization', 'Bearer ' + options.token)
  return app(new Request(new URL(path, origin), {
    method: options?.body ? 'POST' : 'GET',
    headers,
    body: options?.body ? JSON.stringify(options.body) : undefined
  }))
}

function putCover(app: (request: Request) => Promise<Response>, path: string, bytes: Uint8Array<ArrayBuffer>, token?: string) {
  const headers = new Headers({ 'content-type': 'image/jpeg' })
  if (token) headers.set('authorization', 'Bearer ' + token)
  return app(new Request(new URL('/api/covers/' + path, origin), { method: 'PUT', headers, body: bytes }))
}

type Account = { token: string, id: string, collectionID: string }

async function account(name: string): Promise<Account> {
  const email = `${name.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}@example.test`
  const credentials = { email, password: 'test-only-password' }
  expect((await call(authApp, '/api/auth/sign-up/email', { body: { ...credentials, name } })).status).toBe(200)
  expect((await call(authApp, verifyLinks.get(email)!)).status).toBeLessThan(400)
  const signIn = await call(authApp, '/api/auth/sign-in/email', { body: credentials })
  const { token, user } = await signIn.json() as { token: string, user: { id: string } }
  const profile = await (await call(authApp, '/api/me', { token })).json() as { primary_collection_id: string }
  return { token, id: user.id, collectionID: profile.primary_collection_id }
}

/** Creates an owned record of a new pressing through the sync upload path; returns its cover path. */
async function ownedCoverPath(owner: Account) {
  const album = crypto.randomUUID()
  const pressing = crypto.randomUUID()
  for (const change of [
    { id: album, table: 'albums', op: 'put', data: { dedupe_key: 'cover-test:' + album, title: 'Cover Test', artist: 'Deadwax' } },
    { id: pressing, table: 'record_pressings', op: 'put', data: { album_id: album, dedupe_key: 'cover-test:' + pressing } },
    { id: crypto.randomUUID(), table: 'records', op: 'put', data: { record_pressing_id: pressing, collection_id: owner.collectionID, status: 'owned' } }
  ]) {
    expect((await call(authApp, '/api/sync/upload', { body: change, token: owner.token })).status).toBe(200)
  }
  return `deadwax/cover_test/${pressing}/primary.jpg`
}

function jpeg(size = 64) {
  const bytes = crypto.getRandomValues(new Uint8Array(size))
  bytes.set([0xff, 0xd8, 0xff])
  return bytes
}

async function row(path: string) {
  return (await pool.query(
    'select bytes, size, sha256, stored_at is not null as stored from public.cover_objects where path = $1', [path]
  )).rows[0] as { bytes: Buffer | null, size: number | null, sha256: string | null, stored: boolean } | undefined
}

async function insertLegacy(bytes: Uint8Array) {
  const path = `legacy/cover_test/${crypto.randomUUID()}/primary.jpg`
  await pool.query(
    'insert into public.cover_objects (path, pressing_id, bytes) values ($1, $2, $3)',
    [path, path.split('/')[2], Buffer.from(bytes)]
  )
  return path
}

let owner: Account
let outsider: Account
beforeAll(async () => {
  owner = await account('Owner')
  outsider = await account('Outsider')
  // More records than the free allowance.
  await pool.query('update public.profiles set is_premium_account = true where id = $1', [owner.id])
})

describe('covers through Garage', () => {
  withGarage('a writer stores a cover in Garage and everyone reads it back with the same headers', async () => {
    const app = createApplication(auth, pool, origin, undefined, undefined, garage)
    const path = await ownedCoverPath(owner)
    const first = jpeg(4096)
    const response = await putCover(app, path, first, owner.token)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ accepted: true })
    const digest = await sha256Hex(first)
    expect(await row(path)).toEqual({ bytes: null, size: first.byteLength, sha256: digest.hash, stored: true })
    expect(await sha256Hex((await garage!.get(path))!.body)).toEqual(digest)

    // Signed out, as the website and other devices read it.
    const served = await call(app, '/api/covers/' + path)
    expect(served.status).toBe(200)
    expect(served.headers.get('content-type')).toBe('image/jpeg')
    expect(served.headers.get('x-content-type-options')).toBe('nosniff')
    expect(Buffer.from(await served.arrayBuffer()).equals(Buffer.from(first))).toBe(true)

    // Replacing a cover replaces the object and its metadata.
    const second = jpeg(128)
    expect((await putCover(app, path, second, owner.token)).status).toBe(200)
    expect((await row(path))?.sha256).toBe((await sha256Hex(second)).hash)
    expect(Buffer.from(await (await call(app, '/api/covers/' + path)).arrayBuffer()).equals(Buffer.from(second))).toBe(true)
    await garage!.delete(path)
  })

  withGarage('a Garage the API cannot write to refuses the upload and stores no row', async () => {
    const broken = s3CoverStore({
      S3_ENDPOINT: garageEndpoint,
      S3_BUCKET: process.env.TEST_S3_BUCKET || 'deadwax-covers',
      S3_ACCESS_KEY_ID: 'GK0000000000000000000000de',
      S3_SECRET_ACCESS_KEY: 'f'.repeat(64)
    })
    const app = createApplication(auth, pool, origin, undefined, undefined, broken)
    const path = await ownedCoverPath(owner)
    const response = await putCover(app, path, jpeg(), owner.token)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ code: 'temporarily_unavailable' })
    expect(await row(path)).toBeUndefined()
    expect(await garage!.get(path)).toBeNull()
  })

  withGarage('the backfill copies legacy bytes to Garage, verifies them, clears bytes and is idempotent', async () => {
    const legacy = [jpeg(10), jpeg(5000), jpeg(3)]
    const paths = []
    for (const bytes of legacy) paths.push(await insertLegacy(bytes))

    // A copy that does not read back identically is never committed.
    const corrupt: CoverStore = { ...garage!, put: (key, body) => garage!.put(key, body.map((byte) => byte ^ 0xff)) }
    const refused = await moveCovers(pool, corrupt, 2)
    expect(refused.moved).toBe(0)
    expect(refused.failed).toBeGreaterThanOrEqual(legacy.length)
    for (const [index, path] of paths.entries()) {
      expect((await row(path))?.bytes?.equals(Buffer.from(legacy[index]!))).toBe(true)
    }

    const first = await moveCovers(pool, garage!, 2)
    expect(first.failed).toBe(0)
    expect(first.moved).toBeGreaterThanOrEqual(legacy.length)
    const app = createApplication(auth, pool, origin, undefined, undefined, garage)
    for (const [index, path] of paths.entries()) {
      const bytes = legacy[index]!
      const digest = await sha256Hex(bytes)
      expect(await row(path)).toEqual({ bytes: null, size: bytes.byteLength, sha256: digest.hash, stored: true })
      expect(await sha256Hex((await garage!.get(path))!.body)).toEqual(digest)
      const served = await call(app, '/api/covers/' + path)
      expect(Buffer.from(await served.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true)
    }
    expect((await pool.query('select count(*)::int as count from public.cover_objects where bytes is not null')).rows[0].count).toBe(0)

    expect(await moveCovers(pool, garage!, 2)).toEqual({ moved: 0, skipped: 0, failed: 0 })
    for (const path of paths) await garage!.delete(path)
  })
})

describe('cover authorization and fallbacks', () => {
  test('RLS still refuses covers from anyone who is not a writer of a live record with that pressing', async () => {
    const { store, calls } = memoryStore()
    const app = createApplication(auth, pool, origin, undefined, undefined, store)
    const path = await ownedCoverPath(owner)
    expect((await putCover(app, path, jpeg())).status).toBe(401)
    const refused = await putCover(app, path, jpeg(), outsider.token)
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({ code: 'permission_denied' })
    expect(await row(path)).toBeUndefined()

    // Nor can an outsider replace a cover that already exists.
    expect((await putCover(app, path, jpeg(), owner.token)).status).toBe(200)
    const before = await row(path)
    expect((await putCover(app, path, jpeg(), outsider.token)).status).toBe(403)
    expect(await row(path)).toEqual(before)
    expect(calls.filter((entry) => entry.startsWith('put'))).toEqual(['put ' + path])

    // Validation is unchanged.
    expect((await putCover(app, path, new Uint8Array([0x89, 0x50, 0x4e, 0x47]), owner.token)).status).toBe(422)
    expect((await putCover(app, path, jpeg(5242881), owner.token)).status).toBe(422)
    expect((await putCover(app, 'not/a/cover.jpg', jpeg(), owner.token)).status).toBe(404)
  })

  test('legacy bytes are served from the row until moved, and unknown covers are 404', async () => {
    const { store, calls } = memoryStore()
    const app = createApplication(auth, pool, origin, undefined, undefined, store)
    const bytes = jpeg()
    const path = await insertLegacy(bytes)
    const served = await call(app, '/api/covers/' + path)
    expect(served.status).toBe(200)
    expect(served.headers.get('content-type')).toBe('image/jpeg')
    expect(served.headers.get('x-content-type-options')).toBe('nosniff')
    expect(Buffer.from(await served.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true)
    expect(calls).toEqual([])

    // No row: 404 without asking the bucket. Row in Garage but object gone: 404.
    expect((await call(app, `/api/covers/legacy/cover_test/${crypto.randomUUID()}/primary.jpg`)).status).toBe(404)
    await pool.query("update public.cover_objects set bytes = null, size = 3, sha256 = repeat('0', 64), stored_at = now() where path = $1", [path])
    expect((await call(app, '/api/covers/' + path)).status).toBe(404)
    expect(calls).toEqual(['get ' + path])
    await pool.query('delete from public.cover_objects where path = $1', [path])
  })

  test('a failed bucket write rolls the row back and keeps legacy bytes', async () => {
    const failing = memoryStore({ put: () => Promise.reject(new Error('Garage unavailable')) })
    const app = createApplication(auth, pool, origin, undefined, undefined, failing.store)
    const path = await ownedCoverPath(owner)
    expect((await putCover(app, path, jpeg(), owner.token)).status).toBe(503)
    expect(await row(path)).toBeUndefined()

    // An existing legacy cover is left exactly as it was.
    const legacy = jpeg()
    await pool.query('insert into public.cover_objects (path, pressing_id, bytes) values ($1, $2, $3)', [path, path.split('/')[2], Buffer.from(legacy)])
    expect((await putCover(app, path, jpeg(), owner.token)).status).toBe(503)
    expect(await row(path)).toEqual({ bytes: Buffer.from(legacy), size: null, sha256: null, stored: false })
    await pool.query('delete from public.cover_objects where path = $1', [path])
  })

  test('a new object whose row fails to commit is removed from the bucket', async () => {
    // The recovery fence rechecks at commit; let the backup proof expire while
    // the object is being written.
    const { store, objects, calls } = memoryStore()
    const app = createApplication(auth, pool, origin, undefined, undefined, {
      ...store,
      async put(key, body) {
        await store.put(key, body)
        await pool.query("update public.recovery_lease set snapshot_started_at = now() - interval '11 minutes'")
      }
    })
    const path = await ownedCoverPath(owner)
    expect((await putCover(app, path, jpeg(), owner.token)).status).toBe(503)
    await refreshLease()
    expect(await row(path)).toBeUndefined()
    expect(objects.size).toBe(0)
    expect(calls).toEqual(['put ' + path, 'delete ' + path])
  })

  test('the API reports unconfigured storage as unavailable', async () => {
    const path = await ownedCoverPath(owner)
    expect((await putCover(authApp, path, jpeg(), owner.token)).status).toBe(503)
    expect(await row(path)).toBeUndefined()
  })
})

describe('cover_objects migration', () => {
  test('is re-runnable and keeps the previous API image working', async () => {
    const client = await pool.connect()
    try {
      await client.query('begin')
      await client.query(await Bun.file(new URL('../db/migrations/0003_cover_object_storage.sql', import.meta.url)).text())
      const path = `legacy/cover_test/${crypto.randomUUID()}/primary.jpg`
      const bytes = Buffer.from(jpeg())
      // The previous image's PUT and GET statements, unchanged.
      const previousPut = 'insert into public.cover_objects (path, pressing_id, bytes) values ($1, $2, $3) on conflict (path) do update set bytes = excluded.bytes'
      await client.query(previousPut, [path, path.split('/')[2], bytes])
      expect((await client.query('select bytes from public.cover_objects where path = $1', [path])).rows[0].bytes.equals(bytes)).toBe(true)
      // It can also overwrite a cover that was moved to Garage; this API then serves those newer bytes.
      await client.query("update public.cover_objects set bytes = null, size = 3, sha256 = repeat('a', 64), stored_at = now() where path = $1", [path])
      await client.query(previousPut, [path, path.split('/')[2], bytes])
      expect((await client.query('select bytes is not null as legacy from public.cover_objects where path = $1', [path])).rows[0].legacy).toBe(true)
      // A row without bytes must say what is stored.
      await client.query('savepoint incomplete')
      await expect(client.query('update public.cover_objects set bytes = null, size = null where path = $1', [path])).rejects.toMatchObject({ code: '23514' })
      await client.query('rollback to savepoint incomplete')
      await expect(client.query("update public.cover_objects set bytes = null, size = 3, sha256 = 'not-a-digest', stored_at = now() where path = $1", [path])).rejects.toMatchObject({ code: '23514' })
    } finally {
      await client.query('rollback')
      client.release()
    }
  })
})
