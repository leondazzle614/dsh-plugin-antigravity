# dsh-plugin-antigravity 部署、分发与原生 DSH 验证指南

本文档提供 `dsh-plugin-antigravity` (`v0.2.1`) 的**纯 JS 打包、npm registry 发布、离线分发、Antigravity CLI 准备、原生 `dsh`（含 `0.2.2-rc.1` ～ `0.2.2-rc.5` 桌面版与 `0.2.3-alpha.x`）接入与回归验证**命令。所有占位符均使用 `<...>` 标注，执行前请替换为实际环境值。

---

## 1. 环境前置条件与版本兼容矩阵

| 组件 | 最低要求 | 说明 |
| --- | --- | --- |
| Node.js | `>= 22.0.0` | 桌面端内置 Electron Node，无需系统 Node |
| pnpm | `>= 10.0.0` | 仅从源码编译时需要；桌面端直接安装时无需安装 |
| DeepSeek Harness (`dsh`) | `>= 0.2.2-rc.1 < 0.3.0` | 已全链路实测通过 `0.2.2-rc.1`、`0.2.2-rc.5`（桌面端 stable）、`0.2.3-alpha.3`、`0.2.3-alpha.4` |
| Antigravity CLI (`antigravity` / `agy`) | `>= 1.5.1` | 运行时按需下载（不走安装脚本），支持 Linux/macOS/Windows 共 6 平台；HarmonyOS/手机本机无官方二进制，请装在已连接的电脑主机上 |

> **非侵入安全机制（v0.2.0 起）**：`cordis.patch.yml` **不再禁用核心 `agent-loop`**。插件以非破坏方式挂接在实时 `Agent` 上；即使插件被禁用、卸载或加载失败，宿主 `agent-loop` 始终保持完整可用。

---

## 2. 本地构建与打包（打包端）

在插件根目录编译 TypeScript、校验类型并运行测试：

```bash
cd /home/leon/.t3/projects/sub2api/dsh-plugin-antigravity

# 安装插件直接依赖（不强行向外部源拉取 peerDependencies）
pnpm install --config.auto-install-peers=false

# 编译生成 lib/ 与 lib/types/ 并做全量类型检查
pnpm run build
pnpm run typecheck

# 运行单元测试与 Mock ACP E2E 测试
pnpm test
```

打成标准可传输安装包：

```bash
cd /home/leon/.t3/projects/sub2api/dsh-plugin-antigravity

# 方式 A：生成标准 npm tarball（.tgz，桌面端与 CLI 通装，推荐）
npm pack
sha256sum dsh-plugin-antigravity-0.2.1.tgz > dsh-plugin-antigravity-0.2.1.tgz.sha256

# 方式 B：生成源码部署压缩包 + SHA-256 校验文件
cd /home/leon/.t3/projects/sub2api
tar --exclude='dsh-plugin-antigravity/node_modules' \
    --exclude='dsh-plugin-antigravity/.git' \
    --exclude='dsh-plugin-antigravity/*.tgz' \
    -czf dsh-plugin-antigravity-0.2.1.tar.gz \
    dsh-plugin-antigravity
sha256sum dsh-plugin-antigravity-0.2.1.tar.gz > dsh-plugin-antigravity-0.2.1.tar.gz.sha256
```

### 2.5 无需 npm 账号：自建零依赖 npm Registry（支持 DSH Go / 桌面端 / CLI）

如果无法注册 `npmjs.org` 账号，但目标端（例如鸿蒙 DSH Go 本机引擎或内网机器）要求通过 **npm registry** 安装纯 JS 包，可以直接使用仓库内置的零依赖自建只读 registry 服务：

```bash
cd /home/leon/.t3/projects/sub2api/dsh-plugin-antigravity
node scripts/npm-registry-server.mjs --host 0.0.0.0 --port 4873
```

服务启动后会自动打印本机、局域网与热点地址（默认端口 `4873`）：
- **本机**：`http://127.0.0.1:4873/`
- **局域网 / 热点**：`http://<你的局域网IP>:4873/`
- **公网 HTTPS（可选）**：如通过 Nginx / Caddy / Cloudflare Tunnel 挂载到自有域名，可配合 `--public-url https://<DOMAIN>/npm --base-path /npm` 使用；服务也会自动识别 `X-Forwarded-Proto` / `X-Forwarded-Host` / `X-Forwarded-Prefix` 请求头。

