#!/usr/bin/env node
/**
 * Builds and packs the two dedicated release editions of Google Antigravity for DSH:
 *
 *   1. `dsh-plugin-antigravity-harmonyos` — Dedicated HarmonyOS DSH Go edition:
 *      100% pure-JS HTTPS Cloud Code transport, ZERO runtime npm dependencies (`"dependencies": {}`),
 *      no ACP SDK, no CLI binary downloader, minimal `inject = ['llm']`.
 *
 *   2. `dsh-plugin-antigravity-desktop` — Dedicated DSH Desktop edition:
 *      Native official Antigravity CLI (`antigravity acp`) for macOS/Windows/Linux with
 *      Plugins-page browser OAuth sign-in, built-in CLI version updater, and zero HarmonyOS HTTP code.
 *
 * Outputs into `dist/editions/`:
 *   - dsh-plugin-antigravity-harmonyos-<version>.tgz (+ .sha256)
 *   - dsh-plugin-antigravity-desktop-<version>.tgz (+ .sha256)
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = resolve(SCRIPT_DIR, '..')
const OUT_DIR = resolve(ROOT_DIR, 'dist', 'editions')
const STAGING_ROOT = resolve(ROOT_DIR, '.tmp-editions-build')
const TSC_BIN = resolve(
  ROOT_DIR,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'tsc.cmd' : 'tsc',
)

/**
 * Parse a `.tgz` archive in memory and return `{ name, content }[]` for all regular files.
 * @param {Buffer} tgzBytes
 */
export function readTarballEntries(tgzBytes) {
  const tar = gunzipSync(tgzBytes)
  const entries = []
  let offset = 0
  let pendingLongName = null

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    let allZero = true
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false
        break
      }
    }
    if (allZero) break

    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const fullName = pendingLongName ?? (prefix ? `${prefix}/${rawName}` : rawName)
    pendingLongName = null

    const sizeField = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim()
    const size = sizeField ? Number.parseInt(sizeField, 8) : 0
    const typeFlag = header[156]
    const dataStart = offset + 512
    const safeSize = Number.isFinite(size) && size > 0 ? size : 0
    const data = tar.subarray(dataStart, dataStart + safeSize)

    if (typeFlag === 0x4c /* 'L' GNU LongLink */) {
      pendingLongName = data.toString('utf8').replace(/\0.*$/, '')
    } else if (typeFlag === 0x30 /* '0' */ || typeFlag === 0x00) {
      entries.push({ name: fullName, bytes: Buffer.from(data) })
    }

    const dataBlocks = Math.ceil(safeSize / 512)
    offset = dataStart + dataBlocks * 512
  }
  return entries
}

function buildHarmonyOsReadme(version) {
  return `# dsh-plugin-antigravity-harmonyos (v${version})

鸿蒙 **DSH Go** 专用版 Google Antigravity 插件：

- **100% 纯 JS 直连 Google Antigravity Cloud Code HTTPS**，无需任何原生二进制
- **零外部 npm 运行时依赖**（\`"dependencies": {}\`），鸿蒙端安装轻量极速、不拉取 \`@agentclientprotocol/sdk\` / \`zod\`
- 自动隔离凭据目录（\`$DSH_HOME/providers/antigravity/<hash>\`），从旧版 \`dsh-plugin-antigravity\` 升级无需重新登录
- 支持动态模型与配额发现、固定档位思考预算处理、Pro/Ultra 自动锁定 \`daily-cloudcode-pa.googleapis.com\`、长对话 \`systemInstruction\` 兼容与 \`/antigravity probe\` 诊断

## 登录与使用

1. 在 DSH Go 中安装本插件后，在任意对话发送：
   \`\`\`
   /antigravity login
   \`\`\`
2. 点击返回的短链接（或复制代码块中的完整链接到浏览器打开）完成 Google 授权。
3. 浏览器跳转到 \`http://localhost:8085/callback?...\` 时，复制地址栏完整链接，回到对话发送：
   \`\`\`
   /antigravity login <回调链接>
   \`\`\`
4. 发送 \`/antigravity models\` 刷新模型与配额，随后在模型选择器中切换到 **Antigravity** 模型即可对话。

### 常用指令（输入 \`/\` 可直接在下拉栏搜索点选）

| 指令 | 说明 |
| --- | --- |
| \`/antigravity-status\` | 查看当前登录状态、账号与套餐 |
| \`/antigravity-login\` | 一键发起 Google OAuth 登录并立即输出授权链接 |
| \`/antigravity-code <回调链接或授权码>\` | 提交浏览器跳转后的回调链接或授权码完成登录 |
| \`/antigravity-models\` | 刷新实时可用模型列表与剩余配额 |
| \`/antigravity-probe\` | 连通性与 429 诊断 |
| \`/antigravity-logout\` | 清除本地 OAuth 凭据并退出登录 |
| \`/antigravity <子命令>\` | 兼容完整入口（\`status \\| login \\| models \\| probe \\| logout\`） |
`
}

