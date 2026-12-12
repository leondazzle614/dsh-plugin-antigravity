import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { packAllEditions, readTarballEntries } from '../scripts/pack-editions.mjs'
import { createRegistryServer } from '../scripts/npm-registry-server.mjs'
import {
  DesktopLoginSessionManager,
  buildAntigravityEnv,
  extractDesktopOAuthCodeInput,
  looksLikeOAuthCodeInput,
  probeAntigravityAuthStatus,
  runAntigravityLogin,
  runAntigravityLogout,
} from '../lib/desktop-auth.js'
import {
  checkAntigravityUpdate,
  managedToolsDir,
  resolveAntigravityPlatform,
  updateAntigravityBinary,
} from '../lib/installation.js'

const TESTS_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = resolve(TESTS_DIR, '..')
const EDITIONS_DIR = resolve(ROOT_DIR, 'dist', 'editions')
const ROOT_PKG = JSON.parse(readFileSync(resolve(ROOT_DIR, 'package.json'), 'utf8'))
const HARMONY_TGZ = join(EDITIONS_DIR, `dsh-plugin-antigravity-harmonyos-${ROOT_PKG.version}.tgz`)
const DESKTOP_TGZ = join(EDITIONS_DIR, `dsh-plugin-antigravity-desktop-${ROOT_PKG.version}.tgz`)

function ensureEditionsPacked() {
  if (!existsSync(HARMONY_TGZ) || !existsSync(DESKTOP_TGZ)) {
    packAllEditions()
  }
}

function createMockCordisContext() {
  const registeredAdapters = []
  const registeredCliAccounts = []
  const registeredCommands = []
  const effects = []
  const events = new Map()
  const liveAgents = []

  const ctx = {
    llm: {
      registerAdapter(providers, adapter) {
        registeredAdapters.push({ providers, adapter })
        return () => {}
      },
    },
    agents: {
      list: () => liveAgents,
    },
    sessions: {},
    sessionProjections: {},
    get: () => undefined,
    emit: () => {},
    on(event, listener) {
      if (!events.has(event)) events.set(event, [])
      events.get(event).push(listener)
      return () => {}
    },
    effect(fn, label) {
      const cleanup = fn()
      effects.push({ label, cleanup })
      return () => {
        if (typeof cleanup === 'function') cleanup()
      }
    },
    inject(deps, callback) {
      if (deps.includes('cliAccounts')) {
        callback({
          ...ctx,
          cliAccounts: {
            register(registration) {
              registeredCliAccounts.push(registration)
              return {
                snapshot: () => ({ account: registration.account }),
                publish: () => {},
                refresh: () => {},
                dispose: async () => {},
              }
            },
          },
        })
      }
      if (deps.includes('commands')) {
        callback({
          ...ctx,
          commands: {
            register(def) {
              registeredCommands.push(def)
              return () => {}
            },
          },
        })
      }
    },
  }

  return {
    ctx,
    registeredAdapters,
    registeredCliAccounts,
    registeredCommands,
    effects,
  }
}

