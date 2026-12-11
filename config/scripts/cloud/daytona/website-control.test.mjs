import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handleCloudRequest, issueSession, verifySession, validateOffer, decodeProcessOutput, connect } from './website-control.mjs'
import { nativePreviewAddress, attachPreviewCredential, summarizeNativeStatus } from './native-pairing.mjs'
import { CLOUD_ORIGIN, issueLaunchProof, verifyLaunchProof } from './owner-launch-proof.mjs'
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
  const offer = { v: 2, scope: 'runtime', endpoint: nativePreviewAddress(address).href, deviceToken: 'token', publicKeyB64: 'key' }
  const encode = o => Buffer.from(JSON.stringify(o)).toString('base64url')
  assert.deepEqual(JSON.parse(Buffer.from(validateOffer(encode(offer), address), 'base64url')), { ...offer, endpoint: address.href })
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

const sandboxBase = 'https://api.daytona.com/sandboxes/sbx_test'
const toolboxBase = 'https://toolbox.example/sbx_test'
const previewUrl = 'https://6768-sbx_test.preview.example/'
const previewEndpoint = 'wss://6768-sbx_test.preview.example/?daytona_token=preview-test'
const nativeOffer = {v: 2, scope: 'runtime', endpoint: nativePreviewAddress(previewEndpoint).href, deviceToken: 'native-test', publicKeyB64: 'host-test'}
const offerCode = Buffer.from(JSON.stringify(nativeOffer)).toString('base64url')
const browserOfferCode = Buffer.from(JSON.stringify({...nativeOffer, endpoint:previewEndpoint})).toString('base64url')
const expiry = new Date(Date.now() + 3600000).toISOString()
function providerFixture({state = 'running', privatePort = true, processFails = false, runningRuntime = true, wakeStatus = 202} = {}) {
  const calls = []
  const fetchImpl = async (url, options) => {
    const method = options.method
    const body = options.body ? JSON.parse(options.body) : undefined
    const credential = options.headers.Authorization
    calls.push({url, method, body, credential})
    const json = (value, status = 200) => Response.json(value, {status})
    if (url === sandboxBase && method === 'GET') return json({id: 'sbx_test', class: 'linux', persistent: true, status: state, toolbox_proxy_url: 'https://toolbox.example'})
    if ([sandboxBase + '/resume', sandboxBase + '/start'].includes(url) && method === 'POST') return json({}, wakeStatus)
    if (url === sandboxBase + '/ports/6768' && ['GET','PUT'].includes(method)) return json({port: 6768, public: !privatePort, url: previewUrl})
    if (url === sandboxBase + '/access-token' && method === 'POST') {
      const preview = body.operations.length === 0
      return json({access_token: preview ? 'preview-test' : 'exec-test', operations: body.operations, ports: body.ports, expires_at: expiry}, 201)
    }
    if (url === toolboxBase + '/processes?waitMs=8000&logs=text' && method === 'POST') {
      assert.equal(credential, 'Bearer exec-test')
      assert.match(body.shellCommand, /pair --address/)
      assert.ok(!body.shellCommand.includes('daytona_token'))
      return json({id: 'proc1', state: 'terminal', reason: 'exited', exitCode: processFails ? 1 : 0, logs: {eof: true, truncatedHead: false, nextCursor: 'end', frames: [{channel: 'stdout', data: JSON.stringify({ok: true, result: {available: true, scope: 'runtime', pairingUrl: 'orca://pair?code=' + offerCode}})}]}}, 201)
    }
    if (url === toolboxBase + '/processes/proc1' && method === 'DELETE') return new Response(null, {status: 204})
    if (url === toolboxBase + '/processes?state=running') return json({items: runningRuntime ? [{tag: 'agentic-ide-runtime'}] : []})
    if (url === toolboxBase + '/processes' && method === 'POST') {
      assert.equal(body.name, 'agentic-ide-runtime')
      assert.match(body.shellCommand, /orcad-server\.js/)
      return json({id: 'runtime1', state: 'running'}, 201)
    }
    assert.fail('Unexpected provider route ' + method + ' ' + url)
  }
  return {calls, fetchImpl}
}
test('paused workspace is resumed, never restarted or recreated', async () => {
  const f = providerFixture({state: 'paused'})
  const result = await connect(env, f)
  assert.equal(result.pending, true)
  assert.deepEqual(f.calls.map(c => [c.method, c.url]), [['GET',sandboxBase],['POST',sandboxBase + '/resume']])
})
test('stopped persistent workspace is started, not recreated', async () => {
  const f = providerFixture({state: 'stopped'})
  assert.equal((await connect(env, f)).pending, true)
  assert.equal(f.calls.at(-1).url, sandboxBase + '/start')
})
test('transitional states do not issue duplicate wake requests', async () => {
  for (const state of ['queued','pending','assigned','booting','pausing','stopping']) {
    const f = providerFixture({state})
    assert.equal((await connect(env, f)).pending, true)
    assert.equal(f.calls.length, 1)
  }
})
test('paused diagnostic and passive renewal never wake compute', async () => {
  const f = providerFixture({state: 'paused'})
  assert.deepEqual(await connect(env, {...f, inspectOnly: true}), {sandboxState:'paused', persistent:true})
  await assert.rejects(connect(env, {...f, refreshOnly: true}), /paused or unavailable/)
  assert.equal(f.calls.length, 2)
  assert.ok(f.calls.every(c => c.method === 'GET'))
})
test('running workspace returns native pairing, not the project or execution key', async () => {
  const f = providerFixture()
  const result = await connect(env, f)
  assert.deepEqual(result, {pairing:browserOfferCode, expiresAt:expiry})
  assert.equal(f.calls.filter(c => c.url.startsWith(toolboxBase)).length, 2)
  assert.ok(f.calls.filter(c => c.url.startsWith(toolboxBase)).every(c => c.credential === 'Bearer exec-test'))
  assert.ok(!JSON.stringify(result).includes(env.DAYTONA_API_KEY))
  assert.ok(!JSON.stringify(result).includes('exec-test'))
})
test('preview refresh does not execute native commands or change port configuration', async () => {
  const f = providerFixture()
  assert.deepEqual(await connect(env, {...f, refreshOnly:true}), {endpoint:previewEndpoint, expiresAt:expiry})
  assert.ok(!f.calls.some(c => c.url.startsWith(toolboxBase) || c.method === 'PUT'))
  assert.deepEqual(f.calls.find(c => c.url.endsWith('/access-token')).body.operations, [])
})
test('public preview or unavailable native pairing fails closed', async () => {
  const publicPort = providerFixture({privatePort:false})
  await assert.rejects(connect(env, publicPort), /Private preview verification failed/)
  assert.ok(!publicPort.calls.some(c => c.url.startsWith(toolboxBase)))
  const failed = providerFixture({processFails:true})
  await assert.rejects(connect(env, failed), /Renew native pairing/)
  assert.ok(!failed.calls.some(c => c.url === toolboxBase + '/processes' && c.method === 'POST'))
})
test('restart of missing native runtime uses same profile and only once per request', async () => {
  const f = providerFixture({processFails:true, runningRuntime:false})
  assert.equal((await connect(env, f)).pending,true)
  const starts = f.calls.filter(c => c.url === toolboxBase + '/processes' && c.method === 'POST')
  assert.equal(starts.length,1)
  assert.match(starts[0].body.shellCommand, /agentic-ide-bootstrap\/state/)
})
test('provider budget refusal does not retry or attempt another sandbox', async () => {
  const f = providerFixture({state:'paused',wakeStatus:402})
  await assert.rejects(connect(env,f), /HTTP 402/)
  assert.equal(f.calls.length,2)
})
test('read-only inspection requires a valid owner cookie', async () => {
  const f = providerFixture({state:'paused'})
  const handler = (e, options) => connect(e,{...options,fetchImpl:f.fetchImpl})
  assert.equal((await handleCloudRequest(request({action:'inspect'}),env,handler)).status,401)
  assert.equal(f.calls.length,0)
  const login = await handleCloudRequest(request({action:'login',key}),env,handler)
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const result = await handleCloudRequest(request({action:'inspect'},cookie),env,handler)
  assert.deepEqual(await result.json(),{sandboxState:'paused',persistent:true})
  assert.equal(f.calls.length,1)
})

