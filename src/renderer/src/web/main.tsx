import '../assets/main.css'

import { Suspense, useEffect, useMemo, useState } from 'react'
import { lazyWithRetry as lazy } from '@/app-shell/startup/lazy-with-retry'
import ReactDOM from 'react-dom/client'
import { useTranslation } from 'react-i18next'
import WebConnect from './pairing/WebConnect'
import { CloudOwnerConnect, IS_HOSTED_CLOUD } from './pairing/CloudOwnerConnect'
import { RecoverableRenderErrorBoundary } from '../components/error-boundaries/RecoverableRenderErrorBoundary'
import {
  clearPairingInputFromAddressBar,
  decideWebPairingStartup,
  readPairingInputFromLocation
} from './pairing/web-pairing'
import {
  createStoredWebRuntimeEnvironment,
  readStoredWebRuntimeEnvironment,
  saveStoredWebRuntimeEnvironment
} from './pairing/web-runtime-environment'
import { installWebPreloadApi } from './web-preload-api'
import { callRuntimeResult } from './runtime/client/web-runtime-calls'
import { closeActiveRuntimeClients, removeActiveRuntimeEnvironment, subscribeWebRuntimeStatus } from './runtime/client/web-runtime-session'
import { verifyRemotePairingRuntimeStatus } from '../../../shared/remote-runtime/pairing/remote-pairing-verification'
import { Button } from '@/components/ui/button'
import { initWebDeviceKeySupport } from './runtime/security/web-device-key-support'
import { WebPairingSecurityNotice } from './pairing/WebPairingSecurityNotice'
import { I18nProvider } from '../i18n/I18nProvider'
import { useTranslate } from '@/i18n/use-translate'
import { installOsFileDropCancellationGuard } from '../lib/files/drop/os-file-drop-cancellation-guard'
import { installBodyOverlayAttributes } from '../lib/overlay-interaction/body-overlay-attributes'
import { installAppKeyboardRouter } from '../lib/keyboard/app-keyboard-router'

const disposeOsFileDropGuard = installOsFileDropCancellationGuard()
import.meta.hot?.dispose(disposeOsFileDropGuard)
const disposeBodyOverlayAttributes = installBodyOverlayAttributes()
import.meta.hot?.dispose(disposeBodyOverlayAttributes)
installAppKeyboardRouter()
const App = lazy(() => import('../App'))

function HostedCloudRoot(): React.JSX.Element {
  const [connected, setConnected] = useState(false)
  const [contactLost, setContactLost] = useState(false)
  // Hosted mode never trusts a pasted or previously saved local host to bypass owner authentication.
  useEffect(() => { clearPairingInputFromAddressBar() }, [])
  useEffect(() => {
    if (!connected) return
    return subscribeWebRuntimeStatus(snapshot => {
      setContactLost(snapshot.transport === 'disconnected' &&
        (snapshot.verification === 'blocked' || snapshot.verification === 'unavailable'))
    })
  }, [connected])
  const repair = (): void => {
    closeActiveRuntimeClients()
    setContactLost(false)
    setConnected(false)
  }
  return connected ? <>
    <VerifiedRuntimeApp onRepair={repair} />
    {contactLost && <div role="status" className="fixed bottom-5 right-5 z-50 max-w-sm space-y-2 rounded-lg border border-border bg-card p-4 text-sm text-foreground shadow-lg">
      <p>Cloud connection interrupted. Your project files remain on the cloud workspace.</p>
      <Button onClick={repair}>Reconnect cloud workspace</Button>
    </div>}
  </> : <CloudOwnerConnect onConnected={() => setConnected(true)} />
}

function WebRoot(): React.JSX.Element {
  const initialPairingInput = useMemo(() => readPairingInputFromLocation(window.location), [])
  // Why: current runtime links carry scope metadata. Runtime-scope offers keep
  // the instant save path; mobile/legacy-unknown offers must be shown/probed.
  const startupDecision = useMemo(() => {
    const decision = decideWebPairingStartup({
      initialPairingInput,
      storedEnvironment: readStoredWebRuntimeEnvironment()
    })
    if (
      decision.kind === 'auto-save-runtime-offer' ||
      decision.kind === 'confirm-replace-saved-server' ||
      (decision.kind === 'show-connect' && decision.initialPairingInput !== null)
    ) {
      clearPairingInputFromAddressBar()
    }
    return decision
  }, [initialPairingInput])
  const [hasEnvironment, setHasEnvironment] = useState(() => {
    if (startupDecision.kind === 'auto-save-runtime-offer') {
      saveStoredWebRuntimeEnvironment(
        createStoredWebRuntimeEnvironment({
          name: 'Orca Server',
          offer: startupDecision.offer,
          previousEnvironment: readStoredWebRuntimeEnvironment()
        })
      )
      return true
    }
    return startupDecision.kind === 'use-stored-environment'
  })

  const [repair, setRepair] = useState(false)

  if (!hasEnvironment) {
    return (
      <WebConnect
        initialPairingInput={
          !repair && (startupDecision.kind === 'show-connect' ||
          startupDecision.kind === 'confirm-replace-saved-server')
            ? startupDecision.initialPairingInput
            : null
        }
        confirmReplacingSavedServer={!repair && startupDecision.kind === 'confirm-replace-saved-server'}
        onConnected={() => setHasEnvironment(true)}
      />
    )
  }

  return <VerifiedRuntimeApp onRepair={() => {
    removeActiveRuntimeEnvironment()
    setRepair(true)
    setHasEnvironment(false)
  }} />
}

