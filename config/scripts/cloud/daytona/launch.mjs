// Local convenience launcher. No Daytona requests, provisioning or local IDE server.
import { readFileSync, statSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { spawn } from 'node:child_process'
import { CLOUD_ORIGIN, issueLaunchProof } from './owner-launch-proof.mjs'

try {
  const envPath = new URL('../../../../.env', import.meta.url)
  const stat = statSync(envPath)
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
    throw new Error('Keep .env private: chmod 600 ~/agentic-ide/.env')
  }
  const values = parseEnv(readFileSync(envPath, 'utf8'))
  const proof = issueLaunchProof(values.AGENTIC_OWNER_KEY)
  const url = new URL(CLOUD_ORIGIN)
  // The fragment is not sent in the navigation request; the app removes it and
  // exchanges the proof over HTTPS. It is a bearer assertion until its 90s expiry.
  url.hash = new URLSearchParams({ 'owner-launch': proof }).toString()
  const childEnv = { ...process.env }
  for (const name of Object.keys(values)) delete childEnv[name]
  delete childEnv.AGENTIC_OWNER_KEY
  delete childEnv.DAYTONA_API_KEY
  delete childEnv.VERCEL_OIDC_TOKEN
  const child = spawn('xdg-open', [url.href], { env: childEnv, stdio: 'ignore' })
  child.once('error', () => { console.error('Could not open the default browser. Check that xdg-open is installed.'); process.exitCode = 1 })
  child.once('exit', code => {
    if (code !== 0) { console.error('Browser launch failed.'); process.exitCode = 1 }
    else console.log('Opened Agentic IDE. No owner key was printed.')
  })
} catch (error) {
  // Never echo file contents or credential-bearing URLs.
  console.error(error?.code === 'ENOENT' ? 'Missing ~/agentic-ide/.env. Use your existing owner key file.' :
    error?.message === 'Keep .env private: chmod 600 ~/agentic-ide/.env' ? error.message :
    'Could not read a valid AGENTIC_OWNER_KEY from the private .env file.')
  process.exitCode = 1
}