工作原理：
1. 对 `dsh-plugin-antigravity` 直接返回标准 npm packument、版本清单与 `.tgz` 下载（含 SHA-1 / SHA-512 完整性校验，支持 `/-/ping` 与 `/-/v1/search`）。
2. 对运行时纯 JS 依赖（`@agentclientprotocol/sdk`、`zod` 等）自动代理至 `https://registry.npmmirror.com`（失败回退 `https://registry.npmjs.org`），并将依赖 `dist.tarball` 重写为同源地址 + 内存缓存。

使用自定义 registry 安装示例：

```bash
dsh plugin --profile headless add dsh-plugin-antigravity --registry=http://<你的IP>:4873/
dsh plugin --profile web add dsh-plugin-antigravity --registry=http://<你的IP>:4873/
```

> **提示（鸿蒙 DSH Go）**：在 DSH Go 的「第三方插件 / 自定义安装源」中填入自定义 registry 地址与包名 `dsh-plugin-antigravity`（版本 `0.2.1`）即可走注册表纯 JS 安装。需要运行原生 `antigravity acp` 时，请将插件安装到已连接的 macOS / Windows / Linux 电脑主机上。

---

## 3. 标准上传命令（发布端 -> 远端服务器 / 仓库）

### 3.1 `scp` 上传 `.tgz` 安装包与校验文件（推荐）

```bash
scp -P <SSH_PORT> \
  /home/leon/.t3/projects/sub2api/dsh-plugin-antigravity/dsh-plugin-antigravity-0.2.1.tgz \
  /home/leon/.t3/projects/sub2api/dsh-plugin-antigravity/dsh-plugin-antigravity-0.2.1.tgz.sha256 \
  <USER>@<HOST>:<REMOTE_BASE_DIR>/
```

### 3.2 `rsync` 增量同步源码目录

```bash
rsync -avz --delete \
  --exclude 'node_modules' \
  --exclude '.git' \
  --exclude '*.tgz' \
  /home/leon/.t3/projects/sub2api/dsh-plugin-antigravity/ \
  <USER>@<HOST>:<REMOTE_BASE_DIR>/dsh-plugin-antigravity/
```

---

## 4. 标准下载与准备命令（目标机器）

### 4.1 下载 `.tgz` 安装包并校验

```bash
mkdir -p <LOCAL_INSTALL_DIR> && cd <LOCAL_INSTALL_DIR>

scp -P <SSH_PORT> \
  <USER>@<HOST>:<REMOTE_BASE_DIR>/dsh-plugin-antigravity-0.2.1.tgz \
  <USER>@<HOST>:<REMOTE_BASE_DIR>/dsh-plugin-antigravity-0.2.1.tgz.sha256 \
  .
# 或使用 HTTP(S) 下载：
# curl -fL "<ARTIFACT_BASE_URL>/dsh-plugin-antigravity-0.2.1.tgz" -o dsh-plugin-antigravity-0.2.1.tgz
# curl -fL "<ARTIFACT_BASE_URL>/dsh-plugin-antigravity-0.2.1.tgz.sha256" -o dsh-plugin-antigravity-0.2.1.tgz.sha256

sha256sum -c dsh-plugin-antigravity-0.2.1.tgz.sha256
```

### 4.2 源码部署时编译（仅使用源码目录安装时执行）

```bash
cd <LOCAL_INSTALL_DIR>/dsh-plugin-antigravity
pnpm install --config.auto-install-peers=false
pnpm run build
```

### 4.3 离线预置官方 Google Antigravity CLI（可选；默认 `autoDownload: true` 会自动安装）

官方自动更新清单基地址：`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests`

