import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  assertSupportedAntigravityVersion,
  compareSemver,
  detectArtifactKind,
  ensureAntigravityBinary,
  findAntigravityBinary,
  installAntigravityBinary,
  managedCurrentBinaryPath,
  resolveAntigravityPlatform,
  tryResolveAntigravityPlatform,
} from '../lib/installation.js'
import { AgyAcpConnection } from '../lib/acp-client.js'

test('resolveAntigravityPlatform maps all supported OS and arch triples including win32/arm64', () => {
  assert.deepEqual(resolveAntigravityPlatform('linux', 'x64'), {
    manifestName: 'linux_amd64',
    platformArch: 'linux-x64',
    binaryName: 'antigravity',
  })
  assert.deepEqual(resolveAntigravityPlatform('darwin', 'arm64'), {
    manifestName: 'darwin_arm64',
    platformArch: 'darwin-arm64',
    binaryName: 'antigravity',
  })
  assert.deepEqual(resolveAntigravityPlatform('darwin', 'x64'), {
    manifestName: 'darwin_amd64',
    platformArch: 'darwin-x64',
    binaryName: 'antigravity',
  })
  assert.deepEqual(resolveAntigravityPlatform('win32', 'x64'), {
    manifestName: 'windows_amd64',
    platformArch: 'win32-x64',
    binaryName: 'agy.exe',
  })
  assert.deepEqual(resolveAntigravityPlatform('win32', 'arm64'), {
    manifestName: 'windows_arm64',
    platformArch: 'win32-arm64',
    binaryName: 'agy.exe',
  })
  assert.throws(() => resolveAntigravityPlatform('freebsd', 'x64'), /not supported/)
  assert.equal(tryResolveAntigravityPlatform('openharmony', 'arm64'), undefined)
  assert.throws(() => resolveAntigravityPlatform('openharmony', 'arm64'), /HarmonyOS\/mobile|DSH Go/)

  assert.equal(detectArtifactKind('https://example.com/windows-x64/cli_windows_x64.exe?sig=1'), 'exe')
  assert.equal(detectArtifactKind('https://example.com/darwin-arm/cli_mac_arm64.tar.gz'), 'tar.gz')
  assert.equal(detectArtifactKind('https://example.com/pkg/cli.zip#frag'), 'zip')
})

test('compareSemver & assertSupportedAntigravityVersion enforce minimum 1.5.1', () => {
  assert.equal(compareSemver('1.5.24', '1.5.1') > 0, true)
  assert.equal(compareSemver('1.5.1', '1.5.1'), 0)
  assert.equal(compareSemver('1.5.0', '1.5.1') < 0, true)

  assert.doesNotThrow(() => assertSupportedAntigravityVersion('1.5.24'))
  assert.doesNotThrow(() => assertSupportedAntigravityVersion(undefined))
  assert.throws(() => assertSupportedAntigravityVersion('1.4.9'), /too old/)
})

