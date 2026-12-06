# dsh-plugin-antigravity

DeepSeek Harness (`dsh`) plugin that integrates Google Antigravity (`antigravity acp` / `agy acp`) natively using **T3 Code's architecture**: non-destructive per-turn dynamic routing (`路由分流`) + official `antigravity acp` stdio JSON-RPC subprocess + `LlmAdapter` model catalog.

**Verified compatibility**: Pure JS npm package (zero install scripts, zero native addons, <120 KB tarball) compatible with DSH `>=0.2.2-rc.1 <0.3.0` — tested end-to-end on `0.2.2-rc.1`, `0.2.2-rc.5` (Desktop stable), `0.2.3-alpha.3`, and `0.2.3-alpha.4` across Linux, macOS, and Windows.

> **DSH Go (HarmonyOS / mobile) note**: The package itself is 100% pure JS and installs cleanly from npm registry onto `>=0.2.2-rc.1` hosts without running any install scripts. However, Google Antigravity CLI (`antigravity acp`) only ships native binaries for Linux, macOS, and Windows (no HarmonyOS/mobile binary). On DSH Go, install and run `dsh-plugin-antigravity` on a connected PC/Mac/Linux host to use Antigravity models seamlessly from the phone app.

## Architecture

Unlike stateless HTTP LLM adapters, Google Antigravity CLI (`antigravity acp`) is a stateful agent runtime owning its OAuth credentials, built-in tools, system prompt, and execution loop. Extracting its OAuth token for external stateless requests is unsupported and risks account enforcement.

`dsh-plugin-antigravity` integrates natively and **non-destructively** inside DSH:

