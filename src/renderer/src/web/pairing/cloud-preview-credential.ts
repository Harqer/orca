// Daytona's port credential is independent of Orca's pinned host identity and device key.
type Preview = { endpoint: string; expiresAt: number }
let current: Preview | null = null
let inFlight: Promise<string> | null = null
let lastAttemptAt = 0

function previewIdentity(endpoint: string): string | null {
  try {
    const url = new URL(endpoint)
    if (url.protocol !== 'wss:' || !url.searchParams.has('daytona_token')) return null
    url.searchParams.delete('daytona_token')
    return url.href
  } catch { return null }
}

export function rememberCloudPreview(endpoint: string, expiresAt: string): void {
  const expiry = Date.parse(expiresAt)
  if (!previewIdentity(endpoint) || !Number.isFinite(expiry) || expiry <= Date.now()) {
    throw new Error('Cloud preview credential is invalid or expired.')
  }
  current = { endpoint, expiresAt: expiry }
  lastAttemptAt = 0
}

/** Undefined means this socket is not managed by the hosted Daytona control plane. */
export function cloudPreviewForSocket(endpoint: string, retryCount: number): string | Promise<string> | undefined {
  if (import.meta.env.VITE_AGENTIC_CLOUD !== '1' || !current) return undefined
  const identity = previewIdentity(endpoint)
  if (!identity || identity !== previewIdentity(current.endpoint)) return undefined
  const now = Date.now()
  if (current.expiresAt > now + 60_000 && retryCount < 2) return current.endpoint
  if (inFlight) return inFlight
  // Never wake idle compute or keep minting tokens in a background tab.
  if (document.visibilityState === 'hidden' || now - lastAttemptAt < 20_000) {
    if (current.expiresAt > now) return current.endpoint
    return Promise.reject(new Error('Cloud preview renewal is not currently available.'))
  }
  lastAttemptAt = now
  const expected = current
  inFlight = (async () => {
    const response = await fetch('/api/cloud', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'refresh-preview' }),
      signal: AbortSignal.timeout(25_000)
    })
    if (!response.ok) throw new Error('Cloud preview renewal failed.')
    const result = await response.json()
    if (typeof result.endpoint !== 'string' || previewIdentity(result.endpoint) !== identity) {
      throw new Error('Cloud preview identity changed.')
    }
    if (current !== expected) throw new Error('Cloud connection changed during renewal.')
    const expiry = Date.parse(result.expiresAt)
    if (!Number.isFinite(expiry) || expiry <= Date.now()) throw new Error('Cloud preview renewal expired.')
    current = { endpoint: result.endpoint, expiresAt: expiry }
    return current.endpoint
  })().finally(() => { inFlight = null })
  return inFlight
}