test('HarmonyOS dedicated tarball has zero runtime npm deps, no ACP code, and loads cleanly without node_modules', async () => {
  ensureEditionsPacked()
  const tgzBytes = readFileSync(HARMONY_TGZ)
  const entries = readTarballEntries(tgzBytes)

  const pkg = JSON.parse(entries.find((e) => e.name === 'package/package.json').bytes.toString('utf8'))
  assert.equal(pkg.name, 'dsh-plugin-antigravity-harmonyos')
  assert.equal(pkg.version, ROOT_PKG.version)
  assert.deepEqual(pkg.dependencies, {})
  assert.equal(pkg.scripts, undefined)

  const patch = entries.find((e) => e.name === 'package/cordis.patch.yml').bytes.toString('utf8')
  assert.match(patch, /name: 'dsh-plugin-antigravity-harmonyos'/)

  for (const e of entries) {
    assert.equal(/(?:acp-|installation|desktop-auth|router-factory)/.test(e.name), false, `unexpected desktop file ${e.name}`)
  }

  // Extract into an isolated temp dir with ZERO node_modules and import it live!
  const extractDir = mkdtempSync(join(tmpdir(), 'dsh-agy-harmony-load-'))
  try {
    execFileSync('tar', ['-xzf', HARMONY_TGZ, '-C', extractDir])
    const mod = await import(pathToFileURL(join(extractDir, 'package', 'lib', 'index.js')).href)
    assert.equal(mod.name, 'dsh-plugin-antigravity-harmonyos')
    assert.deepEqual(mod.inject, ['llm'])

    const mock = createMockCordisContext()
    mod.apply(mock.ctx, { geminiDir: join(extractDir, 'isolated-profile') })

    assert.equal(mock.registeredAdapters.length, 1)
    assert.deepEqual(mock.registeredAdapters[0].providers, ['antigravity'])
    assert.equal(mock.registeredCliAccounts.length, 1)
    assert.equal(mock.registeredCliAccounts[0].packageName, 'dsh-plugin-antigravity-harmonyos')
    assert.equal(mock.registeredCliAccounts[0].prepare.ready(), false)

    const cmdNames = mock.registeredCommands.map((c) => c.name).sort()
    assert.deepEqual(cmdNames, [
      'antigravity',
      'antigravity-code',
      'antigravity-login',
      'antigravity-logout',
      'antigravity-models',
      'antigravity-probe',
      'antigravity-status',
    ])
    const statusCmd = mock.registeredCommands.find((c) => c.name === 'antigravity-status')
    const statusRes = await statusCmd.handler({ rawInput: '' })
    assert.equal(statusRes.kind, 'success')
    assert.match(statusRes.text, /HarmonyOS Edition/)
    assert.match(statusRes.text, /zero npm runtime deps/)

    const logoutCmd = mock.registeredCommands.find((c) => c.name === 'antigravity-logout')
    assert.equal(logoutCmd.input, undefined)
    const logoutRes = await logoutCmd.handler({ rawInput: '' })
    assert.equal(logoutRes.kind, 'success')
    assert.match(logoutRes.text, /Cleared Antigravity credentials/)
  } finally {
    rmSync(extractDir, { recursive: true, force: true })
  }
})