test('long Daytona port token never enters the native 512-character address', () => {
  const address = new URL(previewUrl.replace('https:', 'wss:'))
  address.searchParams.set('daytona_token', 'x'.repeat(2048))
  assert.ok(address.href.length > 512)
  assert.ok(nativePreviewAddress(address).href.length <= 512)
  const result = JSON.parse(Buffer.from(attachPreviewCredential(offerCode, address), 'base64url'))
  assert.equal(result.endpoint, address.href)
  assert.equal(result.publicKeyB64, nativeOffer.publicKeyB64)
  assert.equal(result.deviceToken, nativeOffer.deviceToken)
})
test('native CLI status uses nested runtime and graph fields', () => {
  const status = {ok:true,result:{app:{running:true},runtime:{reachable:true,state:'ready',runtimeId:'host'},graph:{state:'ready'}}}
  assert.deepEqual(summarizeNativeStatus(status),{reachable:true,state:'ready',graph:'ready',running:true,hasRuntimeId:true})
  assert.equal(summarizeNativeStatus({ok:true,result:{app:{running:false},runtime:{reachable:false,state:'stale_bootstrap',runtimeId:null},graph:{state:'not_running'}}}).reachable,false)
  assert.throws(() => summarizeNativeStatus({ok:true,result:{runtimeId:'host'}}))
})

