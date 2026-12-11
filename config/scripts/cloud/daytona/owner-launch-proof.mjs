import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export const CLOUD_ORIGIN = 'https://agentic-ide-git-feat-agentic-414353-mddlecloudy-7106s-projects.vercel.app'
const TTL_SECONDS = 90
const validKey = key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)

// Domain separation: this assertion cannot be used as the owner key or the session cookie.
function mac(key, body) {
  return createHmac('sha256', key).update('agentic-owner-launch-v1:' + CLOUD_ORIGIN + ':' + body).digest('hex')
}

export function issueLaunchProof(key, now = Date.now()) {
  if (!validKey(key)) throw new Error('AGENTIC_OWNER_KEY must be 64 lowercase hex characters')
  const expires = Math.floor(now / 1000) + TTL_SECONDS
  const body = expires + '.' + randomBytes(16).toString('hex')
  return body + '.' + mac(key, body)
}

export function verifyLaunchProof(key, proof, origin, now = Date.now()) {
  if (!validKey(key) || origin !== CLOUD_ORIGIN || typeof proof !== 'string' ||
      !/^\d{1,12}\.[a-f0-9]{32}\.[a-f0-9]{64}$/.test(proof)) return false
  const [expires, nonce, signature] = proof.split('.')
  const seconds = Math.floor(now / 1000)
  if (Number(expires) <= seconds || Number(expires) > seconds + TTL_SECONDS) return false
  const expected = mac(key, expires + '.' + nonce)
  return timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))
}