1. **Safe-Fallback Bundle Patch ([`cordis.patch.yml`](./cordis.patch.yml))**: Inserts `id: antigravity-agent-router` **without** disabling core `id: agent-loop`. If this plugin is disabled, unloaded, or ever fails to load, the host's built-in `agent-loop` stays 100% intact and functional.
2. **Non-Destructive Agent Router ([`src/router-factory.ts`](./src/router-factory.ts))**: Attaches an in-place `AgyAcpAgentController` to every already-live agent (`ctx.agents.list()`) and every newly created/resumed agent via `agent/created` (emitted serially inside `AgentLoop.initializeAgent`'s maintenance window before any turn runs). Unloading/disabling the plugin cleanly restores all original methods on live agents.
3. **Dynamic Per-Turn Routing ([`src/acp-agent-driver.ts`](./src/acp-agent-driver.ts))**: Inspects `agent.model.current()?.provider` on every `send` / `followup` / `steer`:
   - `provider !== config.providerId` (e.g. `deepseek`, OpenAI, Anthropic): forwards directly to native `ReactLoopAgent`.
   - `provider === config.providerId` (`antigravity`): lazily spawns `antigravity acp` for that agent, syncs `model` and `thought_level` via ACP `session/set_config_option`, carries across any messages added by other models in the same session (`<conversation_context_from_other_model>`), streams live `agent/assistant-stream` frames (`agent_thought_chunk`, `agent_message_chunk`, `tool_call`, `tool_call_update`), pairs `tool/call` + `tool/result` on the DSH `Session` log, and forwards `session/request_permission` through `ctx.approval`.
4. **Live Model Catalog ([`src/llm-catalog.ts`](./src/llm-catalog.ts))**: Registers `AntigravityLlmAdapter` on `ctx.llm` so `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, and any models dynamically returned by ACP `configOptions` appear natively in Desktop / Web UI / CLI model selectors and `session.selectModel()`.
5. **Isolated Auth, Auto-Install & Desktop/CLI Interop ([`src/installation.ts`](./src/installation.ts), [`src/auth.ts`](./src/auth.ts))**:
   - Supports Linux (`x64`/`arm64`), macOS (`arm64`/`x64`), and Windows (`x64`/`arm64`, direct `.exe` or archive) with SHA-512 verification into `$DSH_HOME/tools/antigravity-acp/<platform>/`.
   - Isolates `GEMINI_HOME` per `instanceId` (`$DSH_HOME/providers/antigravity/<sha256>`) with host credential & Electron runtime env keys stripped, optional `~/.gemini` customization sync (`skills/`, `AGENTS.md`, `GEMINI.md`, `config/mcp_config.json`), `AGY_ACP_FORCE_FILE_STORAGE=1`, cross-platform OAuth helper (`.sh` on POSIX without requiring system `node`, `.cmd` via `ELECTRON_RUN_AS_NODE=1` on Windows), atomic cross-process `dsh-acp-sessions.json` persistence, optional `CliAccounts` UI registration (`0.2.3+`), and `/antigravity` chat slash command (`status` / `login` / `logout`, works on all versions including Desktop `0.2.2-rc.5`).
   - **Desktop ↔ CLI/Web Interop**: Both DSH Desktop (`$DSH_HOME/profiles/desktop`) and DSH CLI/Web/Headless share `$DSH_HOME` tools, Google OAuth credentials, DSH sessions, and ACP session mappings automatically—sign in once and switch freely between Desktop and CLI/Web.

## Installation

> 完整的打包、上传、macOS / Windows 桌面端安装、Linux/CLI 部署以及 Desktop ↔ CLI 互通步骤请见 [DEPLOY.md](./DEPLOY.md)。

### 1. DSH Desktop (macOS / Windows — `0.2.2-rc.1+` & `0.2.3+`)

- **Recommended (UI)**: Open DSH Desktop → sidebar **Plugins (插件)** → **Add plugin (添加插件)** → **Install third-party plugin (安装第三方插件)**, and enter `dsh-plugin-antigravity` (from npm registry) or the `.tgz` tarball path. Click **Enable** (restarting Desktop is optional; live agents attach dynamically).
- **Desktop Bundled CLI**: In Desktop menu run **Manage dsh command… (管理 dsh 命令…)**, launch Desktop once to initialize `$DSH_HOME/profiles/desktop`, **fully quit Desktop**, then run:
  ```bash
  dsh plugin --profile desktop add dsh-plugin-antigravity
  # or local tarball:
  dsh plugin --profile desktop add /path/to/dsh-plugin-antigravity-0.2.1.tgz
  ```
  *(Note: npm-installed `dsh` cannot modify `--profile desktop`; always use Desktop's Plugins page or Desktop's bundled `dsh` command.)*

### 2. DSH CLI / Web / Headless / ACP (Linux / macOS / Windows)

```bash
dsh plugin --profile web add dsh-plugin-antigravity
dsh plugin --profile headless add dsh-plugin-antigravity
```

### 3. Sign in (Shared Across Desktop & CLI/Web)

- **All DSH versions (including Desktop `0.2.2-rc.5`)**: Type **`/antigravity login`** directly in any DSH chat box (automatically downloads the official Antigravity CLI if missing, opens your browser for Google OAuth, and saves credentials into `$DSH_HOME`). Check status anytime with `/antigravity status`, or sign out with `/antigravity logout`.
- **DSH `0.2.3-alpha.x+` UI**: You can also open sidebar **Plugins (插件)** → **`dsh-plugin-antigravity`** → click **Sign in with Google (登录 Google 账号)**.
- **Terminal fallback (macOS / Linux)**:
  ```bash
  # default instanceId ('default') hash = 37a8eec1ce19687d132fe29051dca629d164e2c4958ba141d5f4133a33f0688f
  GEMINI_HOME="$HOME/.dsh/providers/antigravity/37a8eec1ce19687d132fe29051dca629d164e2c4958ba141d5f4133a33f0688f" \
  AGY_ACP_FORCE_FILE_STORAGE=1 \
  SSH_CONNECTION="127.0.0.1 1 127.0.0.1 22" \
    antigravity acp --login \
      --gemini-dir "$HOME/.dsh/providers/antigravity/37a8eec1ce19687d132fe29051dca629d164e2c4958ba141d5f4133a33f0688f" \
      --app-data-dir antigravity
  ```

## Configuration

Available options under `config` for `id: antigravity-agent-router` in a profile's `cordis.yml` / patch:

| Option | Default | Description |
| --- | --- | --- |
| `providerId` | `'antigravity'` | Provider route ID registered with `ctx.llm` |
| `displayName` | `'Antigravity'` | Display name shown in DSH selectors |
| `instanceId` | `'default'` | Hashed for isolated `GEMINI_HOME` under `$DSH_HOME` |
| `binaryPath` | unset | Explicit path to `antigravity` / `agy` executable |
| `geminiDir` | unset | Explicit `GEMINI_HOME` directory override |
| `appDataDir` | `'antigravity'` | Passed to `antigravity acp --app-data-dir` |
| `autoDownload` | `true` | Auto-download official Antigravity CLI when missing |
| `linkUserSkills` | `true` | Symlink `~/.gemini` `skills`, `AGENTS.md`, `GEMINI.md`, `config/mcp_config.json` |
| `authMethod` | `'oauth-personal'` | `'oauth-personal' \| 'oauth-business' \| 'gemini-api-key' \| 'agent-platform'` |
| `apiKeyEnv` | unset | Env var holding `GEMINI_API_KEY` when `authMethod: 'gemini-api-key'` |
| `disableTelemetry` | `true` | Pass `--disable-telemetry` to `antigravity acp` |
| `defaultModel` | `'gemini-4-hydrogen'` | Initial default model before live ACP discovery |
| `systemPromptAppend` | unset | Extra prompt text appended via ACP `_meta.antigravity.systemPrompt.append` |

## Development

```bash
pnpm run build      # Compile TypeScript -> lib/
pnpm run typecheck  # Type-check without emit
pnpm test           # Run unit + mock-ACP E2E + hot-reload/fallback + binary smoke tests
```
