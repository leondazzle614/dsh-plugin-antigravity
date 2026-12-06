import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  AcpSessionStore,
  buildAntigravityEnv,
  clearStoredAntigravityCredentials,
  ensureBrowserHelperScript,
  hasStoredAntigravityCredentials,
  resolveIsolatedGeminiDir,
  syncUserGeminiCustomizations,
} from '../lib/auth.js'

test('resolveIsolatedGeminiDir hashes instanceId with SHA-256 and respects explicit geminiDir', () => {
  const expectedHash = createHash('sha256').update('work-profile').digest('hex')
  assert.equal(
    resolveIsolatedGeminiDir('/tmp/dsh-home', 'work-profile'),
    join('/tmp/dsh-home', 'providers', 'antigravity', expectedHash),
  )
  assert.equal(
    resolveIsolatedGeminiDir('/tmp/dsh-home', 'work-profile', '/custom/gemini/dir'),
    '/custom/gemini/dir',
  )
})

test('buildAntigravityEnv strips host credentials, Electron runtime vars, and handles case-insensitive keys', () => {
  const baseEnv = {
    PATH: '/usr/bin',
    Gemini_Api_Key: 'host-secret-key',
    GOOGLE_API_KEY: 'host-google-key',
    GOOGLE_APPLICATION_CREDENTIALS: '/host/creds.json',
    GOOGLE_CLOUD_PROJECT: 'host-project',
    GOOGLE_CLOUD_LOCATION: 'us-central1',
    GEMINI_HOME: '/home/user/.gemini',
    Browser: '/usr/bin/firefox',
    ELECTRON_RUN_AS_NODE: '1',
    DSH_DESKTOP_NODE_EXECUTABLE: '/Applications/DSH.app/Contents/MacOS/DSH',
    CUSTOM_API_KEY: 'explicit-profile-key',
  }

  const oauthEnv = buildAntigravityEnv({
    isolatedDir: '/tmp/isolated',
    authMethod: 'oauth-personal',
    browserHelperPath: '/tmp/isolated/.dsh-browser-helper.sh',
    baseEnv,
  })
  assert.equal(oauthEnv.GEMINI_HOME, '/tmp/isolated')
  assert.equal(oauthEnv.AGY_ACP_FORCE_FILE_STORAGE, '1')
  assert.equal(Boolean(oauthEnv.SSH_CONNECTION), true)
  assert.equal(oauthEnv.GEMINI_API_KEY, undefined)
  assert.equal(oauthEnv.Gemini_Api_Key, undefined)
  assert.equal(oauthEnv.GOOGLE_API_KEY, undefined)
  assert.equal(oauthEnv.GOOGLE_APPLICATION_CREDENTIALS, undefined)
  assert.equal(oauthEnv.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(oauthEnv.DSH_DESKTOP_NODE_EXECUTABLE, undefined)
  assert.equal(oauthEnv.Browser, undefined)
  assert.equal(oauthEnv.BROWSER, '/tmp/isolated/.dsh-browser-helper.sh')

  const apiKeyEnv = buildAntigravityEnv({
    isolatedDir: '/tmp/isolated',
    authMethod: 'gemini-api-key',
    apiKeyEnv: 'CUSTOM_API_KEY',
    baseEnv,
  })
  assert.equal(apiKeyEnv.GEMINI_API_KEY, 'explicit-profile-key')
  assert.equal(apiKeyEnv.AGY_ACP_FORCE_FILE_STORAGE, undefined)
  assert.equal(apiKeyEnv.BROWSER, undefined)
})

test('syncUserGeminiCustomizations symlinks user skills/instructions/mcp config without clobbering existing entries', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-sync-'))
  try {
    const fakeHome = join(workDir, 'home')
    const isolated = join(workDir, 'isolated')
    mkdirSync(join(fakeHome, '.gemini', 'skills', 'demo-skill'), { recursive: true })
    mkdirSync(join(fakeHome, '.gemini', 'config'), { recursive: true })
    writeFileSync(join(fakeHome, '.gemini', 'AGENTS.md'), '# user agents\n', 'utf8')
    writeFileSync(join(fakeHome, '.gemini', 'GEMINI.md'), '# user gemini\n', 'utf8')
    writeFileSync(join(fakeHome, '.gemini', 'config', 'mcp_config.json'), '{}', 'utf8')

    // Pre-create AGENTS.md inside isolated dir to ensure existing files are never overwritten.
    mkdirSync(isolated, { recursive: true })
    writeFileSync(join(isolated, 'AGENTS.md'), '# isolated override\n', 'utf8')

    syncUserGeminiCustomizations(isolated, fakeHome)

    assert.equal(lstatSync(join(isolated, 'AGENTS.md')).isSymbolicLink(), false)
    assert.equal(lstatSync(join(isolated, 'GEMINI.md')).isSymbolicLink(), true)
    assert.equal(readlinkSync(join(isolated, 'GEMINI.md')), join(fakeHome, '.gemini', 'GEMINI.md'))
    assert.equal(lstatSync(join(isolated, 'skills')).isSymbolicLink(), true)
    assert.equal(
      lstatSync(join(isolated, 'config', 'mcp_config.json')).isSymbolicLink(),
      true,
    )
    assert.equal(existsSync(join(isolated, 'skills', 'demo-skill')), true)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('ensureBrowserHelperScript supports node-free POSIX .sh and Electron-compatible Windows .cmd', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-helper-'))
  try {
    // 1. POSIX helper runs cleanly via /bin/sh with NO node on PATH and preserves query amps
    const posixHelper = ensureBrowserHelperScript(join(workDir, 'posix'), { platform: 'darwin' })
    assert.equal(posixHelper.endsWith('.dsh-browser-helper.sh'), true)
    assert.equal(existsSync(posixHelper), true)
    const testUrl = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&scope=openid%20email'
    const out = execFileSync(posixHelper, [testUrl], {
      env: { PATH: '/bin:/usr/bin' },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    })
    assert.equal(out, '')
    // Capture stderr directly via /bin/sh redirection to verify exact marker output
    const stderrCaptured = execFileSync('/bin/sh', ['-c', '"$1" "$2" 2>&1', '--', posixHelper, testUrl], {
      env: { PATH: '/bin:/usr/bin' },
      encoding: 'utf8',
    })
    assert.equal(stderrCaptured.trim(), `[dsh-agy-auth-url] ${testUrl}`)

    // 2. Windows helper emits .cmd + .mjs with ELECTRON_RUN_AS_NODE=1 and percent escaping
    const winDir = join(workDir, 'win-100%')
    const winHelper = ensureBrowserHelperScript(winDir, {
      platform: 'win32',
      nodeExecutable: 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe',
    })
    assert.equal(winHelper.endsWith('.dsh-browser-helper.cmd'), true)
    assert.equal(existsSync(winHelper), true)
    const cmdText = readFileSync(winHelper, 'utf8')
    assert.match(cmdText, /set "ELECTRON_RUN_AS_NODE=1"/)
    assert.match(cmdText, /DeepSeek Harness\.exe/)
    assert.match(cmdText, /win-100%%/)
    assert.equal(existsSync(join(winDir, '.dsh-browser-helper.mjs')), true)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('AcpSessionStore merges disk state atomically across concurrent Desktop + CLI store instances', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-store-'))
  try {
    const desktopStore = new AcpSessionStore(workDir)
    const cliStore = new AcpSessionStore(workDir)
    assert.equal(desktopStore.get('dsh-1'), undefined)

    desktopStore.set('dsh-1', { acpSessionId: 'acp-desktop', cwd: '/proj-a', updatedAt: 100 })
    // CLI process immediately observes Desktop's write without restart
    assert.deepEqual(cliStore.get('dsh-1'), {
      acpSessionId: 'acp-desktop',
      cwd: '/proj-a',
      updatedAt: 100,
    })

    // CLI writes another session without clobbering Desktop's entry
    cliStore.set('dsh-2', { acpSessionId: 'acp-cli', cwd: '/proj-b', updatedAt: 200 })
    assert.deepEqual(desktopStore.get('dsh-1'), {
      acpSessionId: 'acp-desktop',
      cwd: '/proj-a',
      updatedAt: 100,
    })
    assert.deepEqual(desktopStore.get('dsh-2'), {
      acpSessionId: 'acp-cli',
      cwd: '/proj-b',
      updatedAt: 200,
    })

    // Desktop deletes dsh-1 while preserving dsh-2
    desktopStore.delete('dsh-1')
    assert.equal(cliStore.get('dsh-1'), undefined)
    assert.equal(cliStore.get('dsh-2')?.acpSessionId, 'acp-cli')
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('hasStoredAntigravityCredentials & clearStoredAntigravityCredentials scan nested auth files while sparing logs', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-agy-creds-'))
  try {
    const appDir = join(workDir, 'antigravity')
    const authSubdir = join(appDir, 'auth')
    const logSubdir = join(appDir, 'log')
    mkdirSync(authSubdir, { recursive: true })
    mkdirSync(logSubdir, { recursive: true })

    // Log file matching 'token' name must be ignored
    writeFileSync(join(logSubdir, 'token-debug.json'), '{}', 'utf8')
    assert.equal(hasStoredAntigravityCredentials(workDir, 'antigravity', 'oauth-personal'), false)

    writeFileSync(join(authSubdir, 'oauth_creds.json'), '{"token":"secret"}', 'utf8')
    assert.equal(hasStoredAntigravityCredentials(workDir, 'antigravity', 'oauth-personal'), true)

    clearStoredAntigravityCredentials(workDir, 'antigravity')
    assert.equal(hasStoredAntigravityCredentials(workDir, 'antigravity', 'oauth-personal'), false)
    assert.equal(existsSync(join(logSubdir, 'token-debug.json')), true)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})