function buildDesktopReadme(version) {
  return `# dsh-plugin-antigravity-desktop (v${version})

**DSH Desktop（macOS / Windows / Linux）** 专用版 Google Antigravity 插件：

- **原生接入官方 Antigravity CLI（\`antigravity acp\`）**，完整支持官方 ACP 会话、工具审批、本地技能同步与推理档位
- **插件管理页自助登录**：在 DSH Desktop「插件管理」页直接点击 **登录 Google 账号**，通过 ACP JSON-RPC \`authenticate\` 拉起系统浏览器并监听 localhost 回调（彻底修复旧版 \`antigravity acp --login\` 卡在 \`running\` 的问题）
- **内置 Antigravity CLI 版本检查与一键更新**：在插件管理页直接查看当前 CLI 版本与官方最新版本，一键点击 **更新 Antigravity CLI**（或执行 \`/antigravity update\`），无需手动下载替换
- 纯净桌面架构：不包含鸿蒙端 HTTP 兼容层及任何内嵌 OAuth 客户端密钥

## 登录与更新 CLI

### 方式一：在 DSH Desktop 插件管理页操作（推荐）
1. 打开 **DSH Desktop → 插件管理 → Google Antigravity（Desktop 桌面版）**。
2. 点击 **登录 Google 账号**：如尚未安装 CLI 将自动下载官方最新版，随后弹出系统浏览器完成 Google 授权，授权后页面自动切换为 **已连接**。
3. 页面同时展示当前 CLI 版本与官方最新版；有新版本时直接点击 **更新 CLI 到 vX.Y.Z** 即可一键升级并自动切换。

### 方式二：对话内斜杠指令（输入 \`/logout\`、\`/login\`、\`/status\`、\`/update\` 即可在下拉栏直接搜索点选）

| 指令 | 说明 |
| --- | --- |
| \`/antigravity-status\` | 检查 CLI 安装路径、当前/最新版本与真实 ACP 登录状态 |
| \`/antigravity-login\` | 1 秒内立即返回完整可点击 Google 授权链接并拉起浏览器（绝不卡死） |
| \`/antigravity-code <授权码或回调链接>\` | 提交手动模式或远端环境复制的授权码/回调链接完成登录 |
| \`/antigravity-logout\` | 调用官方 ACP \`logout\` 清除本地及系统钥匙串凭据（不破坏路由） |
| \`/antigravity-update\` | 检查并一键更新官方 Antigravity CLI 到最新版本 |
| \`/antigravity-models\` | 查看当前已发现的 Antigravity 模型 |
| \`/antigravity <子命令>\` | 兼容完整入口（\`status \\| login [--manual \\| --browser \\| <code/url>] \\| update \\| models \\| logout\`） |
`
}

