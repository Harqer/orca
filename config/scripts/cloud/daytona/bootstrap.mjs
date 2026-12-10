// Administrative bootstrap; never import this module into the browser bundle.
// Daytona v2: https://www.daytona.com/docs/quickstart
// Run from the checkout with Node 24 and DAYTONA_API_KEY in the local .env.
import { Daytona } from '@daytona/sdk'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import process from 'node:process'

const port = 6768
const mode = process.argv[2] ?? 'inspect'
if (!['inspect', 'create', 'smoke', 'provision', 'connect', 'health'].includes(mode)) throw new Error('Use inspect, create, smoke, provision, connect or health')
const stateDir = resolve(execFileSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim(), 'agentic-ide-daytona')
const idFile = resolve(stateDir, 'sandbox-id')
const name = 'agentic-ide'
const sandboxId = process.env.DAYTONA_SANDBOX_ID?.trim() ||
  (existsSync(idFile) ? readFileSync(idFile, 'utf8').trim() : undefined)
if (!sandboxId && !['inspect', 'create'].includes(mode)) throw new Error('No selected sandbox. Run the explicit create command first.')
if (!process.env.DAYTONA_API_KEY?.trim()) {
  throw new Error('DAYTONA_API_KEY is missing. Load your local .env with node --env-file=.env')
}
const daytona = new Daytona()
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'"
const webOrigin = 'https://agentic-ide-git-feat-agentic-414353-mddlecloudy-7106s-projects.vercel.app'
let sandbox
let stage = 'inspect existing sandbox'

async function run(command, timeoutSeconds = 60, options = {}) {
  console.log('Stage:', stage)
  // SDK-native server execution deadline kills the remote process tree; the
  // caller wait deadline alone does not stop the command.
  const result = await sandbox.exec(command, {
    ...options,
    executionTimeoutSeconds: timeoutSeconds,
    timeoutSeconds: timeoutSeconds + 30
  })
  if (result.exitCode !== 0) {
    console.error('Remote exit:', result.exitCode, 'reason:', result.reason)
    if (!['read and verify native pairing offer', 'start existing headless runtime', 'renew native pairing'].includes(stage)) {
      console.error((result.output ?? '').slice(-5000))
    }
    throw new Error('Remote command failed')
  }
  return result.stdout.trim()
}

async function ensureBuildTools() {
  const packages = {
    node: 'nodejs', npm: 'npm', git: 'git', python3: 'python3',
    make: 'make', 'g++': 'g++', cc: 'gcc', objdump: 'binutils',
    curl: 'curl', tar: 'tar', xz: 'xz-utils', unzip: 'unzip',
    'pkg-config': 'pkg-config'
  }
  const tools = Object.keys(packages)
  const probe = 'for tool in ' + tools.map(quote).join(' ') +
    '; do command -v "$tool" >/dev/null 2>&1 || printf "%s\\n" "$tool"; done'
  stage = 'detect missing sandbox build tools'
  const missing = (await run(probe)).split(/\s+/).filter(Boolean)
  if (!missing.length) {
    console.log('All required build commands are available')
    return
  }
  console.log('Missing tools:', missing.join(', '))
  const install = [...new Set(missing.map(tool => packages[tool]))]
  if (install.some(pkg => !pkg)) throw new Error('Unexpected tool probe output')
  stage = 'install missing sandbox packages'
  await run('set -e; if ! command -v apt-get >/dev/null; then echo "Sandbox is not Debian/Ubuntu; inspect OS before installing packages" >&2; exit 1; fi; export DEBIAN_FRONTEND=noninteractive; apt-get update && apt-get install -y --no-install-recommends ' +
    [...new Set(['ca-certificates', ...install])].map(quote).join(' '), 600, { user: 'root' })
  stage = 'verify installed build tools'
  const remaining = await run(probe)
  if (remaining) {
    console.error('Still missing:', remaining)
    throw new Error('Build prerequisites are incomplete')
  }
}

async function existingRuntimePaths() {
  stage = 'locate existing runtime and profile'
  const home = await run('printf %s "$HOME"')
  const root = home + '/agentic-ide-source'
  const profile = home + '/agentic-ide-bootstrap'
  const toolPath = 'export PATH="$HOME/.agentic-ide-tools/node_modules/.bin:$PATH"; '
  return { root, profile, toolPath, cli: quote(profile + '/state/cli/bin/orca') + ' --environment local' }
}

