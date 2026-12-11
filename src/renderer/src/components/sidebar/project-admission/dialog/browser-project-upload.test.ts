import { beforeEach, describe, expect, it, vi } from 'vitest'
import { planBrowserProjectUpload, uploadBrowserProject } from './browser-project-upload'

const runtime = vi.hoisted(() => ({ call: vi.fn(), check: vi.fn(), pin: vi.fn(), invalidate: vi.fn() }))
vi.mock('@/web/preload-api/filesystem/web-filesystem-api', () => ({
  captureWebFileMutationSession: () => ({ callRuntimeResult: runtime.call, assertMutationSupported: runtime.pin })
}))
vi.mock('@/web/runtime/client/web-runtime-session', () => ({
  assertActiveEnvironment: runtime.check, invalidateRuntimeWorktreeCaches: runtime.invalidate
}))

const file = (webkitRelativePath: string, size = 1) => ({ webkitRelativePath, size })
describe('browser project upload planning', () => {
  it('preserves nested relative paths and skips Git metadata, dependencies and secrets', () => {
    const plan = planBrowserProjectUpload([
      file('demo/src/main.ts'), file('demo/public/icon.png'), file('demo/.env.example'),
      file('demo/.git/config'), file('demo/node_modules/pkg/index.js'), file('demo/.env.local')
    ])
    expect(plan.entries.map((entry) => entry.relativePath)).toEqual(['src/main.ts', 'public/icon.png', '.env.example'])
    expect(plan.skipped).toBe(3)
  })
  it('rejects traversal, multiple roots, duplicates and path conflicts before writing', () => {
    for (const paths of [
      ['demo/../escape'], ['demo/a', 'other/b'], ['demo/a', 'demo/a'], ['demo/a', 'demo/a/b'],
      ['demo//a'], ['demo/./a'], ['demo/a\\b']
    ]) expect(() => planBrowserProjectUpload(paths.map((path) => file(path)))).toThrow()
  })
  it('rejects oversized files and empty selections', () => {
    expect(() => planBrowserProjectUpload([file('demo/big', 64 * 1024 * 1024 + 1)])).toThrow()
    expect(() => planBrowserProjectUpload([])).toThrow()
  })
})


describe('browser project upload runtime lifecycle', () => {
  const makePlan = () => planBrowserProjectUpload([
    {
      webkitRelativePath: 'demo/src/main.ts', size: 1,
      slice: () => ({ arrayBuffer: async () => new Uint8Array([65]).buffer })
    } as unknown as File,
    { webkitRelativePath: 'demo/empty', size: 0 } as File
  ])
  const setup = (fail?: string, controller?: AbortController) => {
    let path = ''
    runtime.call.mockImplementation(async (method: string, args?: { name?: string }) => {
      if (method === fail) throw new Error('injected failure')
      if (method === 'repo.defaultCreateParent') return { parentPath: '/home/owner/orca/projects' }
      if (method === 'repo.create') {
        path = '/home/owner/orca/projects/' + args?.name
        controller?.abort()
        return { repo: { id: 'new-project', path, kind: 'folder' } }
      }
      if (method === 'worktree.detectedList') return { worktrees: [{ id: 'root-worktree', path }] }
      if (method === 'repo.rm') return { removed: true }
      return {}
    })
  }
  const controls = (signal = new AbortController().signal) => ({
    signal, onProgress: vi.fn(), onCreated: vi.fn(), onRollback: vi.fn()
  })

  beforeEach(() => { vi.resetAllMocks(); runtime.pin.mockResolvedValue([]) })

  it('pins the connection, writes nested and empty files, then returns the persisted project', async () => {
    setup()
    const callbacks = controls()
    await expect(uploadBrowserProject('cloud', makePlan(), callbacks)).resolves.toMatchObject({ id: 'new-project' })
    expect(runtime.pin).toHaveBeenCalledWith({ pinConnection: true })
    expect(runtime.call.mock.calls.filter(([method]) => method === 'files.writeBase64Chunk')).toHaveLength(1)
    expect(runtime.call.mock.calls.filter(([method]) => method === 'files.commitUpload')).toHaveLength(2)
    expect(runtime.call).not.toHaveBeenCalledWith('repo.rm', expect.anything())
    expect(callbacks.onProgress).toHaveBeenLastCalledWith(2, 1)
  })

  it('cleans temporary files and unregisters a failed attempt, then allows a new upload', async () => {
    setup('files.writeBase64Chunk')
    const callbacks = controls()
    await expect(uploadBrowserProject('cloud', makePlan(), callbacks)).rejects.toThrow('injected failure')
    expect(runtime.call).toHaveBeenCalledWith('files.delete', expect.objectContaining({ recursive: false }))
    expect(runtime.call).toHaveBeenCalledWith('repo.rm', { repo: 'new-project' })
    expect(callbacks.onRollback).toHaveBeenCalledWith(true)
    setup()
    await expect(uploadBrowserProject('cloud', makePlan(), controls())).resolves.toMatchObject({ id: 'new-project' })
  })

  it('unregisters a project created just before cancellation without transferring files', async () => {
    const controller = new AbortController()
    setup(undefined, controller)
    const callbacks = controls(controller.signal)
    await expect(uploadBrowserProject('cloud', makePlan(), callbacks)).rejects.toThrow()
    expect(runtime.call).toHaveBeenCalledWith('repo.rm', { repo: 'new-project' })
    expect(runtime.call.mock.calls.some(([method]) => method.startsWith('files.'))).toBe(false)
    expect(callbacks.onRollback).toHaveBeenCalledWith(true)
  })
})
