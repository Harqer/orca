import { describe, expect, it } from 'vitest'
import { planBrowserProjectUpload } from './browser-project-upload'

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
