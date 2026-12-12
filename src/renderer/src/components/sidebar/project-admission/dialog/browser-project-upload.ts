import { encodeBase64Bytes } from '@/lib/base64-bytes'
import { toRuntimeWorktreeSelector } from '@/runtime/rpc/targets/runtime-worktree-selector'
import { runtimeSiblingTempPath } from '@/runtime/files/runtime-sibling-temp-path'
import type { Repo } from '../../../../../../shared/repository/repo-types'
import type { Worktree } from '../../../../../../shared/worktree/types'

const MAX_FILES = 10000
const MAX_BYTES = 256 * 1024 * 1024
const MAX_FILE_BYTES = 64 * 1024 * 1024
const CHUNK_BYTES = 128 * 1024

export function isBrowserProjectUploadClient(): boolean {
  return typeof window !== 'undefined' && Reflect.get(window, '__ORCA_WEB_CLIENT__') === true
}

type PickedFile = Pick<File, 'webkitRelativePath' | 'size'>

export function planBrowserProjectUpload<T extends PickedFile>(files: readonly T[]) {
  let root = ''
  let totalBytes = 0
  let skipped = 0
  const paths = new Set<string>()
  const entries: { file: T; relativePath: string }[] = []
  for (const file of files) {
    const parts = file.webkitRelativePath.split('/')
    if (
      parts.length < 2 ||
      parts.some((part) => !part || part === '.' || part === '..' || /[\\\\\x00-\x1f]/.test(part))
    ) {
      throw new Error('Invalid project-relative file path.')
    }
    const [folder, ...relative] = parts
    if (root && root !== folder) throw new Error('Select one project folder at a time.')
    root = folder
    if (relative.some((part) => ['.git', 'node_modules'].includes(part.toLowerCase())) ||
      relative.some((part) => /^\.env(?:\.|$)/i.test(part) && !/^\.env\.(example|sample|template)$/i.test(part))) {
      skipped++
      continue
    }
    const relativePath = relative.join('/')
    if (paths.has(relativePath)) throw new Error('Duplicate file path in project folder.')
    paths.add(relativePath)
    entries.push({ file, relativePath })
    totalBytes += file.size
    if (entries.length > MAX_FILES || totalBytes > MAX_BYTES || file.size > MAX_FILE_BYTES) {
      throw new Error('Upload limit exceeded: 10,000 files, 256 MiB total, 64 MiB per file.')
    }
  }
  if (!entries.length) throw new Error('No eligible files in the selected project.')
  for (const path of paths) {
    const parts = path.split('/')
    for (let i = 1; i < parts.length; i++) {
      if (paths.has(parts.slice(0, i).join('/'))) throw new Error('Conflicting file and folder paths.')
    }
  }
  return { root, entries, totalBytes, skipped }
}

export async function uploadBrowserProject(
  environmentId: string,
  plan: ReturnType<typeof planBrowserProjectUpload<File>>,
  controls: {
    signal: AbortSignal
    onProgress: (done: number, bytes: number) => void
    onStage?: (message: string) => void
    onCreated: (repo: Repo) => void
    onRollback?: (confirmed: boolean) => void
  }
): Promise<Repo> {
  const { captureWebFileMutationSession } = await import('@/web/preload-api/filesystem/web-filesystem-api')
  const { assertActiveEnvironment, invalidateRuntimeWorktreeCaches } = await import('@/web/runtime/client/web-runtime-session')
  const check = (): void => {
    controls.signal.throwIfAborted()
    assertActiveEnvironment(environmentId)
  }
  check()
  controls.onStage?.('Checking cloud connection…')
  const session = captureWebFileMutationSession()
  await session.assertMutationSupported({ pinConnection: true })
  const call = session.callRuntimeResult
  controls.onStage?.('Resolving cloud project location…')
  const { parentPath } = await call<{ parentPath: string }>('repo.defaultCreateParent')
  check()
  // Always use a fresh directory. repo.create may otherwise return an existing registration.
  const name = (plan.root.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^\.+/, '') || 'project').slice(0, 64) +
    '-' + crypto.randomUUID().slice(0, 12)
  controls.onStage?.('Creating new cloud project…')
  const created = await call<{ repo: Repo } | { error: string }>('repo.create', {
    parentPath, name, kind: 'folder'
  }, 60_000)
  if ('error' in created) throw new Error(created.error)
  const repo = created.repo
  if (repo.kind !== 'folder' || !repo.path.endsWith('/' + name)) {
    throw new Error('The runtime did not create the requested new folder project.')
  }
  controls.onCreated(repo)
  invalidateRuntimeWorktreeCaches()
  try {
    check()
    controls.onStage?.('Resolving new project workspace…')
    const detected = await call<{ worktrees: Worktree[] }>('worktree.detectedList', {
      repo: repo.id, acceptRepoCatalogKind: true
    }, 30_000)
    const workspace = detected.worktrees.find((worktree) => worktree.path === repo.path)
    if (!workspace) throw new Error('The new folder has no runtime workspace.')
    const owner = { worktree: toRuntimeWorktreeSelector(workspace.id), expectedExecutionHostId: 'local' }
    controls.onStage?.('Transferring project files…')
    const directories = new Set<string>()
    let done = 0
    let sentBytes = 0
    for (const { file, relativePath } of plan.entries) {
      check()
      const parts = relativePath.split('/')
      for (let i = 1; i < parts.length; i++) {
        const directory = parts.slice(0, i).join('/')
        if (!directories.has(directory)) {
          check()
          await call('files.createDirNoClobber', { ...owner, relativePath: directory })
          directories.add(directory)
        }
      }
      const tempRelativePath = runtimeSiblingTempPath(relativePath, 'upload')
      let committed = false
      try {
        check()
        // Exclusive creation before writing; commitUpload refuses existing destinations.
        await call('files.createFile', { ...owner, relativePath: tempRelativePath })
        let offset = 0
        while (offset < file.size) {
          check()
          const bytes = new Uint8Array(await file.slice(offset, offset + CHUNK_BYTES).arrayBuffer())
          check()
          await call('files.writeBase64Chunk', {
            ...owner, relativePath: tempRelativePath,
            contentBase64: encodeBase64Bytes(bytes), append: offset > 0
          }, 30_000)
          offset += bytes.length
          sentBytes += bytes.length
          controls.onProgress(done, sentBytes)
        }
        check()
        await call('files.commitUpload', {
          ...owner, tempRelativePath, finalRelativePath: relativePath
        }, 30_000)
        committed = true
        controls.onProgress(++done, sentBytes)
      } finally {
        if (!committed) {
          // A failed/changed connection is never followed to another host.
          await call('files.delete', { ...owner, relativePath: tempRelativePath, recursive: false }).catch(() => {})
        }
      }
    }
    check()
    invalidateRuntimeWorktreeCaches()
    return repo
  } catch (error) {
    // The folder was created solely for this attempt. Unregister it on the same pinned
    // connection, but preserve any files on disk for recovery. Never follow a new host.
    let rollbackConfirmed = false
    try {
      assertActiveEnvironment(environmentId)
      const result = await call<{ removed: boolean }>('repo.rm', { repo: repo.id })
      rollbackConfirmed = result.removed === true
    } catch {
      // A lost connection makes rollback unconfirmed; the UI reports the partial path.
    } finally {
      invalidateRuntimeWorktreeCaches()
      controls.onRollback?.(rollbackConfirmed)
    }
    throw error
  }
}
