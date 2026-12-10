import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handleCloudRequest, issueSession, verifySession, validateOffer, decodeProcessOutput } from './website-control.mjs'
const key = 'a'.repeat(64)
const env = { AGENTIC_OWNER_KEY: key, DAYTONA_API_KEY: 'server-only-test-key', DAYTONA_SANDBOX_ID: 'sbx_test' }
const origin = 'https://ide.example'
const request = (body, cookie, site = origin) => new Request(origin + '/api/cloud', {
  method: 'POST', headers: { origin: site, 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body)
})
test('only authorized same-origin requests can wake the sandbox', async () => {
  let calls = 0
  const connect = async () => { calls++; return { pairing: 'test', projects: 1 } }
  assert.equal((await handleCloudRequest(request({ action: 'connect' }), env, connect)).status, 401)
  assert.equal((await handleCloudRequest(request({ action: 'login', key: 'b'.repeat(64) }), env, connect)).status, 401)
  assert.equal(calls, 0)
  const login = await handleCloudRequest(request({ action: 'login', key }), env, connect)
  const cookie = login.headers.get('set-cookie').split(';')[0]
  assert.match(login.headers.get('set-cookie'), /HttpOnly; Secure; SameSite=Strict/)
  assert.equal((await handleCloudRequest(request({ action: 'connect' }, cookie, 'https://other.example'), env, connect)).status, 403)
  assert.equal((await handleCloudRequest(request({ action: 'connect' }, cookie), env, connect)).status, 200)
  assert.equal(calls, 1)
})
test('expired and tampered cookies are refused', () => {
  const now = Date.now(), session = issueSession(key, now)
  assert.equal(verifySession(key, session, now), true)
  assert.equal(verifySession(key, session + 'a', now), false)
  assert.equal(verifySession(key, session, now + 13 * 3600000), false)
})
test('pairing must point to the issued private websocket endpoint', () => {
  const address = new URL('wss://example.com/?daytona_token=preview')
  const offer = { v: 2, scope: 'runtime', endpoint: address.href, deviceToken: 'token', publicKeyB64: 'key' }
  const encode = o => Buffer.from(JSON.stringify(o)).toString('base64url')
  assert.equal(validateOffer(encode(offer), address), encode(offer))
  assert.throws(() => validateOffer(encode({ ...offer, endpoint: 'ws://localhost:6768' }), address))
})

test('Daytona terminal output uses frames and a cursor at EOF', () => {
  assert.equal(decodeProcessOutput({ frames: [{channel: 'stdout', data: '{"ok":'}, {channel: 'stderr', data: 'warning'}, {channel: 'stdout', data: 'true}'}], eof: true, nextCursor: 'cursor', truncatedHead: false }), '{"ok":true}')
  assert.throws(() => decodeProcessOutput({ frames: [], eof: false, nextCursor: 'cursor', truncatedHead: false }))
  assert.throws(() => decodeProcessOutput({ frames: [], eof: true, truncatedHead: true }))
})

test('preview renewal is authenticated, same-origin, and does not request resume', async () => {
  const login = await handleCloudRequest(request({ action: 'login', key }), env)
  const cookie = login.headers.get('set-cookie').split(';')[0]
  let calls = 0
  const renew = async (_env, options) => {
    calls++
    assert.deepEqual(options, { refreshOnly: true })
    return { endpoint: 'wss://preview.example/?daytona_token=short-lived', expiresAt: new Date(Date.now() + 3600000).toISOString() }
  }
  assert.equal((await handleCloudRequest(request({ action: 'refresh-preview' }), env, renew)).status, 401)
  assert.equal((await handleCloudRequest(request({ action: 'refresh-preview' }, cookie, 'https://other.example'), env, renew)).status, 403)
  const response = await handleCloudRequest(request({ action: 'refresh-preview' }, cookie), env, renew)
  assert.equal(response.status, 200)
  assert.equal(calls, 1)
  assert.equal(response.headers.get('cache-control'), 'no-store')
})
