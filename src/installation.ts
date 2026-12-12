import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import {
  accessSync,
  constants,
  copyFileSync,
  cpSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { chmod, mkdir, readdir, readFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const MANIFEST_BASE_URL = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests'
const MINIMUM_ACP_VERSION = '1.5.1'

export interface AntigravityReleaseManifest {
  readonly version: string
  readonly url: string
  readonly sha512: string
}

export interface AntigravityPlatformSpec {
  readonly manifestName: string
  readonly platformArch: string
  readonly binaryName: string
}

export function tryResolveAntigravityPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): AntigravityPlatformSpec | undefined {
  if (platform === 'linux' && arch === 'x64') {
    return { manifestName: 'linux_amd64', platformArch: 'linux-x64', binaryName: 'antigravity' }
  }
  if (platform === 'linux' && arch === 'arm64') {
    return { manifestName: 'linux_arm64', platformArch: 'linux-arm64', binaryName: 'antigravity' }
  }
  if (platform === 'darwin' && arch === 'arm64') {
    return { manifestName: 'darwin_arm64', platformArch: 'darwin-arm64', binaryName: 'antigravity' }
  }
  if (platform === 'darwin' && arch === 'x64') {
    return { manifestName: 'darwin_amd64', platformArch: 'darwin-x64', binaryName: 'antigravity' }
  }
  if (platform === 'win32' && arch === 'x64') {
    return { manifestName: 'windows_amd64', platformArch: 'win32-x64', binaryName: 'agy.exe' }
  }
  if (platform === 'win32' && arch === 'arm64') {
    return { manifestName: 'windows_arm64', platformArch: 'win32-arm64', binaryName: 'agy.exe' }
  }
  return undefined
}

export function resolveAntigravityPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): AntigravityPlatformSpec {
  const spec = tryResolveAntigravityPlatform(platform, arch)
  if (spec !== undefined) return spec
  if ((platform as string) === 'openharmony' || platform === 'android') {
    throw new Error(
      `Antigravity CLI is not supported on platform ${platform}/${arch} (no official HarmonyOS/mobile binary). ` +
        `Use pure-JS HTTPS Cloud Code mode (transport: "auto" or "http") with \`/antigravity login\`, or connect DSH Go to a macOS/Windows/Linux host.`,
    )
  }
  throw new Error(`Antigravity CLI is not supported on platform ${platform}/${arch}`)
}

export function resolveEffectiveTransport(options: {
  readonly transport?: 'auto' | 'acp' | 'http'
  readonly dshHome: string
  readonly explicitPath?: string
  readonly platform?: NodeJS.Platform
  readonly arch?: string
}): 'acp' | 'http' {
  if (options.transport === 'http') return 'http'
  if (options.transport === 'acp') return 'acp'
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  if (tryResolveAntigravityPlatform(platform, arch) !== undefined) {
    return 'acp'
  }
  // If an explicit executable path exists on disk even on an unlisted platform, allow ACP;
  // otherwise seamlessly activate zero-binary pure-JS Cloud Code HTTPS transport.
  if (options.explicitPath && isExecutable(options.explicitPath, platform)) {
    return 'acp'
  }
  return 'http'
}

export function isExecutable(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    accessSync(filePath, platform === 'win32' ? constants.F_OK : constants.X_OK)
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function isWindowsSpec(spec: AntigravityPlatformSpec): boolean {
  return spec.platformArch.startsWith('win32-')
}

export function managedToolsDir(dshHome: string, spec = resolveAntigravityPlatform()): string {
  return join(dshHome, 'tools', 'antigravity-acp', spec.platformArch)
}

export function managedCurrentBinaryPath(dshHome: string, spec = resolveAntigravityPlatform()): string {
  const base = managedToolsDir(dshHome, spec)
  const targetPlatform: NodeJS.Platform = isWindowsSpec(spec) ? 'win32' : process.platform
  const pointer = join(base, 'current-version')
  if (existsSync(pointer)) {
    try {
      const version = readFileSyncSafe(pointer)?.trim()
      if (version) {
        const candidate = join(base, 'versions', version, spec.binaryName)
        if (isExecutable(candidate, targetPlatform)) return candidate
      }
    } catch {
      // Fall through to symlink/direct path.
    }
  }
  return join(base, 'current', spec.binaryName)
}

function readFileSyncSafe(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

export function findInPath(names: readonly string[], envPath = process.env.PATH ?? ''): string | undefined {
  const sep = process.platform === 'win32' ? ';' : ':'
  for (const dir of envPath.split(sep)) {
    if (!dir) continue
    for (const name of names) {
      const candidate = join(dir, name)
      if (isExecutable(candidate)) return candidate
    }
  }
  return undefined
}

export interface ResolveBinaryOptions {
  readonly dshHome: string
  readonly explicitPath?: string
}

export function findAntigravityBinary(options: ResolveBinaryOptions): string | undefined {
  const spec = tryResolveAntigravityPlatform()
  const candidates = [
    options.explicitPath,
    process.env.AGY_PATH,
    process.env.ANTIGRAVITY_CLI_PATH,
    spec !== undefined ? managedCurrentBinaryPath(options.dshHome, spec) : undefined,
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0)

  for (const candidate of candidates) {
    const resolved = resolve(candidate)
    if (isExecutable(resolved)) return resolved
  }

  const names = process.platform === 'win32' ? ['agy.exe', 'antigravity.exe'] : ['antigravity', 'agy']
  return findInPath(names)
}

export function compareSemver(left: string, right: string): number {
  const parse = (v: string) => v.replace(/^v/, '').split('-')[0]!.split('.').map(n => Number.parseInt(n, 10) || 0)
  const a = parse(left)
  const b = parse(right)
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0
    const bv = b[i] ?? 0
    if (av !== bv) return av - bv
  }
  return 0
}

export async function probeAntigravityVersion(binaryPath: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(binaryPath, ['--version'], {
      timeout: 5000,
      signal,
      windowsHide: true,
    })
    const match = /(\d+\.\d+\.\d+)/.exec(stdout.trim())
    return match?.[1]
  } catch {
    return undefined
  }
}