async function nativeHealth(cli) {
  stage = 'verify native runtime status'
  const status = JSON.parse(await run(cli + ' status --json', 30))
  if (!status.ok || !status.result?.runtimeId) throw new Error('Invalid native status')
  stage = 'read native project catalog'
  const catalog = JSON.parse(await run(cli + ' repo list --json', 30))
  if (!catalog.ok || !Array.isArray(catalog.result?.repos)) throw new Error('Invalid native project catalog')
  console.log('Native runtime verified; graph:', status.result.graphStatus)
  console.log('Registered projects:', catalog.result.repos.length)
  if (!catalog.result.repos.length) console.log('The catalog is genuinely empty. Import or clone a project in the browser.')
}

async function connectExistingRuntime() {
  const { root, profile, toolPath, cli } = await existingRuntimePaths()
  stage = 'verify existing compiled runtime'
  await run('test -s ' + quote(root + '/out/orcad/orcad-server.js') + ' && test -s ' + quote(root + '/out/orcad/.runtime-node'))
  stage = 'private runtime preview'
  const endpoint = await sandbox.ports.expose(port, { public: false })
  const access = await sandbox.createAccessToken({ operations: [], ports: [port], ttlSeconds: 3600 })
  const address = new URL(endpoint.url)
  if (address.protocol !== 'https:') throw new Error('Expected HTTPS preview')
  address.protocol = 'wss:'
  address.searchParams.set('daytona_token', access.accessToken)
  const processes = await sandbox.process.list({ tag: 'agentic-ide-runtime', state: 'running' })
  if (processes.items.length > 1) throw new Error('Multiple runtime processes detected')
  if (!processes.items.length) {
    stage = 'start existing headless runtime'
    await run('umask 077 && mkdir -p ' + quote(profile))
    const launch = 'umask 077; ' + toolPath + 'cd ' + quote(root) +
      ' && export ORCA_USER_DATA=' + quote(profile + '/state') +
      ' && exec "$(pwd)/out/runtimes/node-$(cat out/orcad/.runtime-node)/bin/node" out/orcad/orcad-server.js --port ' + port +
      ' --bind 0.0.0.0 --project-root ' + quote(root) + ' --pairing-address ' + quote(address.href) +
      ' --recipe-json >' + quote(profile + '/recipe.json') + ' 2>' + quote(profile + '/serve.log')
    // Clear only the previous readiness receipt, not the persistent runtime profile.
    await run('rm -f ' + quote(profile + '/recipe.json'))
    await sandbox.process.start(launch, { tag: 'agentic-ide-runtime' })
    let ready = false
    for (let i = 0; i < 60; i++) {
      const result = await sandbox.exec('test -s ' + quote(profile + '/recipe.json') + ' && test -x ' + quote(profile + '/state/cli/bin/orca'), { timeoutSeconds: 5 })
      if (result.exitCode === 0) { ready = true; break }
      await delay(1000)
    }
    if (!ready) throw new Error('Existing runtime did not become ready')
  } else {
    console.log('Reusing existing running runtime; no restart or rebuild')
  }
  await nativeHealth(cli)
  stage = 'renew native pairing'
  // The native CLI creates a fresh access link on the running server, preserving its identity and sessions.
  const pair = JSON.parse(await run(cli + ' pair --address ' + quote(address.href) + ' --rotate --json', 30))
  if (!pair.ok || !pair.result?.available || pair.result.scope !== 'runtime') throw new Error('Native pairing failed')
  const pairingCode = pair.result.pairingUrl
  const code = pairingCode.startsWith('orca://') ? new URL(pairingCode).searchParams.get('code') : pairingCode
  if (!code) throw new Error('Missing native pairing code')
  const offer = JSON.parse(Buffer.from(code, 'base64url').toString('utf8'))
  if (offer.scope !== 'runtime' || new URL(offer.endpoint).href !== address.href) throw new Error('Native pairing did not preserve private preview authentication')
  stage = 'verify external WebSocket upgrade'
  // This is a network reachability probe, not a successful native RPC authentication.
  await new Promise((resolve, reject) => {
    const socket = new WebSocket(address.href)
    const timer = setTimeout(() => { socket.close(); reject(new Error('Preview timeout')) }, 15000)
    socket.addEventListener('open', () => { clearTimeout(timer); socket.close(); resolve() }, { once: true })
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Preview unreachable')) }, { once: true })
  })
  console.log('Private external WebSocket upgrade passed')
  stage = 'save private browser launch URL'
  const url = new URL(webOrigin)
  url.hash = new URLSearchParams({ pairing: pairingCode }).toString()
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const tmp = resolve(stateDir, 'connection.json.tmp-' + process.pid)
  writeFileSync(tmp, JSON.stringify({ sandboxId: sandbox.id, expiresAt: access.expiresAt, url: url.href }, null, 2), { mode: 0o600, flag: 'wx' })
  renameSync(tmp, resolve(stateDir, 'connection.json'))
  console.log('Private launch URL saved. Open it without printing the credential.')
}

