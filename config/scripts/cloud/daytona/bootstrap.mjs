// Administrative bootstrap; never import this module into the browser bundle.
// Daytona v2: https://www.daytona.com/docs/quickstart
// Run from the checkout with Node 24 and DAYTONA_API_KEY in the local .env.
import { Daytona } from '@daytona/sdk'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import process from 'node:process'

const port = 6768
const mode = process.argv[2] ?? 'smoke'
if (!['smoke', 'provision'].includes(mode)) throw new Error('Use smoke or provision')
if (!process.env.DAYTONA_API_KEY?.trim()) {
  throw new Error('DAYTONA_API_KEY is missing. Load your local .env with node --env-file=.env')
}
const daytona = new Daytona()
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'"
const webOrigin = 'https://agentic-sarympjp3-mddlecloudy-7106s-projects.vercel.app'
let sandbox
let keep = false
let stage = 'create sandbox'

async function run(command, timeoutSeconds = 60) {
  const result = await sandbox.exec(command, { timeoutSeconds })
  if (result.exitCode !== 0) throw new Error('Remote command failed at ' + stage + ' (exit ' + result.exitCode + ')')
  return result.stdout.trim()
}

try {
  // Smoke always deletes its temporary VM; provisioning pauses at the one-hour ceiling.
  sandbox = await daytona.v2.create({
    persistent: mode === 'provision',
    lifecyclePolicy: mode === 'smoke'
      ? { timeoutSeconds: 300, onTimeout: 'delete' }
      : { timeoutSeconds: 3600, onTimeout: 'pause' },
  })
  console.log('Sandbox:', sandbox.id)
  stage = 'remote command smoke'
  if (await run("printf AGENTIC_IDE_OK") !== 'AGENTIC_IDE_OK') {
    throw new Error('Unexpected remote command output')
  }
  console.log('Remote execution smoke passed')
  if (mode === 'provision') {
    // Use this checkout's committed source, not an unrelated upstream release.
    stage = 'verify Node 24 and build tools'
    await run('node -e \'if (+process.versions.node.split(".")[0] !== 24) process.exit(1)\' && command -v npm && command -v git && command -v python3 && command -v make && command -v g++')
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('Invalid Git commit')
    stage = 'clone pinned IDE source'
    const home = await run('printf %s "$HOME"')
    const root = home + '/agentic-ide-source'
    const profile = home + '/agentic-ide-bootstrap'
    await run('git clone --no-tags --single-branch --branch feat/agentic-ide-cloud https://github.com/Harqer/orca.git ' + quote(root) + ' && cd ' + quote(root) + ' && git checkout --detach ' + quote(commit), 180)
    stage = 'install pinned pnpm and compile native runtime'
    // Same pinned pnpm PATH as the verified Vercel build, including nested pnpm calls.
    await run('cd ' + quote(root) + ' && npm install --prefix .cache/agentic-pnpm --no-save --no-package-lock --no-audit --no-fund pnpm@12.18.0 && export PATH="$PWD/.cache/agentic-pnpm/node_modules/.bin:$PATH" && test "$(pnpm --version)" = 12.18.0 && pnpm install --frozen-lockfile --ignore-scripts && pnpm run build:cli && pnpm run build:orcad', 1800)
    stage = 'existing terminal RPC smoke'
    await run('cd ' + quote(root) + ' && node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON config/scripts/runtime-verification/daemon-lifecycle/runtime-serve-terminal-smoke.mjs --target orcad', 240)
    console.log('Native runtime terminal smoke passed')
    stage = 'install Codex SDK and CLI'
    // Install in the remote user profile; never send DAYTONA_API_KEY into the VM.
    await run('npm install --prefix "$HOME/.agentic-ide-tools" --no-audit --no-fund @openai/codex @openai/codex-sdk && cp ' + quote(root + '/config/scripts/cloud/daytona/codex-agent.mjs') + ' "$HOME/.agentic-ide-tools/codex-agent.mjs" && "$HOME/.agentic-ide-tools/node_modules/.bin/codex" --version', 180)
    stage = 'private runtime preview'
    const endpoint = await sandbox.ports.expose(port, { public: false })
    const access = await sandbox.createAccessToken({ operations: [], ports: [port], ttlSeconds: 3600 })
    const address = new URL(endpoint.url)
    if (address.protocol !== 'https:') throw new Error('Expected HTTPS preview')
    address.protocol = 'wss:'
    address.searchParams.set('daytona_token', access.accessToken)
    stage = 'start existing headless runtime'
    await run('umask 077 && mkdir -p ' + quote(profile))
    const launch = 'umask 077; cd ' + quote(root) +
      ' && export PATH="$PWD/.cache/agentic-pnpm/node_modules/.bin:$HOME/.agentic-ide-tools/node_modules/.bin:$PATH" && export ORCA_SERVE_RUNTIME=orcad && exec pnpm exec orca-dev serve --port ' + port +
      ' --bind 0.0.0.0 --project-root ' + quote(root) + ' --pairing-address ' + quote(address.href) +
      ' --recipe-json >' + quote(profile + '/recipe.json') + ' 2>' + quote(profile + '/serve.log')
    await sandbox.process.start(launch)
    stage = 'read and verify native pairing offer'
    let recipe
    for (let i = 0; i < 60; i++) {
      const result = await sandbox.exec('cat ' + quote(profile + '/recipe.json'), { timeoutSeconds: 5 })
      try { recipe = JSON.parse(result.stdout); if (recipe.pairingCode) break } catch { /* startup */ }
      await delay(1000)
    }
    if (!recipe?.pairingCode) throw new Error('No native pairing offer received')
    const code = recipe.pairingCode.startsWith('orca://')
      ? new URL(recipe.pairingCode).searchParams.get('code')
      : recipe.pairingCode
    if (!code) throw new Error('Missing native pairing code')
    const offer = JSON.parse(Buffer.from(code, 'base64url').toString('utf8'))
    // Do not hand-edit the offer or fall back to an unauthenticated port.
    if (offer.scope !== 'runtime' || new URL(offer.endpoint).href !== address.href) {
      throw new Error('Existing native pairing did not preserve private preview authentication')
    }
    stage = 'save private browser launch URL'
    const url = new URL(webOrigin)
    url.hash = new URLSearchParams({ pairing: recipe.pairingCode }).toString()
    const stateDir = resolve('.git', 'agentic-ide-daytona')
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    writeFileSync(resolve(stateDir, 'connection.json'), JSON.stringify({
      sandboxId: sandbox.id, expiresAt: access.expiresAt, url: url.href
    }, null, 2), { mode: 0o600, flag: 'wx' })
    keep = true
    console.log('Private pairing URL saved to .git/agentic-ide-daytona/connection.json')
    console.log('Open the URL privately; it contains expiring credentials. Do not commit or share it.')
    console.log('The native Codex login is still required; no model call has been made.')
  }
} catch {
  // SDK exception messages can contain credential-bearing URLs; do not print them.
  console.error('Daytona setup failed at: ' + stage)
  process.exitCode = 1
} finally {
  if (sandbox && !keep) {
    try { await sandbox.delete(); console.log('Temporary sandbox deleted') }
    catch { console.error('Sandbox cleanup failed; delete it in the Daytona dashboard: ' + sandbox.id); process.exitCode = 1 }
  }
}