export function assertSupportedAntigravityVersion(version: string | undefined): void {
  if (version !== undefined && compareSemver(version, MINIMUM_ACP_VERSION) < 0) {
    throw new Error(
      `Antigravity CLI version ${version} is too old; version >= ${MINIMUM_ACP_VERSION} is required for ACP`,
    )
  }
}

export async function fetchAntigravityManifest(
  manifestName = resolveAntigravityPlatform().manifestName,
  signal?: AbortSignal,
): Promise<AntigravityReleaseManifest> {
  const url = `${MANIFEST_BASE_URL}/${manifestName}.json`
  const response = await fetch(url, { signal })
  if (!response.ok) {
    throw new Error(`Failed to fetch Antigravity release manifest (${response.status}): ${url}`)
  }
  const data = await response.json() as Partial<AntigravityReleaseManifest>
  if (
    typeof data.version !== 'string' || !data.version
    || typeof data.url !== 'string' || !data.url
    || typeof data.sha512 !== 'string' || !data.sha512
  ) {
    throw new Error(`Invalid Antigravity release manifest payload from ${url}`)
  }
  return { version: data.version, url: data.url, sha512: data.sha512 }
}

export async function verifyFileSha512(filePath: string, expectedSha512Hex: string): Promise<void> {
  const data = await readFile(filePath)
  const actual = createHash('sha512').update(data).digest('hex').toLowerCase()
  const expected = expectedSha512Hex.trim().toLowerCase()
  if (actual !== expected) {
    throw new Error(`Antigravity archive SHA-512 mismatch: expected ${expected}, got ${actual}`)
  }
}

export type AntigravityArtifactKind = 'exe' | 'zip' | 'tar.gz'

export function detectArtifactKind(manifestUrl: string): AntigravityArtifactKind {
  let pathname: string
  try {
    pathname = new URL(manifestUrl).pathname.toLowerCase()
  } catch {
    pathname = manifestUrl.split(/[?#]/)[0]!.toLowerCase()
  }
  if (pathname.endsWith('.exe')) return 'exe'
  if (pathname.endsWith('.zip')) return 'zip'
  return 'tar.gz'
}

async function extractZipArchive(
  archivePath: string,
  extractDir: string,
  signal?: AbortSignal,
): Promise<void> {
  if (process.platform === 'win32') {
    try {
      await execFileAsync('tar', ['-xf', archivePath, '-C', extractDir], {
        signal,
        windowsHide: true,
      })
      return
    } catch {
      await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Expand-Archive -LiteralPath $env:DSH_ZIP_SRC -DestinationPath $env:DSH_ZIP_DST -Force',
        ],
        {
          signal,
          windowsHide: true,
          env: {
            ...process.env,
            DSH_ZIP_SRC: archivePath,
            DSH_ZIP_DST: extractDir,
          },
        },
      )
      return
    }
  }
  try {
    await execFileAsync('unzip', ['-q', archivePath, '-d', extractDir], {
      signal,
      windowsHide: true,
    })
  } catch {
    await execFileAsync('tar', ['-xf', archivePath, '-C', extractDir], {
      signal,
      windowsHide: true,
    })
  }
}

