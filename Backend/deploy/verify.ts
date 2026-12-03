const live = await fetch('http://127.0.0.1:3147/health/live', {
  signal: AbortSignal.timeout(5000)
})
if (!live.ok) throw new Error('API liveness failed')
const response = await fetch('http://127.0.0.1:3147/health/ready', {
  signal: AbortSignal.timeout(5000)
})
if (!response.ok) throw new Error('API readiness/recovery proof failed')
const jwks = await fetch('http://127.0.0.1:3147/api/auth/jwks', {
  signal: AbortSignal.timeout(5000)
})
if (!jwks.ok || !((await jwks.json()) as { keys: unknown[] }).keys.length)
  throw new Error('JWKS unavailable')
// Apps with object storage (storage.env) must reach their bucket: write, read
// back and delete a probe object, so a release without working storage fails.
let storage = ''
if (process.env.S3_BUCKET) {
  const bucket = new Bun.S3Client({ region: process.env.S3_REGION || 'garage' })
  const probe = bucket.file('deploy-verify/' + crypto.randomUUID())
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  await probe.write(bytes)
  try {
    if (!Buffer.from(await probe.bytes()).equals(Buffer.from(bytes)))
      throw new Error('Object storage read-back failed')
  } finally {
    await probe.delete()
  }
  if (await probe.exists()) throw new Error('Object storage delete failed')
  storage = ' and object storage'
}
console.log('API readiness, JWKS' + storage + ' passed')