function createEditionSpecs(rootPkg) {
  const version = rootPkg.version
  const engines = rootPkg.engines

  const harmonyPeerDeps = {
    '@deepseek-ai/cordis': '*',
    '@deepseek-ai/dsh-attachment': '*',
    '@deepseek-ai/dsh-cli-account': '*',
    '@deepseek-ai/dsh-commands': '*',
    '@deepseek-ai/dsh-home-paths': '*',
    '@deepseek-ai/dsh-llm': '*',
    '@deepseek-ai/schemastery': '*',
  }
  const harmonyPeerDepsMeta = {
    '@deepseek-ai/dsh-attachment': { optional: true },
    '@deepseek-ai/dsh-cli-account': { optional: true },
    '@deepseek-ai/dsh-commands': { optional: true },
  }

  return [
    {
      id: 'harmonyos',
      name: 'dsh-plugin-antigravity-harmonyos',
      entrySource: 'harmonyos.ts',
      sources: [
        'http-auth.ts',
        'http-client.ts',
        'http-schema.ts',
        'http-ui.ts',
        'llm-catalog.ts',
        'types.ts',
      ],
      packageJson: {
        name: 'dsh-plugin-antigravity-harmonyos',
        version,
        description:
          'DeepSeek Harness (DSH Go / HarmonyOS) dedicated pure-JS Google Antigravity plugin (zero runtime npm dependencies, zero CLI binary)',
        license: rootPkg.license ?? 'MIT',
        keywords: [
          'dsh',
          'deepseek-harness',
          'dsh-plugin',
          'antigravity',
          'harmonyos',
          'dsh-go',
          'gemini',
          'pure-js',
        ],
        publishConfig: { access: 'public' },
        type: 'module',
        main: 'lib/index.js',
        types: 'lib/types/index.d.ts',
        engines,
        exports: {
          '.': {
            types: './lib/types/index.d.ts',
            default: './lib/index.js',
          },
          './cordis.patch.yml': './cordis.patch.yml',
          './package.json': './package.json',
        },
        files: ['cordis.patch.yml', 'lib', 'src', 'README.md'],
        dsh: {
          bundle: {
            patch: './cordis.patch.yml',
          },
        },
        dependencies: {},
        peerDependencies: harmonyPeerDeps,
        peerDependenciesMeta: harmonyPeerDepsMeta,
      },
      cordisPatchYml: [
        '# DSH Go (HarmonyOS) dedicated Antigravity bundle patch:',
        '# Pure-JS HTTPS Cloud Code LLM adapter with zero runtime npm dependencies.',
        '',
        '- insert:',
        '    - id: antigravity-harmonyos',
        "      name: 'dsh-plugin-antigravity-harmonyos'",
        '      config:',
        '        providerId: antigravity',
        '        displayName: Antigravity',
        '        authMethod: oauth-personal',
        '',
      ].join('\n'),
      readme: buildHarmonyOsReadme(version),
      audit: (entries) => {
        const names = entries.map((e) => e.name)
        const pkgEntry = entries.find((e) => e.name === 'package/package.json')
        if (!pkgEntry) throw new Error('HarmonyOS tarball missing package/package.json')
        const pkg = JSON.parse(pkgEntry.bytes.toString('utf8'))
        if (pkg.name !== 'dsh-plugin-antigravity-harmonyos') {
          throw new Error(`Unexpected HarmonyOS package name: ${pkg.name}`)
        }
        if (Object.keys(pkg.dependencies ?? {}).length !== 0) {
          throw new Error(`HarmonyOS edition must have zero runtime dependencies, got: ${JSON.stringify(pkg.dependencies)}`)
        }
        if (pkg.scripts && Object.keys(pkg.scripts).length > 0) {
          throw new Error(`HarmonyOS edition must not declare lifecycle scripts: ${JSON.stringify(pkg.scripts)}`)
        }
        const forbiddenFiles = names.filter((n) =>
          /(?:acp-|installation|desktop-auth|router-factory)/.test(n),
        )
        if (forbiddenFiles.length > 0) {
          throw new Error(`HarmonyOS tarball leaked Desktop/ACP files: ${forbiddenFiles.join(', ')}`)
        }
        for (const entry of entries) {
          if (!entry.name.startsWith('package/lib/') || !entry.name.endsWith('.js')) continue
          const text = entry.bytes.toString('utf8')
          if (text.includes('@agentclientprotocol/sdk') || text.includes('node:child_process')) {
            throw new Error(`HarmonyOS runtime JS ${entry.name} references desktop-only module`)
          }
        }
      },
    },
    {
      id: 'desktop',
      name: 'dsh-plugin-antigravity-desktop',
      entrySource: 'desktop.ts',
      sources: [
        'acp-agent-driver.ts',
        'acp-client.ts',
        'acp-stream.ts',
        'desktop-auth.ts',
        'installation.ts',
        'llm-catalog.ts',
        'router-factory.ts',
        'types.ts',
      ],
      packageJson: {
        name: 'dsh-plugin-antigravity-desktop',
        version,
        description:
          'DeepSeek Harness (DSH Desktop) dedicated native Google Antigravity ACP plugin with Plugins-page browser sign-in and one-click CLI version updater',
        license: rootPkg.license ?? 'MIT',
        os: ['darwin', 'linux', 'win32'],
        keywords: [
          'dsh',
          'deepseek-harness',
          'dsh-plugin',
          'antigravity',
          'desktop',
          'acp',
          'gemini',
        ],
        publishConfig: { access: 'public' },
        type: 'module',
        main: 'lib/index.js',
        types: 'lib/types/index.d.ts',
        engines,
        exports: {
          '.': {
            types: './lib/types/index.d.ts',
            default: './lib/index.js',
          },
          './cordis.patch.yml': './cordis.patch.yml',
          './package.json': './package.json',
        },
        files: ['cordis.patch.yml', 'lib', 'src', 'README.md'],
        dsh: {
          bundle: {
            patch: './cordis.patch.yml',
          },
        },
        dependencies: rootPkg.dependencies,
        peerDependencies: rootPkg.peerDependencies,
        peerDependenciesMeta: rootPkg.peerDependenciesMeta,
      },
      cordisPatchYml: [
        '# DSH Desktop dedicated Antigravity bundle patch:',
        '# Native official Antigravity CLI (antigravity acp) with Plugins-page sign-in & CLI updater.',
        '',
        '- insert:',
        '    - id: antigravity-desktop',
        "      name: 'dsh-plugin-antigravity-desktop'",
        '      config:',
        '        providerId: antigravity',
        '        displayName: Antigravity',
        '        autoDownload: true',
        '        linkUserSkills: true',
        '        authMethod: oauth-personal',
        '',
      ].join('\n'),
      readme: buildDesktopReadme(version),
      audit: (entries) => {
        const names = entries.map((e) => e.name)
        const pkgEntry = entries.find((e) => e.name === 'package/package.json')
        if (!pkgEntry) throw new Error('Desktop tarball missing package/package.json')
        const pkg = JSON.parse(pkgEntry.bytes.toString('utf8'))
        if (pkg.name !== 'dsh-plugin-antigravity-desktop') {
          throw new Error(`Unexpected Desktop package name: ${pkg.name}`)
        }
        if (pkg.dependencies?.['@agentclientprotocol/sdk'] !== '1.4.0') {
          throw new Error(`Desktop edition missing @agentclientprotocol/sdk@1.4.0`)
        }
        if (pkg.scripts && Object.keys(pkg.scripts).length > 0) {
          throw new Error(`Desktop edition must not declare lifecycle scripts: ${JSON.stringify(pkg.scripts)}`)
        }
        const forbiddenFiles = names.filter((n) =>
          /(?:http-auth|http-client|http-schema|http-ui|harmonyos)/.test(n),
        )
        if (forbiddenFiles.length > 0) {
          throw new Error(`Desktop tarball leaked HarmonyOS HTTP files: ${forbiddenFiles.join(', ')}`)
        }
        for (const entry of entries) {
          const text = entry.bytes.toString('utf8')
          if (text.includes('GOCSPX-')) {
            throw new Error(`Desktop tarball ${entry.name} leaked embedded OAuth client secret`)
          }
        }
      },
    },
  ]
}

