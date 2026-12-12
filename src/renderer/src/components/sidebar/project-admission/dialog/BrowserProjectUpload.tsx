import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Upload, FolderOpen } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { useAppStore } from '@/store/index'
import { activateAndRevealWorktree } from '@/lib/workspace/activation/worktree-activation'
import { selectWorktreesByRepo } from '@/store/workspaces/catalog/workspace-record-fields'
import { markOnboardingProjectAdded } from '@/components/onboarding/onboarding-project-checklist'
import { upsertAddedRepoWithProjectHostSetup } from '../completion/add-repo-store-upsert'
import { worktreeRefreshOptions } from '../host-selection/add-repo-runtime-owner'
import { planBrowserProjectUpload, uploadBrowserProject } from './browser-project-upload'
import { IS_HOSTED_CLOUD } from '@/web/pairing/CloudOwnerConnect'
import type { Repo } from '../../../../../../shared/repository/repo-types'

export function BrowserProjectUpload({ environmentId, onComplete, onBrowseHost, onClone, onCreate }: {
  environmentId: string
  onComplete: () => void
  onBrowseHost: () => void
  onClone: () => void
  onCreate: () => void
}): React.JSX.Element {
  const input = useRef<HTMLInputElement>(null)
  const active = useRef<AbortController | null>(null)
  const pickerPending = useRef(false)
  const [picking, setPicking] = useState(false)
  const [stage, setStage] = useState('Preparing cloud import…')
  const bindInput = useCallback((element: HTMLInputElement | null) => {
    input.current = element
    if (element) element.webkitdirectory = true
  }, [])
  const [plan, setPlan] = useState<ReturnType<typeof planBrowserProjectUpload<File>> | null>(null)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState({ done: 0, bytes: 0 })
  const [error, setError] = useState<string | null>(null)
  const partialPath = useRef<string | null>(null)
  const mounted = useRef(false)
  const rollbackConfirmed = useRef<boolean | null>(null)
  const [savedRepo, setSavedRepo] = useState<Repo | null>(null)
  useEffect(() => {
    // Browser directory selection supplies relative paths, never desktop absolute paths.
    mounted.current = true
    const element = input.current
    const cancel = (): void => {
      pickerPending.current = false
      setPicking(false)
    }
    element?.addEventListener('cancel', cancel)
    return () => {
      element?.removeEventListener('cancel', cancel)
      pickerPending.current = false
      mounted.current = false
      active.current?.abort()
    }
  }, [environmentId])
  const start = async (selection: { plan: NonNullable<typeof plan> } | { repo: Repo }): Promise<void> => {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    partialPath.current = null
    rollbackConfirmed.current = null
    setBusy(true)
    setStage('Preparing cloud import…')
    setError(null)
    setProgress({ done: 0, bytes: 0 })
    try {
      const repo = 'repo' in selection ? selection.repo : await uploadBrowserProject(environmentId, selection.plan, {
        signal: controller.signal,
        onStage: (message) => { if (!controller.signal.aborted) setStage(message) },
        onCreated: (created) => { partialPath.current = created.path },
        onRollback: (confirmed) => { rollbackConfirmed.current = confirmed },
        onProgress: (done, bytes) => {
          if (!controller.signal.aborted) setProgress({ done, bytes })
        }
      })
      controller.signal.throwIfAborted()
      partialPath.current = null
      setSavedRepo(repo)
      setStage('Opening imported project…')
      const added = upsertAddedRepoWithProjectHostSetup(repo, { runtimeEnvironmentId: environmentId }).repo
      const options = worktreeRefreshOptions(environmentId)
      await useAppStore.getState().fetchWorktrees(added.id, options)
      controller.signal.throwIfAborted()
      const workspace = selectWorktreesByRepo(useAppStore.getState())[added.id]?.find(
        (item) => item.hostId === options.executionHostId && item.path === added.path
      )
      if (!workspace) {
        throw new Error('Files uploaded, but the cloud workspace could not be opened. Reconnect and open the saved project.')
      }
      activateAndRevealWorktree(workspace.id, {
        sidebarRevealBehavior: 'auto', executionHostId: options.executionHostId
      })
      await markOnboardingProjectAdded('addedFolder')
      controller.signal.throwIfAborted()
      toast.success('Project uploaded', { description: added.displayName })
      onComplete()
    } catch (cause) {
      const message = controller.signal.aborted ? 'Upload cancelled.' :
        cause instanceof Error ? cause.message : 'Project upload failed.'
      const detail = partialPath.current
        ? ' Partial files may remain at ' + partialPath.current + '.' +
          (rollbackConfirmed.current === true ? ' The incomplete project was unregistered.' : ' Catalog rollback was not confirmed; reconnect before retrying.')
        : ''
      if (mounted.current && active.current === controller) {
        setError(message + detail)
      }
      if (!controller.signal.aborted || mounted.current) toast.error(message + detail)
    } finally {
      if (active.current === controller) {
        active.current = null
        if (mounted.current) setBusy(false)
      }
    }
  }
  const chooseFolder = (): void => {
    const element = input.current
    if (!element || active.current || savedRepo || pickerPending.current) return
    // Clear before opening, not while the browser is dispatching its selection events.
    element.value = ''
    setPlan(null)
    setError(null)
    pickerPending.current = true
    setPicking(true)
    try {
      element.click()
    } catch (cause) {
      pickerPending.current = false
      setPicking(false)
      setError(cause instanceof Error ? cause.message : 'Could not open the folder picker.')
    }
  }
  const acceptSelection = (event: FormEvent<HTMLInputElement>): void => {
    if (!pickerPending.current || active.current) return
    const files = Array.from(event.currentTarget.files ?? [])
    pickerPending.current = false
    setPicking(false)
    if (!files.length) {
      setError('No files were received from the selected folder. Choose a non-empty folder and retry.')
      return
    }
    try {
      const selectedPlan = planBrowserProjectUpload(files)
      setPlan(selectedPlan)
      void start({ plan: selectedPlan })
    } catch (cause) {
      setPlan(null)
      setError(cause instanceof Error ? cause.message : 'Invalid project folder.')
    }
  }
  return (
    <div className="space-y-3">
      <input
        ref={bindInput}
        type="file"
        multiple
        className="hidden"
        aria-label="Choose project folder"
        onInput={acceptSelection}
        onChange={acceptSelection}
      />
      <Button type="button" variant="outline" disabled={busy || picking || Boolean(savedRepo)} onClick={chooseFolder}
        className="h-24 w-full flex-col gap-2 border-dashed">
        <Upload className="size-6" />
        {picking ? 'Waiting for folder selection…' : plan ? 'Choose a different folder' : 'Choose project folder'}
      </Button>
      {plan && <div className="text-sm font-medium">{plan.root}</div>}
      <p className="text-xs text-muted-foreground">
        Imports into a new cloud folder. Git metadata, node_modules and .env secrets are excluded.
      </p>
      {picking && <p role="status" className="text-xs text-muted-foreground">
        Confirm the folder in your browser to begin importing.
      </p>}
      {busy && <div role="status" className="space-y-1 text-xs text-muted-foreground">
        <div>{stage}</div>
        <progress className="w-full" max={plan?.entries.length || 1} value={progress.done} />
        {progress.done}/{plan?.entries.length} files · {(progress.bytes / 1048576).toFixed(2)} MiB uploaded
      </div>}
      {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button type="button" disabled={busy || picking} onClick={() => {
          if (savedRepo) void start({ repo: savedRepo })
          else if (plan) void start({ plan })
          else chooseFolder()
        }} className="flex-1">
          {busy ? 'Working…' : savedRepo ? 'Open saved project' : plan ? 'Retry upload' : 'Select folder to upload'}
        </Button>
        {busy && <Button type="button" variant="outline" onClick={() => active.current?.abort()}>Cancel</Button>}
      </div>
      <div className="flex flex-wrap justify-center gap-1 border-t pt-2">
        {!IS_HOSTED_CLOUD && <Button type="button" size="sm" variant="ghost" disabled={busy || picking} onClick={onBrowseHost}><FolderOpen className="size-3.5" /> Cloud folder</Button>}
        <Button type="button" size="sm" variant="ghost" disabled={busy || picking} onClick={onClone}>Clone from URL</Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy || picking} onClick={onCreate}>New project</Button>
      </div>
    </div>
  )
}