test('Desktop dedicated tarball has zero HarmonyOS HTTP/secret code, binds Plugins page login & CLI updater', async () => {
  ensureEditionsPacked()
  const tgzBytes = readFileSync(DESKTOP_TGZ)
  const entries = readTarballEntries(tgzBytes)

  const pkg = JSON.parse(entries.find((e) => e.name === 'package/package.json').bytes.toString('utf8'))
  assert.equal(pkg.name, 'dsh-plugin-antigravity-desktop')
  assert.equal(pkg.version, ROOT_PKG.version)
  assert.deepEqual(pkg.os, ['darwin', 'linux', 'win32'])
  assert.equal(pkg.dependencies['@agentclientprotocol/sdk'], '1.4.0')
  assert.equal(pkg.scripts, undefined)

  const patch = entries.find((e) => e.name === 'package/cordis.patch.yml').bytes.toString('utf8')
  assert.match(patch, /name: 'dsh-plugin-antigravity-desktop'/)

  for (const e of entries) {
    assert.equal(/(?:http-auth|http-client|http-schema|http-ui|harmonyos)/.test(e.name), false, `unexpected http file ${e.name}`)
    assert.equal(e.bytes.toString('utf8').includes('GOCSPX-'), false, `leaked OAuth secret in ${e.name}`)
  }

  const extractDir = mkdtempSync(join(tmpdir(), 'dsh-agy-desktop-load-'))
  try {
    execFileSync('tar', ['-xzf', DESKTOP_TGZ, '-C', extractDir])
    symlinkSync(join(ROOT_DIR, 'node_modules'), join(extractDir, 'package', 'node_modules'), 'dir')
    const mod = await import(pathToFileURL(join(extractDir, 'package', 'lib', 'index.js')).href)
    assert.equal(mod.name, 'dsh-plugin-antigravity-desktop')
    assert.deepEqual(mod.inject, ['agents', 'sessions', 'llm', 'sessionProjections'])

    const mock = createMockCordisContext()
    mod.apply(mock.ctx, { geminiDir: join(extractDir, 'isolated-desktop') })

    assert.equal(mock.registeredAdapters.length, 1)
    assert.equal(mock.registeredCliAccounts.length, 1)
    const reg = mock.registeredCliAccounts[0]
    assert.equal(reg.packageName, 'dsh-plugin-antigravity-desktop')

    const textFn = (key, params) => {
      let s = reg.dictionaries.zh[key]
      if (params) {
        for (const [k, v] of Object.entries(params)) s = s.replace(`{${k}}`, v)
      }
      return s
    }
    const ops = reg.operations(textFn).map((o) => o.kind)
    assert.deepEqual(ops, ['check', 'sign-in', 'update-cli', 'sign-out'])

    // Verify Plugins page presentation shows version note & one-click update button
    const connectedDisplay = reg.present(
      {
        account: {
          state: 'connected',
          installedVersion: '1.5.25',
          latestVersion: '1.5.29',
          updateAvailable: true,
        },
      },
      textFn,
    )
    assert.equal(connectedDisplay.phase, 'connected')
    assert.equal(connectedDisplay.notes[0].text, '当前 CLI：v1.5.25 → 可更新至 v1.5.29')
    assert.equal(connectedDisplay.buttons[0].label, '更新 CLI 到 v1.5.29')
    assert.deepEqual(connectedDisplay.buttons[0].command, { kind: 'start', operation: 'update-cli' })

    // Verify authorizing state exposes Open sign-in page + Cancel buttons
    const authDisplay = reg.present(
      {
        account: { state: 'signed-out' },
        operation: {
          id: 'op-1',
          kind: 'sign-in',
          phase: 'authorizing',
          cancellable: true,
          authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?client_id=test',
        },
      },
      textFn,
    )
    assert.equal(authDisplay.phase, 'connecting')
    assert.equal(authDisplay.buttons.some((b) => b.command.kind === 'open'), true)
    assert.equal(authDisplay.buttons.some((b) => b.command.kind === 'cancel'), true)

    const cmdNames = mock.registeredCommands.map((c) => c.name).sort()
    assert.deepEqual(cmdNames, [
      'antigravity',
      'antigravity-code',
      'antigravity-login',
      'antigravity-logout',
      'antigravity-models',
      'antigravity-status',
      'antigravity-update',
    ])
    const modelsCmd = mock.registeredCommands.find((c) => c.name === 'antigravity-models')
    assert.equal(modelsCmd.input, undefined)
    const modelsRes = await modelsCmd.handler({ rawInput: '' })
    assert.equal(modelsRes.kind, 'success')
    assert.match(modelsRes.text, /Antigravity Desktop models/)

    // Verify 1-click bare /antigravity-logout and /antigravity-login commands exist without blocking input requirement
    const logoutCmd = mock.registeredCommands.find((c) => c.name === 'antigravity-logout')
    const loginCmd = mock.registeredCommands.find((c) => c.name === 'antigravity-login')
    assert.equal(logoutCmd.input, undefined)
    assert.equal(loginCmd.input, undefined)
    const logoutRes = await logoutCmd.handler({ rawInput: '' })
    assert.equal(logoutRes.kind, 'success')
    assert.match(logoutRes.text, /已退出 Google Antigravity 登录/)

    // Also verify `/antigravity log out` with space works!
    const rootCmd = mock.registeredCommands.find((c) => c.name === 'antigravity')
    const spacedLogout = await rootCmd.handler({ rawInput: 'log out' })
    assert.equal(spacedLogout.kind, 'success')
    assert.match(spacedLogout.text, /已退出 Google Antigravity 登录/)
  } finally {
    rmSync(extractDir, { recursive: true, force: true })
  }
})