try {
  // Creation is explicit, named, idempotent and never an implicit fallback from get().
  if (mode === 'create') {
    stage = 'select or create the single workspace'
    if (sandboxId) {
      sandbox = await daytona.v2.get(sandboxId)
    } else {
      const existing = []
      for await (const item of daytona.v2.iter()) existing.push(item)
      const matching = existing.filter((item) => item.name === name)
      if (matching.length > 1 || (!matching.length && existing.length)) {
        throw new Error('Existing sandboxes need explicit selection; creation refused')
      }
      sandbox = matching[0] ?? await daytona.v2.create({
        name,
        idempotencyKey: 'agentic-ide-initial-v1',
        persistent: true,
        cpuArch: 'amd64',
        resources: { cpu: 2, cpuMax: 2, memory: 8, memoryMax: 8, disk: 30, diskMax: 30 },
        lifecyclePolicy: { timeoutSeconds: 3600, onTimeout: 'pause', idleExpirySeconds: 900, onIdleTimeout: 'pause', wakeOnRequest: false },
        waitSeconds: 0,
      })
    }
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    writeFileSync(idFile, sandbox.id + '\n', { mode: 0o600 })
    console.log('Selected sandbox:', sandbox.id)
    await sandbox.wait({ until: 'started', timeoutSeconds: 120 })
    console.log('Sandbox state:', sandbox.state)
    console.log('Saved sandbox ID. Run provision to install the IDE.')
    process.exitCode = 0
  } else if (!sandboxId) {
    let count = 0
    for await (const existing of daytona.v2.iter()) {
      count++
      console.log(JSON.stringify({ id: existing.id, name: existing.name, state: existing.state }))
    }
    console.log('Total sandboxes:', count)
  } else {
    sandbox = await daytona.v2.get(sandboxId)
    console.log(JSON.stringify({ id: sandbox.id, name: sandbox.name, state: sandbox.state }))
  }
  if (!['inspect', 'create'].includes(mode)) {
  // Only an explicit connect request authorizes waking the existing sandbox.
  // Resume preserves saved memory; start would discard it on a paused Linux sandbox.
  if (mode === 'connect') {
    stage = 'wake selected sandbox'
    if (sandbox.state === 'pausing') {
      await sandbox.wait({ until: 'paused', timeoutSeconds: 120 })
      sandbox = await daytona.v2.get(sandbox.id)
    } else if (sandbox.state === 'stopping') {
      await sandbox.wait({ until: 'stopped', timeoutSeconds: 120 })
      sandbox = await daytona.v2.get(sandbox.id)
    }
    if (sandbox.state === 'paused') {
      console.log('Resuming existing sandbox (saved processes and disk preserved)')
      await sandbox.resume({ timeoutSeconds: 120 })
      sandbox = await daytona.v2.get(sandbox.id)
    } else if (sandbox.state === 'stopped') {
      console.log('Starting existing sandbox from its persistent disk')
      await sandbox.start({ timeoutSeconds: 120 })
      sandbox = await daytona.v2.get(sandbox.id)
    } else if (['queued', 'creating', 'starting'].includes(sandbox.state)) {
      await sandbox.wait({ until: 'started', timeoutSeconds: 120 })
      sandbox = await daytona.v2.get(sandbox.id)
    }
    console.log('Sandbox state:', sandbox.state)
  }
  if (sandbox.state !== 'started') {
    stage = 'sandbox readiness'
    console.error('Sandbox state:', sandbox.state, '— no runtime requests can be made.')
    if (mode === 'health' || mode === 'smoke' || mode === 'provision') {
      console.error('Run the explicit connect command to wake the existing sandbox. This check does not start compute.')
    }
    throw new Error('Selected sandbox is not started')
  }
  stage = 'remote command smoke'
  if (await run("printf AGENTIC_IDE_OK") !== 'AGENTIC_IDE_OK') {
    throw new Error('Unexpected remote command output')
  }
  console.log('Remote execution smoke passed')
  if (mode === 'provision') {
    // Use this checkout's committed source, not an unrelated upstream release.
    await ensureBuildTools()
    stage = 'install Node 24 and pinned pnpm in sandbox'
    await run('npm install --prefix "$HOME/.agentic-ide-tools" --no-audit --no-fund node@24 pnpm@12.18.0 && "$HOME/.agentic-ide-tools/node_modules/.bin/node" --version', 180)
    const toolPath = 'export PATH="$HOME/.agentic-ide-tools/node_modules/.bin:$PATH"; '
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('Invalid Git commit')
    stage = 'clone pinned IDE source'
    const home = await run('printf %s "$HOME"')
    const root = home + '/agentic-ide-source'
    const profile = home + '/agentic-ide-bootstrap'
    // A retry must never rebuild a running IDE or discard tracked edits.
    const running = await sandbox.process.list({ tag: 'agentic-ide-runtime', state: 'running' })
    if (running.items.length) throw new Error('IDE runtime is already running; stop it explicitly before updating')
    await run('set -e; if [ ! -d ' + quote(root + '/.git') + ' ]; then git clone --depth 1 --no-tags --single-branch --branch feat/agentic-ide-cloud https://github.com/Harqer/orca.git ' + quote(root) + '; fi; cd ' + quote(root) +
      ' && test "$(git remote get-url origin)" = https://github.com/Harqer/orca.git' +
      ' && if [ "$(git rev-parse HEAD)" != ' + quote(commit) + ' ]; then' +
      ' test -z "$(git status --porcelain --untracked-files=no)" || { echo "Remote tracked edits exist; refusing to switch commits" >&2; exit 1; };' +
      ' git fetch --depth 1 --no-tags origin ' + quote(commit) +
      ' && git checkout --detach ' + quote(commit) + '; fi' +
      ' && test "$(git rev-parse HEAD)" = ' + quote(commit), 240)
    stage = 'install root dependencies and build workspace packages'
    await run(toolPath + 'cd ' + quote(root) + ' && test "$(pnpm --version)" = 12.18.0 && pnpm install --frozen-lockfile --ignore-scripts && pnpm run build:packages', 900)
    // Mobile is an independent pnpm workspace. Follow the upstream CI action:
    // keep its lifecycle scripts for the generated webview engines/catalogs.
    stage = 'install independent mobile workspace dependencies'
    await run(toolPath + 'cd ' + quote(root + '/mobile') + ' && pnpm install --frozen-lockfile && git diff --exit-code -- package.json pnpm-lock.yaml pnpm-workspace.yaml', 900)
    stage = 'build and verify required mobile-web bundle'
    await run(toolPath + 'cd ' + quote(root) + ' && pnpm run build:mobile-web && test -s out/mobile-web/manifest.json', 900)
    stage = 'compile native headless runtime'
    // build:orcad reuses the verified node-pty prebuild slot from the earlier attempt.
    await run(toolPath + 'cd ' + quote(root) + ' && pnpm run build:orcad', 1800)
    stage = 'existing terminal RPC smoke'
    await run(toolPath + 'cd ' + quote(root) + ' && node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON config/scripts/runtime-verification/daemon-lifecycle/runtime-serve-terminal-smoke.mjs --target orcad', 240)
    console.log('Native runtime terminal smoke passed')
    stage = 'install Codex SDK and CLI'
    // Install in the remote user profile; never send DAYTONA_API_KEY into the VM.
    await run(toolPath + 'npm install --prefix "$HOME/.agentic-ide-tools" --no-audit --no-fund @openai/codex @openai/codex-sdk && cp ' + quote(root + '/config/scripts/cloud/daytona/codex-agent.mjs') + ' "$HOME/.agentic-ide-tools/codex-agent.mjs" && "$HOME/.agentic-ide-tools/node_modules/.bin/codex" --version', 180)
    await connectExistingRuntime()
  } else if (mode === 'connect') {
    await connectExistingRuntime()
  } else if (mode === 'health') {
    const { cli } = await existingRuntimePaths()
    await nativeHealth(cli)
  }
  }
} catch (error) {
  // SDK exception messages can contain credential-bearing URLs; do not print them.
  console.error('Daytona setup failed at: ' + stage, '(' + (error?.name ?? 'Error') + ')')
  console.error('Inspect the same sandbox in the dashboard; no automatic creation or deletion was attempted on failure.')
  process.exitCode = 1
} finally {
  await daytona.close()
}