export function packAllEditions() {
  if (!existsSync(TSC_BIN)) {
    throw new Error(`TypeScript compiler not found at ${TSC_BIN}. Run pnpm install first.`)
  }
  const rootPkg = JSON.parse(readFileSync(resolve(ROOT_DIR, 'package.json'), 'utf8'))
  const rootTsconfig = JSON.parse(readFileSync(resolve(ROOT_DIR, 'tsconfig.json'), 'utf8'))
  const specs = createEditionSpecs(rootPkg)

  rmSync(OUT_DIR, { recursive: true, force: true })
  mkdirSync(OUT_DIR, { recursive: true })
  rmSync(STAGING_ROOT, { recursive: true, force: true })
  mkdirSync(STAGING_ROOT, { recursive: true })

  const outputs = []
  try {
    for (const spec of specs) {
      const stageDir = join(STAGING_ROOT, spec.id)
      const stageSrc = join(stageDir, 'src')
      mkdirSync(stageSrc, { recursive: true })

      for (const file of spec.sources) {
        copyFileSync(join(ROOT_DIR, 'src', file), join(stageSrc, file))
      }
      copyFileSync(join(ROOT_DIR, 'src', spec.entrySource), join(stageSrc, 'index.ts'))

      writeFileSync(join(stageDir, 'package.json'), JSON.stringify(spec.packageJson, null, 2) + '\n', 'utf8')
      writeFileSync(join(stageDir, 'cordis.patch.yml'), spec.cordisPatchYml, 'utf8')
      writeFileSync(join(stageDir, 'README.md'), spec.readme, 'utf8')

      const stageTsconfig = {
        compilerOptions: {
          ...rootTsconfig.compilerOptions,
          rootDir: 'src',
          outDir: 'lib',
          declarationDir: 'lib/types',
          baseUrl: '.',
        },
        include: ['src/**/*.ts'],
      }
      writeFileSync(join(stageDir, 'tsconfig.json'), JSON.stringify(stageTsconfig, null, 2) + '\n', 'utf8')

      execFileSync(TSC_BIN, ['-p', join(stageDir, 'tsconfig.json')], {
        cwd: stageDir,
        stdio: 'inherit',
      })

      const expectedFilename = `${spec.name}-${rootPkg.version}.tgz`
      const targetTgz = join(OUT_DIR, expectedFilename)
      rmSync(targetTgz, { force: true })

      execFileSync('npm', ['pack', '--pack-destination', OUT_DIR, '--silent'], {
        cwd: stageDir,
        stdio: 'pipe',
      })

      if (!existsSync(targetTgz)) {
        throw new Error(`Expected packed tarball not found at ${targetTgz}`)
      }

      const tgzBytes = readFileSync(targetTgz)
      const entries = readTarballEntries(tgzBytes)
      spec.audit(entries)

      const sha256 = createHash('sha256').update(tgzBytes).digest('hex')
      const sha256Path = `${targetTgz}.sha256`
      writeFileSync(sha256Path, `${sha256}  ${expectedFilename}\n`, 'utf8')

      outputs.push({
        id: spec.id,
        name: spec.name,
        version: rootPkg.version,
        tarballPath: targetTgz,
        sha256Path,
        sha256,
        size: tgzBytes.length,
        fileCount: entries.length,
      })
    }
  } finally {
    rmSync(STAGING_ROOT, { recursive: true, force: true })
  }

  return outputs
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const results = packAllEditions()
  for (const item of results) {
    console.log(
      `[pack-editions] OK ${item.name}@${item.version} -> ${item.tarballPath} (${item.size} bytes, ${item.fileCount} files, sha256=${item.sha256.slice(0, 12)}…)`,
    )
  }
}
