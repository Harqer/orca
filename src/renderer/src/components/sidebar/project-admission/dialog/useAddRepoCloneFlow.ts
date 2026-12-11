import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { toast } from 'sonner'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import type { AddRepoExistingWorkspaceSource } from '../../../../../../shared/telemetry/schemas/telemetry-property-schemas'
import type { Repo } from '../../../../../../shared/repository/repo-types'
import { IS_HOSTED_CLOUD } from '@/web/pairing/CloudOwnerConnect'
import { getRuntimeDefaultCreateProjectParent } from '../create/runtime-create-project-parent'
import { getCloneDestinationAutoFill } from '../create/clone-defaults'
import type { AddRepoDialogStep } from './add-repo-dialog-types'
import { translate } from '@/i18n/i18n'
import { extractIpcErrorMessage } from '@/runtime/errors/ipc-error'
import { upsertAddedRepoWithProjectHostSetup } from '../completion/add-repo-store-upsert'
import {
  resolveAddRepoRuntimeTarget,
  worktreeRefreshOptions
} from '../host-selection/add-repo-runtime-owner'
import type { ExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import {
  useCloneFolderOverride,
  type CloneFolderOverride
} from '../clone-folder/use-clone-folder-override'

export function useAddRepoCloneFlow({
  step,
  hostId,
  activeRuntimeEnvironmentId,
  workspaceDir,
  fetchWorktrees,
  onGitRepoReady
}: {
  step: AddRepoDialogStep
  /** The dialog's chosen host; null while it is unresolved, which blocks the clone. */
  hostId?: string | null
  activeRuntimeEnvironmentId: string | null | undefined
  workspaceDir: string | null | undefined
  fetchWorktrees: (
    repoId: string,
    options?: {
      requireAuthoritative?: boolean
      executionHostId?: ExecutionHostId
    }
  ) => Promise<unknown>
  onGitRepoReady: (
    repoId: string,
    source: AddRepoExistingWorkspaceSource,
    executionHostId?: ExecutionHostId
  ) => Promise<void>
}): {
  cloneUrl: string
  cloneDestination: string
  cloneError: string | null
  cloneFolder: CloneFolderOverride | null
  cloneProgress: { phase: string; percent: number } | null
  isCloning: boolean
  changeCloneUrl: (url: string) => void
  changeCloneDestination: (destination: string) => void
  changeCloneFolderName: (name: string) => void
  setCloneError: Dispatch<SetStateAction<string | null>>
  resetCloneFlow: () => void
  handlePickDestination: () => Promise<void>
  handleClone: () => Promise<void>
} {
  const [cloneUrl, setCloneUrl] = useState('')
  const [cloneDestination, setCloneDestination] = useState('')
  const [isCloning, setIsCloning] = useState(false)
  const [cloneError, setCloneError] = useState<string | null>(null)
  const { cloneFolder, cloneArgs, setCloneFolderName, resetCloneFolder, checkCloneFolderTaken } =
    useCloneFolderOverride(cloneUrl, cloneDestination)
  const [cloneProgress, setCloneProgress] = useState<{
    phase: string
    percent: number
  } | null>(null)
  const hostToken = activeRuntimeEnvironmentId?.trim() ?? ''
  const hostTokenRef = useRef(hostToken)
  hostTokenRef.current = hostToken
  // Reject stale callbacks after a clone flow is reset or superseded.
  const cloneGenRef = useRef(0)
  const destinationTouched = useRef(false)
  const activeCloudClone = useRef<{ environmentId: string; operationId: string } | null>(null)
  const cloneInFlight = useRef(false)
  // Allow late settings hydration to fill the default once per clone-step entry.
  const [cloneStepAutoFilled, setCloneStepAutoFilled] = useState(false)

  useEffect(() => {
    if (!isCloning) {
      return
    }
    return window.api.repos.onCloneProgress(setCloneProgress)
  }, [isCloning])

  const cloneDestinationAutoFill = getCloneDestinationAutoFill({
    step,
    cloneDestination,
    activeRuntimeEnvironmentId,
    workspaceDir,
    cloneStepAutoFilled
  })
  if (step !== 'clone') {
    if (cloneStepAutoFilled) {
      setCloneStepAutoFilled(false)
    }
  } else if (!IS_HOSTED_CLOUD && cloneDestinationAutoFill) {
    // Late defaults may seed local destinations; remote clone paths remain user-entered.
    setCloneStepAutoFilled(true)
    setCloneDestination(cloneDestinationAutoFill.destination)
  }

  useEffect(() => {
    if (!IS_HOSTED_CLOUD || step !== 'clone' || !hostToken || cloneDestination || destinationTouched.current) return
    let current = true
    const gen = cloneGenRef.current
    void getRuntimeDefaultCreateProjectParent(hostToken, 15_000).then((parent) => {
      if (current && gen === cloneGenRef.current && !destinationTouched.current && hostTokenRef.current === hostToken) {
        setCloneDestination((value) => value || parent)
      }
    }).catch((error) => {
      if (current && gen === cloneGenRef.current && !destinationTouched.current) {
        setCloneError(extractIpcErrorMessage(error, 'Could not load the cloud project folder. Enter a host path or reopen the dialog.'))
      }
    })
    return () => { current = false }
  }, [step, hostToken, cloneDestination])

  const resetCloneFlow = useCallback((): void => {
    cloneGenRef.current++
    destinationTouched.current = false
    const active = activeCloudClone.current
    activeCloudClone.current = null
    cloneInFlight.current = false
    if (active) {
      void callRuntimeRpc<{ outcome: string }>(
        { kind: 'environment', environmentId: active.environmentId },
        'repo.cloneCancel', { operationId: active.operationId }, { wake: false }
      ).then((result) => {
        if (result.outcome === 'unconfirmed') toast.error('Cloud clone cancellation could not be confirmed. Check the project catalog before retrying.')
      }).catch(() => toast.error('Cloud clone cancellation could not be confirmed. Check the project catalog before retrying.'))
    }
    setCloneUrl('')
    setCloneDestination('')
    setIsCloning(false)
    setCloneError(null)
    resetCloneFolder()
    setCloneProgress(null)
  }, [resetCloneFolder])

  // Each edit clears the last clone failure, which no longer describes these inputs.
  const changeCloneUrl = useCallback((url: string): void => {
    setCloneUrl(url)
    setCloneError(null)
  }, [])
  const changeCloneDestination = useCallback((destination: string): void => {
    destinationTouched.current = true
    setCloneDestination(destination)
    setCloneError(null)
  }, [])
  const changeCloneFolderName = useCallback(
    (name: string): void => {
      setCloneFolderName(name)
      setCloneError(null)
    },
    [setCloneFolderName]
  )

  const handlePickDestination = useCallback(async (): Promise<void> => {
    if (activeRuntimeEnvironmentId?.trim()) {
      // Native folder pickers return client-local paths; remote clone destinations must name paths on their host.
      toast.error(
        translate(
          'auto.components.sidebar.useAddRepoCloneFlow.0dc4d1b657',
          'Enter a host path for the clone destination.'
        )
      )
      return
    }
    const gen = cloneGenRef.current
    const dir = await window.api.repos.pickDirectory()
    if (dir && gen === cloneGenRef.current) {
      setCloneDestination(dir)
      setCloneError(null)
    }
  }, [activeRuntimeEnvironmentId])

  const handleClone = useCallback(async (): Promise<void> => {
    // Why: without a resolved host the clone below would land on this computer.
    if (cloneInFlight.current || !cloneArgs.url || !cloneArgs.destination || hostId === null || (IS_HOSTED_CLOUD && !activeRuntimeEnvironmentId)) {
      return
    }
    const requestHostToken = hostTokenRef.current
    const gen = ++cloneGenRef.current
    const isCurrent = (): boolean =>
      gen === cloneGenRef.current && requestHostToken === hostTokenRef.current
    cloneInFlight.current = true
    setIsCloning(true)
    setCloneError(null)
    setCloneProgress(null)
    try {
      const target = resolveAddRepoRuntimeTarget(activeRuntimeEnvironmentId)
      if (await checkCloneFolderTaken(target, isCurrent)) {
        return
      }
      if (!isCurrent()) return
      let cloudRepo: Repo | undefined
      if (IS_HOSTED_CLOUD && target.kind === 'environment') {
        const operationId = crypto.randomUUID()
        activeCloudClone.current = { environmentId: target.environmentId, operationId }
        const result = await callRuntimeRpc<{ repo: Repo } | { cancelled: true }>(
          target, 'repo.cloneCancellable', { ...cloneArgs, operationId }, {
            timeoutMs: 10 * 60_000, wake: true,
            beforeSend: () => { if (!isCurrent()) throw new Error('Clone cancelled') }
          }
        )
        if ('cancelled' in result) return
        cloudRepo = result.repo
      }
      const repo = cloudRepo ?? (
        target.kind === 'environment'
          ? // Cloning is the user's act: it may wake an idle-stopped WSL host (#46567).
            (
              await callRuntimeRpc<{ repo: Repo }>(target, 'repo.clone', cloneArgs, {
                timeoutMs: 10 * 60_000,
                wake: true
              })
            ).repo
          : await window.api.repos.clone(cloneArgs))
      if (!isCurrent()) {
        return
      }
      const { repo: ownedRepo } = upsertAddedRepoWithProjectHostSetup(repo, {
        runtimeEnvironmentId: activeRuntimeEnvironmentId
      })
      toast.success(
        translate('auto.components.sidebar.useAddRepoCloneFlow.4d0013cc93', 'Repository cloned'),
        { description: ownedRepo.displayName }
      )
      // A persisted repo should still reveal after a transient non-authoritative refresh.
      const ownerOptions = worktreeRefreshOptions(activeRuntimeEnvironmentId)
      await fetchWorktrees(ownedRepo.id, ownerOptions)
      if (!isCurrent()) {
        return
      }
      await onGitRepoReady(ownedRepo.id, 'clone_url', ownerOptions.executionHostId)
    } catch (err) {
      if (!isCurrent()) {
        return
      }
      const message = extractIpcErrorMessage(err, String(err))
      setCloneError(message)
    } finally {
      if (isCurrent()) {
        activeCloudClone.current = null
        cloneInFlight.current = false
        setIsCloning(false)
      }
    }
  }, [
    activeRuntimeEnvironmentId,
    checkCloneFolderTaken,
    cloneArgs,
    fetchWorktrees,
    hostId,
    onGitRepoReady
  ])

  return {
    cloneUrl,
    cloneDestination,
    cloneError,
    cloneFolder,
    cloneProgress,
    isCloning,
    changeCloneUrl,
    changeCloneDestination,
    changeCloneFolderName,
    setCloneError,
    resetCloneFlow,
    handlePickDestination,
    handleClone
  }
}