test('checkAntigravityUpdate & updateAntigravityBinary detect older CLI and upgrade atomically', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-update-'))
  try {
    const spec = resolveAntigravityPlatform()
    const toolsDir = managedToolsDir(workDir, spec)
    const oldDir = join(toolsDir, 'versions', '1.5.25')
    mkdirSync(oldDir, { recursive: true })
    const oldBin = join(oldDir, spec.binaryName)
    writeFileSync(oldBin, '#!/bin/sh\necho "antigravity 1.5.25"\n', { mode: 0o755 })
    writeFileSync(join(toolsDir, 'current-version'), '1.5.25\n', 'utf8')

    // Build a real .tar.gz containing a 1.5.29 binary
    const payloadSrc = join(workDir, 'payload-1.5.29')
    mkdirSync(payloadSrc, { recursive: true })
    const newBinSrc = join(payloadSrc, spec.binaryName)
    writeFileSync(newBinSrc, '#!/bin/sh\necho "antigravity 1.5.29"\n', { mode: 0o755 })
    const archivePath = join(workDir, 'antigravity-1.5.29.tar.gz')
    execFileSync('tar', ['-czf', archivePath, '-C', payloadSrc, spec.binaryName])
    const archiveBytes = readFileSync(archivePath)
    const sha512 = createHash('sha512').update(archiveBytes).digest('hex')

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/gzip' })
      res.end(archiveBytes)
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    try {
      const { port } = server.address()
      const fetchManifestFn = async () => ({
        version: '1.5.29',
        url: `http://127.0.0.1:${port}/antigravity-1.5.29.tar.gz`,
        sha512,
      })

      const before = await checkAntigravityUpdate({ dshHome: workDir, fetchManifestFn, spec })
      assert.equal(before.installedVersion, '1.5.25')
      assert.equal(before.latestVersion, '1.5.29')
      assert.equal(before.updateAvailable, true)

      const updated = await updateAntigravityBinary(workDir, { fetchManifestFn, spec })
      assert.equal(updated.previousVersion, '1.5.25')
      assert.equal(updated.version, '1.5.29')
      assert.equal(updated.updated, true)
      assert.equal(readFileSync(join(toolsDir, 'current-version'), 'utf8').trim(), '1.5.29')

      const after = await checkAntigravityUpdate({ dshHome: workDir, fetchManifestFn, spec })
      assert.equal(after.installedVersion, '1.5.29')
      assert.equal(after.latestVersion, '1.5.29')
      assert.equal(after.updateAvailable, false)
    } finally {
      await new Promise((r) => server.close(r))
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('npm-registry-server serves both HarmonyOS and Desktop editions simultaneously from --tarballs-dir', async () => {
  ensureEditionsPacked()
  const { server, packages } = createRegistryServer({
    tarballsDir: EDITIONS_DIR,
    port: 0,
    proxyUpstream: false,
  })
  assert.equal(packages.length, 2)

  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const { port } = server.address()
    const base = `http://127.0.0.1:${port}`

    const rootInfo = await (await fetch(`${base}/`)).json()
    assert.equal(rootInfo.packages.length, 2)

    const search = await (await fetch(`${base}/-/v1/search?text=antigravity`)).json()
    assert.equal(search.total, 2)

    for (const pkgName of ['dsh-plugin-antigravity-harmonyos', 'dsh-plugin-antigravity-desktop']) {
      const packument = await (await fetch(`${base}/${pkgName}`)).json()
      assert.equal(packument.name, pkgName)
      const latestVer = packument['dist-tags'].latest
      const dist = packument.versions[latestVer].dist
      const tgzRes = await fetch(dist.tarball)
      assert.equal(tgzRes.status, 200)
      const bytes = Buffer.from(await tgzRes.arrayBuffer())
      assert.equal(`sha512-${createHash('sha512').update(bytes).digest('base64')}`, dist.integrity)
    }
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test('runAntigravityLogin completes Desktop OAuth via ACP JSON-RPC authenticate without hanging', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-acp-login-'))
  try {
    const isolatedDir = join(workDir, 'isolated')
    const fakeBin = join(workDir, 'fake-antigravity.mjs')
    const expectedUrl =
      'https://accounts.google.com/o/oauth2/auth?client_id=test&redirect_uri=http%3A%2F%2Flocalhost%3A45678%2Fauth%2Fcallback'

    writeFileSync(
      fakeBin,
      [
        `#!${process.execPath}`,
        "import { spawnSync } from 'node:child_process'",
        "import { mkdirSync, writeFileSync } from 'node:fs'",
        "import { join } from 'node:path'",
        "import readline from 'node:readline'",
        "if (process.env.SSH_CONNECTION) { console.error('SSH_CONNECTION should be stripped during login'); process.exit(2) }",
        "if (process.env.AGY_ACP_FORCE_FILE_STORAGE !== '1') { console.error('Missing AGY_ACP_FORCE_FILE_STORAGE'); process.exit(3) }",
        'const rl = readline.createInterface({ input: process.stdin })',
        'rl.on("line", (line) => {',
        '  const msg = JSON.parse(line)',
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n")',
        '  } else if (msg.method === "authenticate") {',
        `    spawnSync(process.platform === 'darwin' ? 'open' : 'xdg-open', [${JSON.stringify(expectedUrl)}], { stdio: 'inherit' })`,
        '    mkdirSync(join(process.env.GEMINI_HOME, "antigravity"), { recursive: true })',
        '    writeFileSync(join(process.env.GEMINI_HOME, "antigravity", "acp_token.json"), "{\\"ok\\":true}")',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n")',
        '  }',
        '})',
      ].join('\n'),
      'utf8',
    )
    chmodSync(fakeBin, 0o755)

    // Verify allowBrowserAuth strips SSH vars while setting real AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
    const loginEnv = buildAntigravityEnv({
      isolatedDir,
      authMethod: 'oauth-personal',
      allowBrowserAuth: true,
      baseEnv: { PATH: '/usr/bin', SSH_CONNECTION: '1.2.3.4 1 2 22', SSH_TTY: '/dev/pts/0' },
    })
    assert.equal(loginEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1')
    assert.equal(loginEnv.AGY_ACP_FORCE_FILE_STORAGE, '1')
    assert.equal(loginEnv.SSH_CONNECTION, undefined)
    assert.equal(loginEnv.SSH_TTY, undefined)

    let capturedUrl
    const result = await runAntigravityLogin({
      binaryPath: fakeBin,
      isolatedDir,
      appDataDir: 'antigravity',
      authMethod: 'oauth-personal',
      openBrowser: false,
      onAuthUrl: (u) => {
        capturedUrl = u
      },
      timeoutMs: 10_000,
    })

    assert.equal(result.exitCode, 0)
    assert.equal(capturedUrl, expectedUrl)
    assert.equal(result.authUrl, expectedUrl)
    assert.equal(existsSync(join(isolatedDir, 'antigravity', 'acp_token.json')), true)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

const REAL_ANTIGRAVITY_BIN =
  '/home/leon/.local/share/sub2api/antigravity-acp/tools/antigravity-acp/linux-x64/versions/1.5.25/antigravity'

test(
  'Live real Antigravity CLI 1.5.25 ACP authenticate emits localhost Google OAuth URL immediately and cancels cleanly',
  { skip: !existsSync(REAL_ANTIGRAVITY_BIN) },
  async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-live-login-'))
    try {
      const controller = new AbortController()
      let capturedUrl
      const startedAt = Date.now()

      const result = await runAntigravityLogin({
        binaryPath: REAL_ANTIGRAVITY_BIN,
        isolatedDir: join(workDir, 'isolated'),
        appDataDir: 'antigravity',
        authMethod: 'oauth-personal',
        openBrowser: false,
        signal: controller.signal,
        timeoutMs: 15_000,
        onAuthUrl: (url) => {
          capturedUrl = url
          // Immediately cancel once Google OAuth localhost URL is observed to verify zero-hang abort!
          controller.abort()
        },
      })

      const elapsedMs = Date.now() - startedAt
      assert.ok(capturedUrl, `Expected real antigravity CLI to emit Google OAuth URL, got result=${JSON.stringify(result)}`)
      assert.match(capturedUrl, /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/)
      assert.match(capturedUrl, /redirect_uri=http%3A%2F%2Flocalhost%3A\d+%2Fauth%2Fcallback/)
      assert.equal(result.authUrl, capturedUrl)
      assert.equal(result.exitCode, null)
      assert.ok(elapsedMs < 10_000, `Expected fast OAuth URL emission + cancel, took ${elapsedMs}ms`)
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  },
)

test('DesktopLoginSessionManager manual flow emits authUrl immediately and completes via stdin code', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-manual-login-'))
  try {
    const isolatedDir = join(workDir, 'isolated')
    const fakeBin = join(workDir, 'fake-login-cli.mjs')
    const expectedUrl =
      'https://accounts.google.com/o/oauth2/auth?client_id=test&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc'

    writeFileSync(
      fakeBin,
      [
        `#!${process.execPath}`,
        "import { mkdirSync, writeFileSync } from 'node:fs'",
        "import { join } from 'node:path'",
        "import readline from 'node:readline'",
        `process.stdout.write("Open this link in a browser:\\n\\n  ${expectedUrl}\\n\\nPaste code:\\n")`,
        'const rl = readline.createInterface({ input: process.stdin })',
        'rl.once("line", (code) => {',
        '  if (code.trim() !== "4/0A-test-code") { console.error("Bad code"); process.exit(2) }',
        '  mkdirSync(join(process.env.GEMINI_HOME, "antigravity"), { recursive: true })',
        '  writeFileSync(join(process.env.GEMINI_HOME, "antigravity", "acp_token.json"), "{\\"ok\\":true}")',
        '  process.exit(0)',
        '})',
      ].join('\n'),
      'utf8',
    )
    chmodSync(fakeBin, 0o755)

    const mgr = new DesktopLoginSessionManager()
    let completedHookCalled = false
    const started = await mgr.start({
      binaryPath: fakeBin,
      isolatedDir,
      appDataDir: 'antigravity',
      authMethod: 'oauth-personal',
      mode: 'manual',
      openBrowser: false,
      onCompleted: () => {
        completedHookCalled = true
      },
    })
    assert.equal(started.status, 'pending')
    assert.equal(started.authUrl, expectedUrl)
    assert.equal(mgr.hasPending(), true)

    // Verify extraction of bare `4/0...` code even when wrapped in Chinese Google prompt text!
    assert.equal(looksLikeOAuthCodeInput('将此代码粘贴到您的程序中以完成身份验证\n4/0ABCO_demo-code123'), true)
    assert.deepEqual(
      extractDesktopOAuthCodeInput('将此代码粘贴到您的程序中以完成身份验证：\n`4/0ABCO_demo-code123`'),
      { kind: 'code', value: '4/0ABCO_demo-code123', code: '4/0ABCO_demo-code123' },
    )
    assert.deepEqual(
      extractDesktopOAuthCodeInput('4%2F0ABCO_url_encoded123'),
      { kind: 'code', value: '4/0ABCO_url_encoded123', code: '4/0ABCO_url_encoded123' },
    )

    // Feed dirty pasted prompt text + `4/0A-test-code` into completeWithInput -> must send clean `4/0A-test-code` to stdin!
    const done = await mgr.completeWithInput('将此代码粘贴到您的程序中以完成身份验证：\n4/0A-test-code')
    assert.equal(done.ok, true)
    assert.equal(mgr.hasPending(), false)
    assert.equal(completedHookCalled, true)
    assert.equal(existsSync(join(isolatedDir, 'antigravity', 'acp_token.json')), true)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test(
  'Live real Antigravity CLI 1.5.25 supports read-only session/list auth probe, RPC logout, and instant chat login URL',
  { skip: !existsSync(REAL_ANTIGRAVITY_BIN) },
  async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-live-v041-'))
    const isolatedDir = join(workDir, 'isolated')
    const mgr = new DesktopLoginSessionManager()
    try {
      // 1. Authoritative read-only auth probe on clean dir -> false in <3s
      const authed = await probeAntigravityAuthStatus({
        binaryPath: REAL_ANTIGRAVITY_BIN,
        isolatedDir,
        appDataDir: 'antigravity',
        authMethod: 'oauth-personal',
      })
      assert.equal(authed, false)

      // 2. Real ACP JSON-RPC logout succeeds cleanly
      const logoutRes = await runAntigravityLogout({
        binaryPath: REAL_ANTIGRAVITY_BIN,
        isolatedDir,
        appDataDir: 'antigravity',
        authMethod: 'oauth-personal',
      })
      assert.equal(logoutRes.rpcSucceeded, true)

      // 3. Instant non-blocking chat login (ACP mode) returns real Google OAuth URL in <5s
      const t0 = Date.now()
      const acpStarted = await mgr.start({
        binaryPath: REAL_ANTIGRAVITY_BIN,
        isolatedDir,
        appDataDir: 'antigravity',
        authMethod: 'oauth-personal',
        mode: 'acp',
        openBrowser: false,
      })
      assert.equal(acpStarted.status, 'pending')
      assert.match(acpStarted.authUrl ?? '', /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/)
      assert.ok(Date.now() - t0 < 5_000)

      // 4. Instant non-blocking chat login (manual `--login` mode) also returns real Google OAuth URL in <5s
      const t1 = Date.now()
      const manualStarted = await mgr.start({
        binaryPath: REAL_ANTIGRAVITY_BIN,
        isolatedDir,
        appDataDir: 'antigravity',
        authMethod: 'oauth-personal',
        mode: 'manual',
        openBrowser: false,
      })
      assert.equal(manualStarted.status, 'pending')
      assert.match(manualStarted.authUrl ?? '', /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/)
      assert.ok(Date.now() - t1 < 5_000)
    } finally {
      mgr.cancelPending()
      rmSync(workDir, { recursive: true, force: true })
    }
  },
)
