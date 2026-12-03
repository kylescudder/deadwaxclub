/**
 * Cover art bytes live in Deadwax's bucket on Herman's private Garage
 * (S3-compatible) store, keyed by the cover path (`/api/covers/<path>`).
 * Garage is only reachable on the platform-storage network, so the API stores
 * and serves every cover itself. `public.cover_objects` stays the index and
 * authorization row: RLS decides who may write a path.
 *
 * Settings use Bun's standard S3 variables: S3_ENDPOINT, S3_REGION,
 * S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY.
 */
export type StoredCover = {
  body: ReadableStream<Uint8Array>
  size: number
}

export type CoverStore = {
  put(key: string, body: Uint8Array): Promise<void>
  /** Null when the key does not exist. */
  get(key: string): Promise<StoredCover | null>
  delete(key: string): Promise<void>
}

const settingNames = [
  'S3_ENDPOINT',
  'S3_BUCKET',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY'
] as const

export function s3CoverStore(
  env: Record<string, string | undefined> = process.env
): CoverStore {
  const missing = settingNames.filter((name) => !env[name])
  if (missing.length)
    throw new Error(`Cover storage is not configured: ${missing.join(', ')}`)
  const client = new Bun.S3Client({
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION || 'garage',
    bucket: env.S3_BUCKET,
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY
  })
  return {
    async put(key, body) {
      await client.file(key).write(body, { type: 'image/jpeg' })
    },
    async get(key) {
      const file = client.file(key)
      try {
        const { size } = await file.stat()
        return { body: file.stream(), size }
      } catch (error) {
        if ((error as { code?: string }).code === 'NoSuchKey') return null
        throw error
      }
    },
    async delete(key) {
      await client.file(key).delete()
    }
  }
}

/** Used when the API runs without storage (tests that never touch covers). */
export const unconfiguredCoverStore: CoverStore = {
  put: () => Promise.reject(new Error('Cover storage is not configured')),
  get: () => Promise.reject(new Error('Cover storage is not configured')),
  delete: () => Promise.reject(new Error('Cover storage is not configured'))
}

export async function sha256Hex(body: Uint8Array | ReadableStream<Uint8Array>) {
  const hasher = new Bun.CryptoHasher('sha256')
  let size = 0
  if (body instanceof Uint8Array) {
    hasher.update(body)
    size = body.byteLength
  } else {
    const reader = body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      hasher.update(value)
      size += value.byteLength
    }
  }
  return { hash: hasher.digest('hex'), size }
}
