import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { rememberCloudPreview } from './cloud-preview-credential'
import { clearPairingInputFromAddressBar, parseWebPairingInput } from './web-pairing'
import { createStoredWebRuntimeEnvironment, readStoredWebRuntimeEnvironment, saveStoredWebRuntimeEnvironment } from './web-runtime-environment'
import { closeActiveRuntimeClients } from '../runtime/client/web-runtime-session'

export const IS_HOSTED_CLOUD = import.meta.env.VITE_AGENTIC_CLOUD === '1'

// Capture at module startup, before rendering or the generic pairing URL cleanup.
// Keep the short-lived assertion only in memory; never put it in storage or logs.
let initialLaunchProof: string | null = null
if (IS_HOSTED_CLOUD && typeof window !== 'undefined') {
  const proof = new URLSearchParams(window.location.hash.slice(1)).get('owner-launch')
  if (proof !== null) {
    clearPairingInputFromAddressBar()
    if (/^\d{1,12}\.[a-f0-9]{32}\.[a-f0-9]{64}$/.test(proof)) initialLaunchProof = proof
  }
}

export function CloudOwnerConnect({ onConnected }: { onConnected: () => void }): React.JSX.Element {
  const [state, setState] = useState<'checking' | 'login' | 'connecting' | 'failed'>('checking')
  const [key, setKey] = useState('')
  const [diagnostic, setDiagnostic] = useState<string | null>(null)
  const [message, setMessage] = useState('Checking owner session…')
  const active = useRef<AbortController | null>(null)
  const connect = async (signal: AbortSignal): Promise<void> => {
    setState('connecting')
    const deadline = Date.now() + 180_000
    for (let attempt = 0; attempt < 45 && Date.now() < deadline; attempt++) {
      setMessage('Connecting to your private cloud workspace…')
      const response = await fetch('/api/cloud', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'connect' }), signal: AbortSignal.any([signal, AbortSignal.timeout(65_000)]) })
      const result = await response.json().catch(() => ({ error: 'Cloud gateway did not return a valid response. Retry or sign in to Vercel again.' }))
      if (response.status === 401) { setMessage('Your website session expired. Sign in again.'); setState('login'); return }
      if (response.status === 202) {
        setMessage(result.stage ?? 'Waiting for cloud workspace…')
        await new Promise<void>(resolve => setTimeout(resolve, 4000))
        signal.throwIfAborted()
        continue
      }
      if (response.status === 402) throw new Error('Daytona refused to start the workspace because of its billing or budget policy. No replacement sandbox was created.')
      if ([429, 502, 503, 504].includes(response.status) && attempt < 2) {
        setMessage(result.error ?? 'Cloud service is temporarily unavailable; retrying…')
        await new Promise<void>(resolve => setTimeout(resolve, 4000))
        signal.throwIfAborted()
        continue
      }
      if (!response.ok) throw new Error(result.error ?? 'Cloud connection failed')
      const offer = typeof result.pairing === 'string' ? parseWebPairingInput(result.pairing) : null
      if (!offer || offer.scope !== 'runtime' || !offer.endpoint.startsWith('wss://')) throw new Error('Invalid cloud pairing')
      signal.throwIfAborted()
      rememberCloudPreview(offer.endpoint, result.expiresAt)
      closeActiveRuntimeClients()
      saveStoredWebRuntimeEnvironment(createStoredWebRuntimeEnvironment({
        name: 'Agentic IDE Cloud', offer, previousEnvironment: readStoredWebRuntimeEnvironment()
      }))
      onConnected()
      return
    }
    throw new Error('Cloud runtime is still starting. Retry connection.')
  }
  const start = async (loginKey?: string, launchProof?: string): Promise<void> => {
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    setDiagnostic(null)
    setMessage('Checking owner access…')
    setState('checking')
    try {
      if (loginKey !== undefined) {
        const response = await fetch('/api/cloud', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'login', key: loginKey }), signal: controller.signal })
        setKey('')
        if (!response.ok) {
          const result = await response.json()
          setMessage(result.error ?? 'Sign-in failed')
          setState(response.status === 401 ? 'login' : 'failed')
          return
        }
      } else {
        const response = await fetch('/api/cloud', { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
        const result = await response.json()
        if (!response.ok) throw new Error(result.error ?? 'Cloud configuration unavailable')
        if (!result.authenticated) {
          if (!launchProof) { setMessage('Sign in to your private workspace.'); setState('login'); return }
          const exchange = await fetch('/api/cloud', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'login-launch', proof: launchProof }), signal: controller.signal })
          if (!exchange.ok) {
            setMessage('Launch authorization expired or was refused. Run the local launcher again, or sign in manually.')
            setState('login')
            return
          }
        }
      }
      await connect(controller.signal)
    } catch (error) {
      if (!controller.signal.aborted) {
        setMessage(error instanceof Error ? error.message : 'Cloud connection failed')
        setState('failed')
      }
    }
  }
  const inspect = async (): Promise<void> => {
    setDiagnostic('Checking existing sandbox without waking it…')
    try {
      const response = await fetch('/api/cloud', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'inspect' }), signal: AbortSignal.timeout(20_000) })
      const result = await response.json()
      if (response.status === 401) { setState('login'); setMessage('Sign in again to inspect your workspace.'); setDiagnostic(null); return }
      if (!response.ok) throw new Error(result.error ?? 'Inspection failed')
      setDiagnostic('Daytona sandbox: ' + result.sandboxState + '. Persistent storage: enabled. Inspection does not start compute.')
    } catch (error) { setDiagnostic(error instanceof Error ? error.message : 'Inspection unavailable.') }
  }
  useEffect(() => {
    const proof = initialLaunchProof
    initialLaunchProof = null
    void start(undefined, proof ?? undefined)
    return () => active.current?.abort()
    // Startup is one bounded attempt; do not continuously wake idle compute.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <div className="flex min-h-dvh items-center justify-center bg-background p-6 text-foreground">
      <div className="w-full max-w-md space-y-4 rounded-lg border border-border bg-card p-6">
        <h1 className="text-xl font-semibold">Agentic IDE</h1>
        <p role="status" className="text-sm text-muted-foreground">{message}</p>
        {state === 'login' && <form className="space-y-3" onSubmit={event => { event.preventDefault(); void start(key) }}>
          <label htmlFor="agentic-owner-key" className="text-sm">Owner access key</label>
          <Input id="agentic-owner-key" type="password" autoComplete="current-password" value={key} onChange={event => setKey(event.target.value)} required />
          <Button className="w-full" type="submit" disabled={!/^[a-f0-9]{64}$/.test(key)}>Sign in and open workspace</Button>
        </form>}
        {state === 'failed' && <div className="space-y-2"><Button className="w-full" onClick={() => void start()}>Retry connection</Button><Button className="w-full" variant="outline" onClick={() => void inspect()}>Check sandbox status (does not wake)</Button></div>}
        {diagnostic && <p role="status" className="text-xs text-muted-foreground">{diagnostic}</p>}
        <p className="text-xs text-muted-foreground">Your workspace runs remotely. Idle compute can pause without deleting project files.</p>
      </div>
    </div>
  )
}