test('local launcher proof is audience-bound, time-limited and not an owner key or session cookie', () => {
  const now = Date.now()
  const proof = issueLaunchProof(key, now)
  assert.notEqual(proof, key)
  assert.notEqual(proof, issueLaunchProof(key, now))
  assert.equal(verifyLaunchProof(key, proof, CLOUD_ORIGIN, now), true)
  assert.equal(verifyLaunchProof(key, proof, 'https://other.example', now), false)
  assert.equal(verifyLaunchProof('b'.repeat(64), proof, CLOUD_ORIGIN, now), false)
  assert.equal(verifyLaunchProof(key, proof, CLOUD_ORIGIN, now + 91_000), false)
  assert.equal(verifyLaunchProof(key, proof, CLOUD_ORIGIN, now - 91_000), false)
  assert.equal(verifyLaunchProof(key, proof.slice(0,-1) + (proof.endsWith('0') ? '1' : '0'), CLOUD_ORIGIN, now), false)
  assert.equal(verifySession(key, proof, now), false)
  assert.equal(verifyLaunchProof(key, issueSession(key, now), CLOUD_ORIGIN, now), false)
})
test('launcher exchange issues native owner session cookie without waking compute', async () => {
  let calls = 0
  const connect = async () => { calls++; return {} }
  const post = (proof, site = CLOUD_ORIGIN, destination = CLOUD_ORIGIN) => new Request(destination + '/api/cloud', {
    method: 'POST', headers: { origin: site, 'Content-Type': 'application/json' }, body: JSON.stringify({ action:'login-launch', proof })
  })
  const proof = issueLaunchProof(key)
  const login = await handleCloudRequest(post(proof),env,connect)
  assert.equal(login.status,200)
  assert.match(login.headers.get('set-cookie'), /HttpOnly; Secure; SameSite=Strict/)
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const status = await handleCloudRequest(new Request(CLOUD_ORIGIN + '/api/cloud',{headers:{cookie}}),env,connect)
  assert.deepEqual(await status.json(), {authenticated:true})
  assert.equal((await handleCloudRequest(post(proof,'https://other.example'),env,connect)).status,403)
  assert.equal((await handleCloudRequest(post(proof,'https://other.example','https://other.example'),env,connect)).status,401)
  assert.equal((await handleCloudRequest(post(issueLaunchProof(key,Date.now()-100_000)),env,connect)).status,401)
  assert.equal(calls,0)
})
