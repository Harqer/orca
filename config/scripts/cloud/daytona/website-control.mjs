// Server-only control plane. No browser-selected sandbox, shell command or provider key.
import { createHmac, timingSafeEqual } from 'node:crypto'
import { nativePreviewAddress, attachPreviewCredential } from './native-pairing.mjs'
import { verifyLaunchProof } from './owner-launch-proof.mjs'
const PORT = 6768
const API = 'https://api.daytona.com'
const COOKIE = '__Host-agentic-owner'
const SESSION_SECONDS = 12 * 60 * 60
const quote = (v) => "'" + v.replaceAll("'", "'\\''") + "'"

export function ownerKeyValid(key) { return typeof key === 'string' && /^[a-f0-9]{64}$/.test(key) }
function equal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}
function signature(key, body) { return createHmac('sha256', key).update('agentic-owner-v1:' + body).digest('hex') }
export function issueSession(key, now = Date.now()) {
  const body = String(Math.floor(now / 1000) + SESSION_SECONDS)
  return body + '.' + signature(key, body)
}
export function verifySession(key, value, now = Date.now()) {
  if (!ownerKeyValid(key) || typeof value !== 'string' || !/^\d{1,12}\.[a-f0-9]{64}$/.test(value)) return false
  const [body, mac] = value.split('.')
  const expiry = Number(body), seconds = Math.floor(now / 1000)
  return expiry > seconds && expiry <= seconds + SESSION_SECONDS && equal(mac, signature(key, body))
}
const cookie = (value, maxAge) => COOKIE + '=' + value + '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + maxAge
function readCookie(request) {
  return (request.headers.get('cookie') ?? '').split(';').map(v => v.trim()).find(v => v.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1)
}
function reply(status, body, headers = {}) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', ...headers } })
}
class ControlError extends Error {
  constructor(stage, status = 502) { super(stage); this.stage = stage; this.status = status }
}
export function sameOrigin(request) {
  return request.headers.get('origin') === new URL(request.url).origin
}
function secureUrl(raw) {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new ControlError('Invalid provider endpoint')
  return url
}
export function validateOffer(pairingUrl, address) {
  try { return attachPreviewCredential(pairingUrl, address) }
  catch { throw new ControlError('Native pairing endpoint mismatch') }
}
async function call(url, credential, stage, method = 'GET', body, fetchImpl = fetch) {
  const started = Date.now()
  let response
  try {
    response = await fetchImpl(url, {
    method, headers: { Authorization: 'Bearer ' + credential, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(12000)
    })
  } catch {
    console.warn('[cloud] ' + stage + ' transport failed after ' + (Date.now() - started) + 'ms')
    throw new ControlError(stage + ' — provider request timed out or failed', 504)
  }
  console.info('[cloud] ' + stage + ' HTTP ' + response.status + ' in ' + (Date.now() - started) + 'ms')
  if (!response.ok) {
    const status = [402, 409, 429, 503].includes(response.status) ? response.status : 502
    throw new ControlError(stage + ' — HTTP ' + response.status, status)
  }
  if (response.status === 204) return null
  return response.json()
}
// Daytona ProcessLogsResponse uses frames and a continuation cursor even at EOF.
export function decodeProcessOutput(page) {
  if (!Array.isArray(page?.frames) || page.truncatedHead || page.eof !== true) {
    throw new ControlError('Incomplete native process output')
  }
  return page.frames.filter(frame => frame.channel === 'stdout').map(frame => frame.data).join('')
}
export async function connect(env, { refreshOnly = false, inspectOnly = false, fetchImpl = fetch } = {}) {
  const id = env.DAYTONA_SANDBOX_ID
  if (!/^sbx_[A-Za-z0-9_-]+$/.test(id ?? '') || !env.DAYTONA_API_KEY) throw new ControlError('Cloud configuration missing', 503)
  const base = API + '/sandboxes/' + encodeURIComponent(id)
  const api = (path, stage, method, body) => call(base + path, env.DAYTONA_API_KEY, stage, method, body, fetchImpl)
  let sandbox = await api('', 'Read existing sandbox')
  if (sandbox.id !== id || sandbox.persistent !== true || sandbox.class !== 'linux') throw new ControlError('Unexpected sandbox identity')
  if (inspectOnly) {
    // A diagnostic is read-only, including when the sandbox is paused.
    return { sandboxState: sandbox.status, persistent: true }
  }
  if (refreshOnly && sandbox.status !== 'running') {
    throw new ControlError('Workspace is paused or unavailable. Reconnect to resume it.', 409)
  }
  if (sandbox.status === 'paused' || sandbox.status === 'stopped') {
    const operation = sandbox.status === 'paused' ? 'resume' : 'start'
    try { await api('/' + operation, 'Wake existing sandbox', 'POST') }
    catch (error) { if (error.status !== 409) throw error }
    return { pending: true, stage: 'Waking your existing sandbox' }
  }
  if (['queued', 'pending', 'assigned', 'booting', 'pausing', 'stopping'].includes(sandbox.status)) {
    return { pending: true, stage: 'Waiting for sandbox readiness' }
  }
  if (sandbox.status !== 'running') throw new ControlError('Sandbox is not recoverable', 409)
  const [endpoint, access, execToken] = await Promise.all([
    refreshOnly
      ? api('/ports/' + PORT, 'Verify private preview')
      : api('/ports/' + PORT, 'Configure private preview', 'PUT', { public: false }),
    api('/access-token', 'Issue private preview credential', 'POST', { operations: [], ports: [PORT], ttl_seconds: 3600 }),
    refreshOnly ? Promise.resolve(null) : api('/access-token', 'Issue sandbox-only execution credential', 'POST', { operations: ['toolbox:exec'], ports: [], ttl_seconds: 120 })
  ])
  if (endpoint.public !== false || endpoint.port !== PORT) throw new ControlError('Private preview verification failed')
  const address = secureUrl(endpoint.url)
  if (typeof access.access_token !== 'string' || !access.access_token) throw new ControlError('Invalid preview credential')
  address.protocol = 'wss:'
  address.searchParams.set('daytona_token', access.access_token)
  if (access.operations?.length !== 0 || access.ports?.length !== 1 || access.ports[0] !== PORT || !Number.isFinite(Date.parse(access.expires_at))) throw new ControlError('Preview credential scope invalid')
  if (refreshOnly) return { endpoint: address.href, expiresAt: access.expires_at }
  if (typeof execToken?.access_token !== 'string' || !execToken.access_token ||
    execToken.operations?.length !== 1 || execToken.operations[0] !== 'toolbox:exec' ||
    execToken.ports?.length !== 0) throw new ControlError('Invalid execution credential')
  const toolbox = secureUrl(sandbox.toolbox_proxy_url).href.replace(/\/$/, '') + '/' + encodeURIComponent(id)
  const tool = (path, stage, method, body) => call(toolbox + path, execToken.access_token, stage, method, body, fetchImpl)
  async function run(shellCommand, stage) {
    const proc = await tool('/processes?waitMs=8000&logs=text', stage, 'POST', { kind: 'exec', shellCommand, timeoutMs: 10000 })
    if (typeof proc.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(proc.id)) throw new ControlError(stage)
    try {
      const page = proc.logs?.eof === true ? proc.logs : await tool('/processes/' + encodeURIComponent(proc.id) + '/logs', stage)
      const stdout = decodeProcessOutput(page)
      let result
      try { result = JSON.parse(stdout) } catch { throw new ControlError(stage + ' — invalid native CLI response (exit ' + (Number.isInteger(proc.exitCode) ? proc.exitCode : 'unknown') + ')') }
      if (proc.exitCode !== 0 || proc.reason !== 'exited') {
        // Only allow known diagnostic codes, never log raw output, URLs or provider tokens.
        const rawCode = result?.error?.code ?? result?.result?.reason
        const codes = ['invalid_argument','runtime_unavailable','runtime_access_denied','invalid_advertised_endpoint','forbidden','method_not_found','runtime_error','not_running','pairing_unavailable']
        const code = codes.includes(rawCode) ? rawCode : 'unclassified'
        throw new ControlError(stage + ' — native CLI ' + code + ' (exit ' + (Number.isInteger(proc.exitCode) ? proc.exitCode : 'unknown') + ')')
      }
      return result
    } finally {
      if (proc.state === 'terminal') await tool('/processes/' + encodeURIComponent(proc.id), 'Clean temporary process output', 'DELETE').catch(() => {})
    }
  }
  const cli = '"$HOME/agentic-ide-bootstrap/state/cli/bin/orca" --environment local'
  let pair
  try {
    // The browser verifies status, catalog and UI itself. One CLI call is sufficient to establish pairing.
    pair = await run(cli + ' pair --address ' + quote(nativePreviewAddress(address).href) + ' --rotate --json', 'Renew native pairing')
  } catch (error) {
    console.warn('[cloud] Native pairing unavailable; inspecting runtime process')
    // Do not start a second process while the existing native runtime owns its profile.
    const list = await tool('/processes?state=running', 'Inspect existing runtime processes')
    if (!Array.isArray(list.items)) throw new ControlError('Invalid process catalog')
    const running = list.items.some(p => p.tag === 'agentic-ide-runtime' || p.name === 'agentic-ide-runtime' ||
      String(p.shellCommand ?? '').includes('orcad-server.js') ||
      (Array.isArray(p.argv) && p.argv.some(arg => String(arg).includes('orcad-server.js'))))
    if (running) throw error
    if (!running) {
      const launch = 'umask 077; export PATH="$HOME/.agentic-ide-tools/node_modules/.bin:$PATH"; ' +
        'cd "$HOME/agentic-ide-source" && export ORCA_USER_DATA="$HOME/agentic-ide-bootstrap/state" && ' +
        'exec "$(pwd)/out/runtimes/node-$(cat out/orcad/.runtime-node)/bin/node" out/orcad/orcad-server.js ' +
        '--port 6768 --bind 0.0.0.0 --project-root "$PWD" --pairing-address ' + quote(nativePreviewAddress(address).href) +
        ' --recipe-json >"$HOME/agentic-ide-bootstrap/recipe.json" 2>"$HOME/agentic-ide-bootstrap/serve.log"'
      try {
        await tool('/processes', 'Start existing compiled runtime', 'POST', { kind: 'exec', shellCommand: launch, name: 'agentic-ide-runtime', tag: 'agentic-ide-runtime', keepLogs: 'none' })
      } catch (error) { if (error.status !== 409) throw error }
    }
    return { pending: true, stage: 'Loading existing native runtime' }
  }
  if (!pair.ok || !pair.result?.available || pair.result.scope !== 'runtime') throw new ControlError('Native pairing unavailable')
  return { pairing: validateOffer(pair.result.pairingUrl, address), expiresAt: access.expires_at }

}

export async function handleCloudRequest(request, env = process.env, connectRuntime = connect) {
  const key = env.AGENTIC_OWNER_KEY
  if (!ownerKeyValid(key) || !env.DAYTONA_API_KEY || !env.DAYTONA_SANDBOX_ID) return reply(503, { error: 'Cloud owner configuration is required.' })
  if (request.method === 'GET') return reply(200, { authenticated: verifySession(key, readCookie(request)) })
  if (request.method !== 'POST') return reply(405, { error: 'Method not allowed' })
  if (!sameOrigin(request)) return reply(403, { error: 'Cross-origin request refused' })
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return reply(415, { error: 'JSON required' })
  const length = Number(request.headers.get('content-length') ?? 0)
  if (!Number.isFinite(length) || length > 4096) return reply(413, { error: 'Request too large' })
  let input
  try {
    const raw = await request.text()
    if (raw.length > 4096) return reply(413, { error: 'Request too large' })
    input = JSON.parse(raw)
  } catch { return reply(400, { error: 'Invalid request' }) }
  if (input?.action === 'login') {
    if (!ownerKeyValid(input.key) || !equal(input.key, key)) return reply(401, { error: 'Invalid owner access key' })
    return reply(200, { authenticated: true }, { 'Set-Cookie': cookie(issueSession(key), SESSION_SECONDS) })
  }
  if (input?.action === 'login-launch') {
    if (!verifyLaunchProof(key, input.proof, new URL(request.url).origin)) return reply(401, { error: 'Launch proof expired or invalid. Run the local launcher again.' })
    return reply(200, { authenticated: true }, { 'Set-Cookie': cookie(issueSession(key), SESSION_SECONDS) })
  }
  if (input?.action === 'logout') return reply(200, { authenticated: false }, { 'Set-Cookie': cookie('', 0) })
  if (!verifySession(key, readCookie(request))) return reply(401, { error: 'Sign in first' })
  if (input?.action !== 'connect' && input?.action !== 'refresh-preview' && input?.action !== 'inspect') return reply(400, { error: 'Unknown action' })
  try {
    const result = await connectRuntime(env, { refreshOnly: input.action === 'refresh-preview', ...(input.action === 'inspect' ? { inspectOnly: true } : {}) })
    return reply(result.pending ? 202 : 200, result)
  } catch (error) {
    // Never return provider errors, process output, stack traces or URLs containing credentials.
    console.warn('[cloud] Connect failed: ' + (error instanceof ControlError ? error.stage : 'unexpected internal error'))
    return reply(error instanceof ControlError ? error.status : 502, { error: error instanceof ControlError ? error.stage : 'Cloud connection failed' })
  }
}
