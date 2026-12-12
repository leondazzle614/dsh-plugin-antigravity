# dsh-plugin-antigravity

DeepSeek Harness (`dsh`) 的 Google Antigravity 插件仓库。从 `v0.4.0` 起同时提供**两个独立专用发行版**，分别面向鸿蒙 DSH Go 与 DSH Desktop 桌面端：

| 发行版 | 包名 / Release Tag | 运行方式 | 运行时依赖 | 适用平台 |
| --- | --- | --- | --- | --- |
| **鸿蒙 DSH Go 专用版** | `dsh-plugin-antigravity-harmonyos`<br>`v0.4.2-harmonyos` | 100% 纯 JS 直连 Google Cloud Code HTTPS，无需 CLI 二进制 | **0 依赖** (`"dependencies": {}`) | 鸿蒙 HarmonyOS DSH Go (`openharmony/arm64`) |
| **DSH Desktop 桌面专用版** | `dsh-plugin-antigravity-desktop`<br>`v0.4.2-desktop` | 官方原生 `antigravity acp` CLI + 插件管理页自助浏览器登录 + 一键 CLI 版本更新 | `@agentclientprotocol/sdk`, `zod` | macOS / Windows / Linux (DSH Desktop / CLI / Web) |

> 两个发行版均兼容 DSH `>=0.2.2-rc.1 <0.3.0`，零 `postinstall` 脚本、零原生 C++ addon。

---

## 1. DSH Desktop 桌面专用版 (`dsh-plugin-antigravity-desktop`)

面向 macOS / Windows / Linux 的 **DSH Desktop** 深度优化：

- **修复旧版登录一直 `running` 的问题**：旧版调用 `antigravity acp --login` 会阻塞等待终端 `stdin` 粘贴授权码导致卡死；现改为通过原生 **ACP JSON-RPC `initialize` → `authenticate`** 自动启动本机 localhost OAuth 回调服务并拉起系统浏览器，点击允许后立即完成并写入隔离凭据目录（支持超时与取消，不再永久卡住）。
- **插件管理页自助登录**：打开 **DSH Desktop → 插件管理（Plugins）→ Google Antigravity（Desktop 桌面版）**，直接点击 **登录 Google 账号** 即可弹出浏览器授权，同时页面也会显示 **打开登录页面** 与 **取消** 按钮。
- **插件管理页一键更新 Antigravity CLI**：卡片自动检查当前已安装版本与官方最新版本（如 `v1.5.25 → v1.5.29`），直接点击 **更新 CLI 到 vX.Y.Z**（或在聊天框发送 `/antigravity update`）即可下载、SHA-512 校验并原子切换至最新官方 CLI，同时自动重启旧 ACP 进程。
- **纯净桌面包**：不含鸿蒙纯 JS HTTP 代码与任何内嵌 OAuth 客户端密钥。

### 安装与使用（Desktop）

1. 从 GitHub Releases 的 **`v0.4.2-desktop`** 下载 `dsh-plugin-antigravity-desktop-0.4.2.tgz`。
2. 打开 DSH Desktop → 侧边栏 **插件（Plugins）** → **添加插件** → **安装第三方插件**，选择 `.tgz` 包（或自建 npm 源中的 `dsh-plugin-antigravity-desktop`）并启用。
3. 在同一插件管理页点击 **登录 Google 账号**，按浏览器提示完成授权；后续随时在同一页面点击 **更新 Antigravity CLI** 升级 CLI 版本。
4. 对话内输入 `/logout`、`/login`、`/status`、`/update` 可在下拉菜单一键点选 `/antigravity-logout`、`/antigravity-login`、`/antigravity-code`、`/antigravity-status`、`/antigravity-update`、`/antigravity-models`（且 `/antigravity-login` 1 秒内立即输出完整可点击授权链接，绝不卡死）。

---

## 2. 鸿蒙 DSH Go 专用版 (`dsh-plugin-antigravity-harmonyos`)

面向鸿蒙 **DSH Go**（`openharmony/arm64`）极致裁剪：

- **零外部 npm 运行时依赖**（`"dependencies": {}`），移除了 `@agentclientprotocol/sdk`、`zod` 及全部桌面 ACP/CLI 下载代码，包体小、安装极快。
- **零二进制纯 JS HTTPS 引擎**：内置 Google OAuth PKCE 登录、Token 自动刷新、动态模型与配额发现（`fetchAvailableModels`）、固定档位思考预算处理、Pro/Ultra 自动锁定 `daily-cloudcode-pa.googleapis.com`、长对话 `systemInstruction` 兼容以及 `/antigravity probe` 诊断。
- **凭据平滑继承**：沿用 `$DSH_HOME/providers/antigravity/<sha256(instanceId)>`，从旧版 `dsh-plugin-antigravity` 升级无需重新登录。

### 安装与使用（HarmonyOS DSH Go）

1. 从 GitHub Releases 的 **`v0.4.2-harmonyos`** 下载 `dsh-plugin-antigravity-harmonyos-0.4.2.tgz` 并安装启用。
2. 在任意对话发送 **`/antigravity-login`**（或 `/antigravity login`）获取 Google 授权链接。
3. 在系统浏览器中完成授权，Google 官方页面 (`https://antigravity.google/oauth-callback`) 会显示「将此代码粘贴到您的程序中以完成身份验证」及一串 **`4/0...`** 授权码，点击复制后回到对话发送：
   ```
   /antigravity-code <粘贴 4/0... 授权码>
   ```
   （或直接发送 `/antigravity <粘贴 4/0... 授权码>`，连同提示文字整段粘贴也能自动提取 `4/0...`！）
4. 发送 **`/antigravity-models`** 刷新实时模型与配额，在模型选择器中切换到 Antigravity 模型即可使用；随时可用 **`/antigravity-logout`** 退出登录。

---

## 本地构建、打包双版本与多包私服

```bash
pnpm run build          # 编译统一源码 -> lib/
pnpm run typecheck      # TypeScript 类型检查
pnpm run pack:editions  # 独立编译、审计并打包 HarmonyOS & Desktop 两个专用 .tgz -> dist/editions/
pnpm test               # 运行全部单测、双版本隔离与真实 Antigravity CLI 登录验证测试
```

如需通过内建轻量 npm registry 同时托管两个专用版：

```bash
node scripts/npm-registry-server.mjs --tarballs-dir dist/editions --port 4873
```

更详细的部署与运维说明请参见 [DEPLOY.md](./DEPLOY.md)。