/** A saved pairing is not proof of a running or compatible cloud backend. */
function VerifiedRuntimeApp({ onRepair }: { onRepair: () => void }): React.JSX.Element {
  const [attempt, setAttempt] = useState(0)
  const [startup, setStartup] = useState<'connecting' | 'failed' | 'ready'>('connecting')
  const [failedStage, setFailedStage] = useState('runtime connection')
  useEffect(() => {
    let current = true
    const verify = async (): Promise<void> => {
      let stage = 'runtime connection'
      try {
        installWebPreloadApi()
        const status = verifyRemotePairingRuntimeStatus(
          await callRuntimeResult<unknown>('status.get', undefined, 30000)
        )
        if (!status.ok) throw new Error('Runtime status verification failed')
        if (!current) return
        stage = 'native project catalog and persistent UI state'
        const [catalog, state] = await Promise.all([
          callRuntimeResult<{ repos: unknown[] }>('repo.list', undefined, 30000),
          callRuntimeResult<{ ui: unknown }>('ui.get', undefined, 30000)
        ])
        if (!Array.isArray(catalog.repos)) throw new Error('Invalid project catalog')
        if (typeof state.ui !== 'object' || state.ui === null) throw new Error('Invalid UI state')
        if (current) setStartup('ready')
      } catch {
        // Exceptions from transport/proxy libraries may contain access tokens. Never render them.
        if (current) {
          setFailedStage(stage)
          setStartup('failed')
        }
      }
    }
    void verify()
    return () => { current = false }
  }, [attempt])

  if (startup !== 'ready') {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-background p-6 text-foreground">
        <div className="w-full max-w-lg space-y-4 rounded-lg border border-border bg-card p-6">
          <h1 className="text-lg font-semibold">Agentic IDE</h1>
          {startup === 'connecting' ? (
            <p role="status" className="text-sm text-muted-foreground">
              Connecting to the cloud runtime and loading its saved project state…
            </p>
          ) : (
            <>
              <p role="alert" className="text-sm text-destructive">
                Could not load {failedStage}. The IDE has not opened an empty replacement workspace.
              </p>
              <p className="text-sm text-muted-foreground">
                Verify that the existing cloud sandbox is running and its private connection is still valid.
                Retry or reconnect with a current pairing link.
              </p>
              <div className="flex gap-2">
                <Button onClick={() => {
                  setStartup('connecting')
                  setAttempt((value) => value + 1)
                }}>Retry connection</Button>
                <Button variant="outline" onClick={onRepair}>Reconnect server</Button>
              </div>
            </>
          )}
        </div>
      </div>
    )
  }
  return (
    <>
      <Suspense fallback={<div className="flex min-h-dvh items-center justify-center bg-background text-sm text-muted-foreground">Loading Agentic IDE…</div>}>
        <App />
      </Suspense>
      <WebPairingSecurityNotice />
    </>
  )
}

function WebRootBoundary(): React.JSX.Element {
  const t = useTranslate()
  useTranslation()
  return (
    <RecoverableRenderErrorBoundary
      boundaryId="web.root"
      surface="web-root"
      title={t('app.recoverableError.webTitle', 'Orca web hit a renderer error.')}
      description={t(
        'app.recoverableError.webDescription',
        'Retry the web client or reconnect to the paired runtime.'
      )}
    >
      {IS_HOSTED_CLOUD ? <HostedCloudRoot /> : <WebRoot />}
    </RecoverableRenderErrorBoundary>
  )
}

// Why await: where a new pairing may be stored depends on what this browser can keep secret.
void initWebDeviceKeySupport()
  .catch((error: unknown) => console.warn('[web] Device key probe failed', error))
  .finally(() => {
    ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
      <I18nProvider>
        <WebRootBoundary />
      </I18nProvider>
    )
  })

// Prime WebGL here because web hosts terminals too; dynamic import keeps the App/pane-manager graph out of startup.
void import('../lib/pane-manager/terminal-rendering/pane-webgl-renderer')
  .then(() => import('../lib/pane-manager/terminal-rendering/terminal-webgl-addon-loader'))
  .then(({ primeTerminalWebglAddon }) => primeTerminalWebglAddon())
