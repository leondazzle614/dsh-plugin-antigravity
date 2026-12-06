import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { registerHooks } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

function locateDshRepoRoot() {
  if (process.env.DSH_REPO_ROOT && existsSync(process.env.DSH_REPO_ROOT)) {
    return resolve(process.env.DSH_REPO_ROOT)
  }

  let dshBin
  try {
    dshBin = execFileSync('which', ['dsh'], { encoding: 'utf8' }).trim()
  } catch {
    dshBin = '/home/leon/.local/bin/dsh'
  }

  if (dshBin && existsSync(dshBin)) {
    const resolvedBin = realpathSync(dshBin)
    if (resolvedBin.endsWith('.js')) {
      return resolve(dirname(resolvedBin), '../../..')
    }
    const content = readFileSync(resolvedBin, 'utf8')
    const match = content.match(/([^\s"']+deepseek-harness[^\s"']*\/apps\/cli\/lib\/bin\.js)/)
    if (match) {
      return resolve(dirname(match[1]), '../../..')
    }
  }

  const fallback = '/home/leon/.t3/scratch/2026-12-02-git-clone-https-github-com-8708f007/deepseek-harness'
  if (existsSync(fallback)) return fallback
  throw new Error('Could not locate deepseek-harness repository root; set DSH_REPO_ROOT')
}

function buildWorkspacePackageMap(repoRoot) {
  const pkgMap = new Map()
  const scanParent = (parentDir) => {
    if (!existsSync(parentDir)) return
    for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const pkgPath = join(parentDir, entry.name, 'package.json')
      if (!existsSync(pkgPath)) continue
      try {
        const meta = JSON.parse(readFileSync(pkgPath, 'utf8'))
        if (meta?.name) {
          pkgMap.set(meta.name, join(parentDir, entry.name))
        }
      } catch {
        // Ignore unreadable package manifests.
      }
    }
  }

  scanParent(join(repoRoot, 'vendor'))
  const packagesDir = join(repoRoot, 'packages')
  if (existsSync(packagesDir)) {
    for (const cat of readdirSync(packagesDir, { withFileTypes: true })) {
      if (cat.isDirectory()) scanParent(join(packagesDir, cat.name))
    }
  }
  return pkgMap
}

function resolveExportTarget(pkgDir, subpath) {
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
  const exportsField = pkg.exports
  const key = subpath ? `./${subpath}` : '.'

  const pickTarget = (entry) => {
    if (typeof entry === 'string') return entry
    if (!entry || typeof entry !== 'object') return undefined
    if (typeof entry.default === 'string') return entry.default
    if (entry.default && typeof entry.default === 'object') return pickTarget(entry.default)
    if (typeof entry.import === 'string') return entry.import
    return undefined
  }

  if (exportsField) {
    if (typeof exportsField === 'string' && key === '.') {
      return resolve(pkgDir, exportsField)
    }
    if (typeof exportsField === 'object') {
      const target = pickTarget(exportsField[key])
      if (target) return resolve(pkgDir, target)
    }
  }

  if (key === '.' && typeof pkg.main === 'string') {
    return resolve(pkgDir, pkg.main)
  }
  if (subpath) {
    return resolve(pkgDir, subpath)
  }
  return undefined
}

const dshRoot = locateDshRepoRoot()
const workspacePackages = buildWorkspacePackageMap(dshRoot)
const cliBaseParentUrl = pathToFileURL(join(dshRoot, 'apps/cli/package.json')).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    // Keep plugin's own dependencies (`@agentclientprotocol/sdk`, `zod`, etc.) local to plugin
    if (specifier.startsWith('@deepseek-ai/')) {
      const parts = specifier.split('/')
      const pkgName = `${parts[0]}/${parts[1]}`
      const subpath = parts.slice(2).join('/')
      const pkgDir = workspacePackages.get(pkgName)
      if (pkgDir) {
        const resolvedFile = resolveExportTarget(pkgDir, subpath)
        if (resolvedFile && existsSync(resolvedFile)) {
          return {
            url: pathToFileURL(resolvedFile).href,
            shortCircuit: true,
          }
        }
      }
      try {
        return nextResolve(specifier, context)
      } catch {
        return nextResolve(specifier, { ...context, parentURL: cliBaseParentUrl })
      }
    }

    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (
        !specifier.startsWith('.') &&
        !specifier.startsWith('/') &&
        !specifier.startsWith('node:')
      ) {
        try {
          return nextResolve(specifier, { ...context, parentURL: cliBaseParentUrl })
        } catch {
          // Throw original error below.
        }
      }
      throw error
    }
  },
})

// Verify key singleton root can be referenced by tests if desired
export { dshRoot }