function placeDirectoryAtomically(sourceDir: string, targetDir: string): void {
  mkdirSync(dirname(targetDir), { recursive: true })
  rmSync(targetDir, { recursive: true, force: true })
  try {
    renameSync(sourceDir, targetDir)
  } catch {
    cpSync(sourceDir, targetDir, { recursive: true, force: true })
  }
}

const activeInstalls = new Map<string, Promise<string>>()

export async function installAntigravityBinary(
  dshHome: string,
  signal?: AbortSignal,
  fetchManifestFn: typeof fetchAntigravityManifest = fetchAntigravityManifest,
  spec: AntigravityPlatformSpec = resolveAntigravityPlatform(),
): Promise<string> {
  const toolsDir = managedToolsDir(dshHome, spec)
  const existingPromise = activeInstalls.get(toolsDir)
  if (existingPromise !== undefined) return existingPromise

  const winTarget = isWindowsSpec(spec)
  const targetPlatform: NodeJS.Platform = winTarget ? 'win32' : process.platform

  const job = (async (): Promise<string> => {
    const manifest = await fetchManifestFn(spec.manifestName, signal)
    assertSupportedAntigravityVersion(manifest.version)

    const versionDir = join(toolsDir, 'versions', manifest.version)
    const targetBinary = join(versionDir, spec.binaryName)
    if (isExecutable(targetBinary, targetPlatform)) {
      await updateCurrentPointer(toolsDir, versionDir, manifest.version)
      return targetBinary
    }

    const stagingDir = join(toolsDir, `.staging-${manifest.version}-${process.pid}-${Date.now()}`)
    await mkdir(stagingDir, { recursive: true })
    try {
      const artifactKind = detectArtifactKind(manifest.url)
      const downloadExt =
        artifactKind === 'exe' ? '.exe' : artifactKind === 'zip' ? '.zip' : '.tar.gz'
      const downloadPath = join(stagingDir, `artifact${downloadExt}`)
      const response = await fetch(manifest.url, { signal })
      if (!response.ok || response.body === null) {
        throw new Error(`Failed to download Antigravity archive (${response.status}): ${manifest.url}`)
      }
      await pipeline(
        Readable.fromWeb(response.body as unknown as Parameters<typeof Readable.fromWeb>[0]),
        createWriteStream(downloadPath),
        { signal },
      )
      await verifyFileSha512(downloadPath, manifest.sha512)

      let payloadDir: string
      if (artifactKind === 'exe') {
        payloadDir = join(stagingDir, 'payload')
        await mkdir(payloadDir, { recursive: true })
        copyFileSync(downloadPath, join(payloadDir, spec.binaryName))
      } else {
        const extractDir = join(stagingDir, 'extracted')
        await mkdir(extractDir, { recursive: true })
        if (artifactKind === 'zip') {
          await extractZipArchive(downloadPath, extractDir, signal)
        } else {
          await execFileAsync('tar', ['-xzf', downloadPath, '-C', extractDir], {
            signal,
            windowsHide: true,
          })
        }

        const candidateNames = winTarget
          ? [...new Set([spec.binaryName, 'agy.exe', 'antigravity.exe', 'cli_windows_x64.exe', 'cli_windows_arm64.exe'])]
          : [...new Set([spec.binaryName, 'antigravity', 'agy'])]
        const extractedBinary = await locateBinaryInTree(extractDir, candidateNames)
        if (extractedBinary === undefined) {
          throw new Error(`Downloaded Antigravity archive did not contain ${spec.binaryName}`)
        }
        payloadDir = dirname(extractedBinary)
        if (basename(extractedBinary) !== spec.binaryName) {
          copyFileSync(extractedBinary, join(payloadDir, spec.binaryName))
        }
        if (!winTarget && process.platform !== 'win32') {
          await chmod(join(payloadDir, spec.binaryName), 0o755)
        }
      }

      placeDirectoryAtomically(payloadDir, versionDir)
      const finalBinary = join(versionDir, spec.binaryName)
      if (!winTarget && process.platform !== 'win32') await chmod(finalBinary, 0o755)

      await updateCurrentPointer(toolsDir, versionDir, manifest.version)
      return finalBinary
    } finally {
      rmSync(stagingDir, { recursive: true, force: true })
    }
  })()

  activeInstalls.set(toolsDir, job)
  try {
    return await job
  } finally {
    if (activeInstalls.get(toolsDir) === job) activeInstalls.delete(toolsDir)
  }
}

async function locateBinaryInTree(
  rootDir: string,
  candidateNames: readonly string[],
): Promise<string | undefined> {
  for (const name of candidateNames) {
    const direct = join(rootDir, name)
    if (existsSync(direct) && lstatSync(direct).isFile()) return direct
  }
  const entries = await readdir(rootDir, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const nested = await locateBinaryInTree(join(rootDir, entry.name), candidateNames)
    if (nested !== undefined) return nested
  }
  return undefined
}