支持的平台标识（Desktop 与 CLI 共用 `$DSH_HOME/tools/antigravity-acp/<platform>/`）：
- Linux x86_64：`linux_amd64` (`.tar.gz`) -> `<DSH_HOME>/tools/antigravity-acp/linux-x64/versions/<VERSION>/antigravity`
- Linux ARM64：`linux_arm64` (`.tar.gz`) -> `<DSH_HOME>/tools/antigravity-acp/linux-arm64/versions/<VERSION>/antigravity`
- macOS Apple Silicon：`darwin_arm64` (`.tar.gz`) -> `<DSH_HOME>/tools/antigravity-acp/darwin-arm64/versions/<VERSION>/antigravity`
- macOS Intel：`darwin_amd64` (`.tar.gz`) -> `<DSH_HOME>/tools/antigravity-acp/darwin-x64/versions/<VERSION>/antigravity`
- Windows x64：`windows_amd64` (裸 `.exe`) -> `<DSH_HOME>/tools/antigravity-acp/win32-x64/versions/<VERSION>/agy.exe`
- Windows ARM64：`windows_arm64` (裸 `.exe`) -> `<DSH_HOME>/tools/antigravity-acp/win32-arm64/versions/<VERSION>/agy.exe`

Linux / macOS 离线预置示例（macOS 请将 `linux_amd64` / `linux-x64` 替换为 `darwin_arm64` / `darwin-arm64` 或 `darwin_amd64` / `darwin-x64`）：

```bash
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
MANIFEST_JSON="$(curl -fsSL https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json)"
AGY_VERSION="$(node -e 'const m=JSON.parse(process.argv[1]);process.stdout.write(m.version)' "$MANIFEST_JSON")"
AGY_URL="$(node -e 'const m=JSON.parse(process.argv[1]);process.stdout.write(m.url)' "$MANIFEST_JSON")"
AGY_SHA512="$(node -e 'const m=JSON.parse(process.argv[1]);process.stdout.write(m.sha512)' "$MANIFEST_JSON")"

INSTALL_DIR="$DSH_HOME_DIR/tools/antigravity-acp/linux-x64"
mkdir -p "$INSTALL_DIR/versions/$AGY_VERSION" /tmp/agy-dl

curl -fL "$AGY_URL" -o /tmp/agy-dl/cli.tar.gz
echo "$AGY_SHA512  /tmp/agy-dl/cli.tar.gz" | sha512sum -c -
tar -xzf /tmp/agy-dl/cli.tar.gz -C "$INSTALL_DIR/versions/$AGY_VERSION"
chmod +x "$INSTALL_DIR/versions/$AGY_VERSION/antigravity"
printf '%s\n' "$AGY_VERSION" > "$INSTALL_DIR/current-version"
ln -sfn "$INSTALL_DIR/versions/$AGY_VERSION" "$INSTALL_DIR/current"
rm -rf /tmp/agy-dl

"$INSTALL_DIR/current/antigravity" --version
```

Windows PowerShell 离线预置示例（ARM64 将 `windows_amd64` / `win32-x64` 换为 `windows_arm64` / `win32-arm64`）：

```powershell
$DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME ".dsh" }
$Manifest = Invoke-RestMethod "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json"
$InstallDir = Join-Path $DshHome "tools\antigravity-acp\win32-x64"
$VersionDir = Join-Path $InstallDir "versions\$($Manifest.version)"
New-Item -ItemType Directory -Force -Path $VersionDir | Out-Null

$ExePath = Join-Path $VersionDir "agy.exe"
Invoke-WebRequest -Uri $Manifest.url -OutFile $ExePath
$ActualHash = (Get-FileHash -Path $ExePath -Algorithm SHA512).Hash.ToLowerInvariant()
if ($ActualHash -ne $Manifest.sha512.ToLowerInvariant()) { throw "SHA-512 mismatch" }

Set-Content -Path (Join-Path $InstallDir "current-version") -Value $Manifest.version -NoNewline
& $ExePath --version
```

---

## 5. 接入 DSH 桌面端与 CLI/Web Profile（双端互通）

### 5.1 桌面端 ↔ CLI/Web 共享互通说明

