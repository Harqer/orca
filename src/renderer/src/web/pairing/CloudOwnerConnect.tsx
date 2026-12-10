import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { parseWebPairingInput } from './web-pairing'
import { createStoredWebRuntimeEnvironment, readStoredWebRuntimeEnvironment, saveStoredWebRuntimeEnvironment } from './web-runtime-environment'
import { closeActiveRuntimeClients } from '../runtime/client/web-runtime-session'

export const IS_HOSTED_CLOUD = import.meta.env.VITE_AGENTIC_CLOUD === '1'

export function CloudOwnerConnect({ onConnected }: { onConnected: () => void }): React.JSX.Element {
  const [state, setState] = useState<'checking' | 'login' | 'connecting' | 'failed'>('checking')
  const [key, setKey] = useState('')
  const [message, setMessage] = useState('Checking owner session…')
  const active = useRef<AbortController | null>(null)
  const connect = async (signal: AbortSignal): Promise<void> => {
    setState('connecting')
    for (let attempt = 0; attempt < 12; attempt++) {
      setMessage('Connecting to your private cloud workspace…')
      const response = await fetch('/api/cloud', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'connect' }), signal })
      const result = await response.json()
      if (response.status === 401) { setState('login'); return }
      if (response.status === 202) {
        setMessage(result.stage ?? 'Waiting for cloud workspace…')
        await new Promise<void>(resolve => setTimeout(resolve, 3000))
        signal.throwIfAborted()
        continue
      }
      if (!response.ok) throw new Error(result.error ?? 'Cloud connection failed')
      const offer = parseWebPairingInput(result.pairing)
      if (!offer || offer.scope !== 'runtime' || !offer.endpoint.startsWith('wss://')) throw new Error('Invalid cloud pairing')
      signal.throwIfAborted()
      closeActiveRuntimeClients()
      saveStoredWebRuntimeEnvironment(createStoredWebRuntimeEnvironment({
        name: 'Agentic IDE Cloud', offer, previousEnvironment: readStoredWebRuntimeEnvironment()
      }))
      onConnected()
      return
    }
    throw new Error('Cloud runtime is still starting. Retry connection.')
  }
  const start = async (loginKey?: string): Promise<void> => {
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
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
        if (!result.authenticated) { setMessage('Sign in to your private workspace.'); setState('login'); return }
      }
      await connect(controller.signal)
    } catch (error) {
      if (!controller.signal.aborted) {
        setMessage(error instanceof Error ? error.message : 'Cloud connection failed')
        setState('failed')
      }
    }
  }
  useEffect(() => {
    void start()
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
        {state === 'failed' && <Button className="w-full" onClick={() => void start()}>Retry connection</Button>}
        <p className="text-xs text-muted-foreground">Your workspace runs remotely. Idle compute can pause without deleting project files.</p>
      </div>
    </div>
  )
}