async function updateCurrentPointer(toolsDir: string, versionDir: string, version: string): Promise<void> {
  mkdirSync(toolsDir, { recursive: true })
  const pointerPath = join(toolsDir, 'current-version')
  const tmpPointer = join(toolsDir, `.current-version.${process.pid}.${Date.now()}.tmp`)
  try {
    writeFileSync(tmpPointer, version + '\n', 'utf8')
    try {
      renameSync(tmpPointer, pointerPath)
    } catch {
      writeFileSync(pointerPath, version + '\n', 'utf8')
    }
  } finally {
    rmSync(tmpPointer, { force: true })
  }

  const currentLink = join(toolsDir, 'current')
  try {
    if (existsSync(currentLink) || lstatSync(currentLink)) {
      if (lstatSync(currentLink).isSymbolicLink() && readlinkSync(currentLink) === versionDir) return
      rmSync(currentLink, { recursive: true, force: true })
    }
  } catch {
    // Missing link is fine.
  }
  try {
    symlinkSync(versionDir, currentLink, process.platform === 'win32' ? 'junction' : 'dir')
  } catch {
    // current-version pointer file already covers Windows without symlink privileges.
  }
}

export interface EnsureBinaryOptions extends ResolveBinaryOptions {
  readonly autoDownload: boolean
  readonly signal?: AbortSignal
}

export async function ensureAntigravityBinary(options: EnsureBinaryOptions): Promise<string> {
  const found = findAntigravityBinary(options)
  if (found !== undefined) {
    const version = await probeAntigravityVersion(found, options.signal)
    assertSupportedAntigravityVersion(version)
    return found
  }
  if (!options.autoDownload) {
    throw new Error(
      'Antigravity CLI (`antigravity` / `agy`) was not found. Install it or enable autoDownload in plugin config.',
    )
  }
  return installAntigravityBinary(options.dshHome, options.signal)
}

export interface AntigravityUpdateStatus {
  readonly binaryPath?: string
  readonly installedVersion?: string
  readonly latestVersion?: string
  readonly updateAvailable: boolean
  readonly manifest?: AntigravityReleaseManifest
}

export async function checkAntigravityUpdate(
  options: ResolveBinaryOptions & {
    readonly signal?: AbortSignal
    readonly fetchManifestFn?: typeof fetchAntigravityManifest
    readonly spec?: AntigravityPlatformSpec
  },
): Promise<AntigravityUpdateStatus> {
  const binaryPath = findAntigravityBinary(options)
  const installedVersion = binaryPath ? await probeAntigravityVersion(binaryPath, options.signal) : undefined
  const spec = options.spec ?? tryResolveAntigravityPlatform()
  if (!spec) {
    return { binaryPath, installedVersion, updateAvailable: false }
  }
  const fetchManifest = options.fetchManifestFn ?? fetchAntigravityManifest
  const manifest = await fetchManifest(spec.manifestName, options.signal)
  const updateAvailable = !installedVersion || compareSemver(manifest.version, installedVersion) > 0
  return {
    binaryPath,
    installedVersion,
    latestVersion: manifest.version,
    updateAvailable,
    manifest,
  }
}

export interface AntigravityUpdateResult {
  readonly binaryPath: string
  readonly previousVersion?: string
  readonly version: string
  readonly updated: boolean
}

export async function updateAntigravityBinary(
  dshHome: string,
  options?: {
    readonly explicitPath?: string
    readonly signal?: AbortSignal
    readonly fetchManifestFn?: typeof fetchAntigravityManifest
    readonly spec?: AntigravityPlatformSpec
  },
): Promise<AntigravityUpdateResult> {
  const spec = options?.spec ?? resolveAntigravityPlatform()
  const existingBin = findAntigravityBinary({ dshHome, explicitPath: options?.explicitPath })
  const previousVersion = existingBin ? await probeAntigravityVersion(existingBin, options?.signal) : undefined
  const fetchManifest = options?.fetchManifestFn ?? fetchAntigravityManifest
  const binaryPath = await installAntigravityBinary(dshHome, options?.signal, fetchManifest, spec)
  const dirVersion = basename(dirname(binaryPath))
  const version =
    (await probeAntigravityVersion(binaryPath, options?.signal)) ??
    (/^\d+\.\d+\.\d+/.test(dirVersion) ? dirVersion : (await fetchManifest(spec.manifestName, options?.signal)).version)
  const updated = !previousVersion || compareSemver(version, previousVersion) > 0 || binaryPath !== existingBin
  return {
    binaryPath,
    previousVersion,
    version,
    updated,
  }
}