DSH 桌面端（`$DSH_HOME/profiles/desktop`）与 CLI/Web/Headless（`$DSH_HOME/profiles/<web|headless|acp>`）各自维护独立的插件依赖目录，但**共享同一个 `$DSH_HOME`（默认 `~/.dsh`）数据根**：
- **共享 Antigravity CLI 二进制**：`$DSH_HOME/tools/antigravity-acp/<platform>/`
- **共享隔离 Google OAuth 凭据**：`$DSH_HOME/providers/antigravity/<sha256(instanceId)>/`
- **共享会话与 ACP 映射**：DSH 会话日志与原子写入的 `dsh-acp-sessions.json` 在双端间实时互通。

### 5.2 接入 DSH 桌面端（macOS / Windows — 兼容 `0.2.2-rc.5` 与 `0.2.3+`）

> ⚠️ **注意**：不可使用 npm 全局安装的 `dsh` 去执行 `dsh plugin --profile desktop`（CLI 会拒绝修改由 Electron 管理的 `desktop` profile）。请使用以下两种方式之一：

#### 方式 A：通过桌面端图形界面安装（推荐，无需系统 Node.js / pnpm）

1. 将 `dsh-plugin-antigravity-0.2.1.tgz` 放到本机固定目录（例如 `C:\dsh\dsh-plugin-antigravity-0.2.1.tgz` 或 `/Users/<you>/dsh-plugin-antigravity-0.2.1.tgz`）。
2. 打开 DSH 桌面端 → 左侧边栏 **插件（Plugins）** → 点击 **添加插件 → 安装第三方插件**。
3. 输入上述 `.tgz` 文件完整绝对路径并安装，点击 **启用**。
   *(v0.2.0 采用非侵入热挂接机制，启用后即可生效；如从旧版 0.1.0 升级，建议卸载 0.1.0 后重启一次桌面端以清理旧补丁。)*

#### 方式 B：通过桌面端自带的 `dsh` 终端命令安装

1. 打开 DSH 桌面端一次以初始化 `$DSH_HOME/profiles/desktop`，在应用菜单点击 **管理 dsh 命令…** 注册桌面版内置 `dsh`。
2. **完全退出 DSH 桌面端**（Windows 需从系统托盘退出，macOS 需 `⌘Q` 退出）。
3. 在终端执行：
   ```bash
   dsh plugin --profile desktop add <LOCAL_INSTALL_DIR>/dsh-plugin-antigravity-0.2.1.tgz
   ```
4. 重新打开 DSH 桌面端即可生效。

### 5.3 接入原生 DSH CLI Profile（Web / Headless / ACP / SDK）

```bash
dsh plugin --profile web add <LOCAL_INSTALL_DIR>/dsh-plugin-antigravity-0.2.1.tgz
dsh plugin --profile headless add <LOCAL_INSTALL_DIR>/dsh-plugin-antigravity-0.2.1.tgz
dsh plugin --profile acp add <LOCAL_INSTALL_DIR>/dsh-plugin-antigravity-0.2.1.tgz
```

### 验证原生 DSH 配置树与 Schema

```bash
# 确认核心 agent-loop 保持启用，且 antigravity-agent-router 已注入
dsh --profile headless --dump-config | grep -n -C 4 "agent-loop\|antigravity-agent-router"

# 确认插件 Schema 编译状态为 "schema"（无插件加载错误）
dsh --profile headless --dump-config-schema | grep -n -C 4 "antigravity-agent-router"
```

---

## 6. Antigravity 登录与认证配置（一次登录，全端互通）

插件默认以独立隔离目录 `$DSH_HOME/providers/antigravity/<sha256(instanceId)>` 保存凭据，`instanceId: 'default'` 对应的 SHA-256 为 `37a8eec1ce19687d132fe29051dca629d164e2c4958ba141d5f4133a33f0688f`。

### 方式 A：聊天框斜杠命令登录（全版本通用，**推荐用于桌面版 `0.2.2-rc.5`**）

在 DSH 桌面端或 Web 端任意会话输入框中直接发送：
- `/antigravity login`：若未安装 CLI 将自动按平台下载官方二进制并做 SHA-512 校验，随后自动弹出系统浏览器完成 Google OAuth 登录；
- `/antigravity status`：查看 CLI 安装路径、隔离 `GEMINI_HOME` 与当前登录状态；
- `/antigravity logout`：清除本地隔离凭据。