test('installAntigravityBinary downloads, verifies SHA-512, extracts atomically, and updates pointer', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-install-'))
  try {
    const srcDir = join(workDir, 'archive-src')
    const binDir = join(srcDir, 'nested', 'bin')
    const spec = resolveAntigravityPlatform()
    execFileSync('mkdir', ['-p', binDir])
    const fakeBin = join(binDir, spec.binaryName)
    writeFileSync(fakeBin, '#!/bin/sh\necho "antigravity 1.9.0"\n', 'utf8')
    chmodSync(fakeBin, 0o755)

    const tarPath = join(workDir, 'cli.tar.gz')
    execFileSync('tar', ['-czf', tarPath, '-C', srcDir, '.'])
    const tarBytes = readFileSync(tarPath)
    const validSha512 = createHash('sha512').update(tarBytes).digest('hex')

    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/gzip' })
      res.end(tarBytes)
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const baseUrl = `http://127.0.0.1:${address.port}/cli.tar.gz`

    try {
      const dshHome = join(workDir, 'dsh-home')

      // Tampered SHA-512 must reject before extracting
      await assert.rejects(
        () =>
          installAntigravityBinary(dshHome, undefined, async () => ({
            version: '1.9.0',
            url: baseUrl,
            sha512: '0'.repeat(128),
          })),
        /SHA-512 mismatch/,
      )

      // Valid SHA-512 installs binary and current pointer
      const installed = await installAntigravityBinary(dshHome, undefined, async () => ({
        version: '1.9.0',
        url: baseUrl,
        sha512: validSha512,
      }))

      assert.equal(existsSync(installed), true)
      assert.equal(managedCurrentBinaryPath(dshHome, spec), installed)

      const found = findAntigravityBinary({ dshHome })
      assert.equal(found, installed)
    } finally {
      server.close()
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('installAntigravityBinary supports Windows raw .exe direct download without tar/unzip', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-win-exe-'))
  try {
    const fakeExeBytes = Buffer.from('MZ-fake-antigravity-windows-binary-payload', 'utf8')
    const validSha512 = createHash('sha512').update(fakeExeBytes).digest('hex')
    const winSpec = resolveAntigravityPlatform('win32', 'x64')

    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(fakeExeBytes)
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const exeUrl = `http://127.0.0.1:${address.port}/windows-x64/cli_windows_x64.exe`

    try {
      const dshHome = join(workDir, 'dsh-home')
      const installed = await installAntigravityBinary(
        dshHome,
        undefined,
        async () => ({
          version: '1.5.24',
          url: exeUrl,
          sha512: validSha512,
        }),
        winSpec,
      )

      assert.equal(installed, join(dshHome, 'tools', 'antigravity-acp', 'win32-x64', 'versions', '1.5.24', 'agy.exe'))
      assert.equal(existsSync(installed), true)
      assert.deepEqual(readFileSync(installed), fakeExeBytes)
      assert.equal(managedCurrentBinaryPath(dshHome, winSpec), installed)
    } finally {
      server.close()
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('ensureAntigravityBinary honors explicitPath and fails clearly when autoDownload is disabled', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-ensure-'))
  const origPath = process.env.PATH
  const origAgyPath = process.env.AGY_PATH
  const origAgyCliPath = process.env.ANTIGRAVITY_CLI_PATH
  try {
    process.env.PATH = join(workDir, 'empty-bin')
    delete process.env.AGY_PATH
    delete process.env.ANTIGRAVITY_CLI_PATH

    await assert.rejects(
      () => ensureAntigravityBinary({ dshHome: join(workDir, 'empty-dsh'), autoDownload: false }),
      /was not found/,
    )

    const customBin = join(workDir, 'custom-agy')
    writeFileSync(customBin, '#!/bin/sh\necho "antigravity 1.5.24"\n', 'utf8')
    chmodSync(customBin, 0o755)

    const resolved = await ensureAntigravityBinary({
      dshHome: join(workDir, 'empty-dsh'),
      explicitPath: customBin,
      autoDownload: false,
    })
    assert.equal(resolved, customBin)
  } finally {
    process.env.PATH = origPath
    if (origAgyPath !== undefined) process.env.AGY_PATH = origAgyPath
    if (origAgyCliPath !== undefined) process.env.ANTIGRAVITY_CLI_PATH = origAgyCliPath
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('AgyAcpConnection rejects spawn ENOENT cleanly without crashing process with unhandled error', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-enoent-'))
  const conn = new AgyAcpConnection({
    binaryPath: join(workDir, 'definitely-missing-binary'),
    cwd: workDir,
    isolatedDir: join(workDir, 'g'),
    appDataDir: 'antigravity',
    env: { ...process.env },
  })
  try {
    await assert.rejects(() => conn.initialize(), /ENOENT|Failed to launch|exited/)
  } finally {
    await conn.dispose()
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('real Antigravity 1.5.24 binary initialize + gemini-api-key authenticate + newSession smoke check', async (t) => {
  const realBin =
    '/home/leon/.t3/userdata/providers/antigravity/de4ec83f474480b3a24ee8ec89f624fb9d6482b5aaa6a33d2f46736cf38ed825/antigravity-acp/brain/e4de1955-512f-4e7d-9c57-306ea6ae7f6e/scratch/agy-test/antigravity'
  if (!existsSync(realBin)) {
    t.skip('Real Antigravity binary not downloaded in scratch directory')
    return
  }

  const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-real-acp-'))
  const conn = new AgyAcpConnection({
    binaryPath: realBin,
    cwd: workDir,
    isolatedDir: join(workDir, 'gemini-home'),
    appDataDir: 'antigravity',
    env: {
      ...process.env,
      GEMINI_HOME: join(workDir, 'gemini-home'),
      GEMINI_API_KEY: 'AIza-smoke-test-placeholder',
    },
    disableTelemetry: true,
  })

  try {
    const init = await conn.initialize()
    assert.equal(init.protocolVersion, 1)
    assert.equal(Boolean(init.agentCapabilities?.promptCapabilities?.image), true)
    assert.equal(Boolean(init.agentCapabilities?._meta?.antigravity?.systemPrompt?.append), true)
    assert.equal((init.authMethods?.length ?? 0) > 0, true)

    await conn.authenticate('gemini-api-key')
    const created = await conn.newSession({ cwd: workDir })
    assert.equal(typeof created.sessionId, 'string')
    assert.equal(Array.isArray(created.configOptions), true)
  } finally {
    await conn.dispose()
    rmSync(workDir, { recursive: true, force: true })
  }
})