### 方式 B：DSH `0.2.3+` 插件账号卡片登录

在 DSH `0.2.3-alpha.x` 及以上版本的桌面端或 `dsh web` 中，打开左侧边栏 **插件（Plugins）** → **`dsh-plugin-antigravity`** 详情页，点击 **登录 Google 账号（Sign in with Google）** 即可完成授权。

### 方式 C：命令行手动 OAuth 登录

macOS / Linux：

```bash
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
ISOLATED_GEMINI_HOME="$DSH_HOME_DIR/providers/antigravity/37a8eec1ce19687d132fe29051dca629d164e2c4958ba141d5f4133a33f0688f"
# macOS Apple Silicon 请将 linux-x64 换为 darwin-arm64；macOS Intel 换为 darwin-x64
AGY_BIN="${AGY_PATH:-$DSH_HOME_DIR/tools/antigravity-acp/linux-x64/current/antigravity}"

mkdir -p "$ISOLATED_GEMINI_HOME"
GEMINI_HOME="$ISOLATED_GEMINI_HOME" \
AGY_ACP_FORCE_FILE_STORAGE=1 \
SSH_CONNECTION="${SSH_CONNECTION:-127.0.0.1 1 127.0.0.1 22}" \
  "$AGY_BIN" acp --login \
    --gemini-dir "$ISOLATED_GEMINI_HOME" \
    --app-data-dir antigravity
```

Windows PowerShell：

```powershell
$DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME ".dsh" }
$IsolatedDir = Join-Path $DshHome "providers\antigravity\37a8eec1ce19687d132fe29051dca629d164e2c4958ba141d5f4133a33f0688f"
$AgyBin = Join-Path $DshHome "tools\antigravity-acp\win32-x64\versions\$(Get-Content (Join-Path $DshHome 'tools\antigravity-acp\win32-x64\current-version'))\agy.exe"
New-Item -ItemType Directory -Force -Path $IsolatedDir | Out-Null

$env:GEMINI_HOME = $IsolatedDir
$env:AGY_ACP_FORCE_FILE_STORAGE = "1"
$env:SSH_CONNECTION = "127.0.0.1 1 127.0.0.1 22"
& $AgyBin acp --login --gemini-dir $IsolatedDir --app-data-dir antigravity
```

### 方式 D：Gemini API Key（无浏览器环境）

1. 在环境中导出凭据：`export GEMINI_API_KEY="<YOUR_API_KEY>"`
2. 在 profile 补丁中配置 `authMethod: gemini-api-key`：

```yaml
- id: antigravity-agent-router
  config:
    authMethod: gemini-api-key
    apiKeyEnv: GEMINI_API_KEY
```

---

## 7. 原生 DSH 运行与验证命令

### 7.1 单次 Headless 测试

创建临时验证补丁 `antigravity-default.patch.yml`：

```yaml
- id: agent-default-model
  config:
    provider: antigravity
    model: gemini-4-hydrogen
```

运行原生 `dsh headless`：

```bash
dsh headless --patch ./antigravity-default.patch.yml "你好，请汇报你当前的模型能力与工具环境"
```

### 7.2 启动 Web UI 验证模型切换与混用路由

```bash
dsh web
```

在浏览器打开 Web UI 后：
1. 新建会话，确认默认模型（如 DeepSeek）可正常回复。
2. 在页面模型下拉框切换为 **Antigravity -> Gemini 4 Hydrogen**（或 Neon / Carbon）继续追问，会话会保留先前历史并路由至 `antigravity acp`。
3. 如需切换回 DeepSeek，在同一个会话模型下拉框切回即可，历史与轮次编号自动衔接。

---

## 8. 卸载与回滚

因插件未禁用核心 `agent-loop`，卸载后即可直接恢复纯净宿主行为：

```bash
# CLI / Web / Headless
dsh plugin --profile <PROFILE> remove dsh-plugin-antigravity

# 桌面端：插件页面点击卸载，或完全退出桌面端后使用桌面自带 dsh 执行
dsh plugin --profile desktop remove dsh-plugin-antigravity
```
