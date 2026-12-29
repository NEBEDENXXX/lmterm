<div align="center">

# LM Terminal

**Your local models, one terminal away.**

A keyboard-first TUI and scriptable CLI for [LM Studio](https://lmstudio.ai) and llmster. Chat with local models, manage loads and downloads, keep sessions organized, and watch your hardware — without leaving the terminal.

[![CI](https://img.shields.io/badge/CI-GitHub%20Actions-2088FF?style=flat-square&logo=githubactions&logoColor=white)](https://github.com/NEBEDENXXX/lmterm/actions/workflows/ci.yml)
[![Release](https://img.shields.io/badge/release-v0.1.0-d78b9a?style=flat-square)](https://github.com/NEBEDENXXX/lmterm/releases/latest)
[![License](https://img.shields.io/badge/license-MIT-d78b9a?style=flat-square)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%E2%89%A526-5fa04e?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![Platform](https://img.shields.io/badge/platform-Linux-d78b9a?style=flat-square&logo=linux&logoColor=white)](#install)

<p>
  <a href="#roadmap">Roadmap</a> ·
  <a href="#install">Install</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#commands">Commands</a> ·
  <a href="#tui">TUI</a> ·
  <a href="#configuration-and-data-locations">Configuration</a> ·
  <a href="#contact">Contact</a>
</p>

</div>

## Demo

<p align="center">
  <a href="docs/media/demo.mp4"><img src="docs/media/demo-chat.gif" alt="LM Terminal streaming a reply in the Rosewood theme" width="900"></a>
</p>

<p align="center">
  <sub>GIF previews are silent. <a href="docs/media/demo.mp4"><b>Watch the 26-second demo (MP4)</b></a>.</sub>
</p>

<p align="center">
  <a href="docs/media/demo-palette.gif"><img src="docs/media/demo-palette.gif" alt="Slash command palette with a centered selection and fading rows" width="410"></a>
  &nbsp;
  <a href="docs/media/demo-models.gif"><img src="docs/media/demo-models.gif" alt="Model picker in LM Terminal" width="410"></a>
</p>

<p align="center">
  <sub>Slash command palette (left) and model picker (right). Click a preview to open the full-size GIF.</sub>
</p>

## Highlights

- **Adaptive TUI** (`lmterm`): chat sidebar, right panel with six tabs (models, prompt, presets, MCP, skills, system), Markdown transcript with code highlighting, streaming reasoning and tool calls, attachments, and an input/status/model bar. Built-in `rosewood` and `graphite` themes, custom themes, mouse support, and layouts verified down to 38×12.
- **Stateful chat**: uses LM Studio's Native REST API v1 (`/api/v1/chat` with `store: true` and `previous_response_id`). When a stored chain is unavailable, it falls back to the full transcript through `/v1/chat/completions` and marks the turn as a fallback.
- **Models**: list, inspect, load with supported options, unload, download and track jobs. GPU offload is applied through the official `lms` CLI because the REST API has no offload field.
- **Sessions, folders and presets**: SQLite-backed history with search, pinning, folders, branching, Markdown export, rename, and delete with confirmation; reusable presets with JSON export/import.
- **MCP and skills**: discovers LM Studio MCP plugins from `mcp.json` (read-only), manages per-chat ephemeral remote MCP servers, and opts local skills in per session. Header secrets are stored as environment variable names and resolved only at request time.
- **Monitoring and diagnostics**: `doctor`, `server status/start/stop`, hardware monitor, and server logs with secret redaction.
- **Safe defaults**: no telemetry, no secrets in output or logs, private file modes (0600/0700), explicit `--yes` confirmation for destructive commands in non-interactive sessions, and `--token-stdin` for passing tokens without shell history.

## Roadmap

- [x] **v0.1.0 — Linux release**: TUI, CLI, stateful chat, model management, presets, MCP, skills, attachments and monitoring.
- [ ] **Next — Windows release**: validate the Windows build and publish `lmterm` for Windows alongside Linux.
- [ ] **Later — feedback and polish**: fix rough edges and expand the docs based on real-world use.

## Requirements

- Linux with Node.js 26 or newer (uses built-in `fetch`, `node:sqlite`, `node:test` and experimental FFI for OpenTUI).
- LM Studio 0.4.0+ with the Local Server enabled and the Native REST API v1 reachable at `http://localhost:1234` (configurable).
- A modern UTF-8 terminal with mouse support: kitty, alacritty, GNOME Terminal, Konsole, foot or tmux.
- Optional: the official `lms` CLI (normally `~/.lmstudio/bin/lms`) for `server start/stop`, `models load --gpu`, and live log streaming via `lmterm logs --source`.

## Install

### Linux (release tarball)

The current release ships the Linux build `lmterm-0.1.0-linux.tgz`:

```sh
VERSION=0.1.0
curl -fLO "https://github.com/NEBEDENXXX/lmterm/releases/download/v$VERSION/lmterm-$VERSION-linux.tgz"
npm_config_prefix="$HOME/.local" npm install -g "./lmterm-$VERSION-linux.tgz"
lmterm --version
```

This installs a user-local `lmterm` command into `~/.local/bin` without requiring `sudo`. Make sure `~/.local/bin` is on `PATH` (open a new terminal afterward if needed). Release assets, including `SHA256SUMS.txt`, are on the [Releases](https://github.com/NEBEDENXXX/lmterm/releases) page.

### From source (Linux)

```sh
git clone https://github.com/NEBEDENXXX/lmterm.git
cd lmterm
npm ci
npm run build
npm_config_prefix="$HOME/.local" npm link
lmterm --version
```

The `lmterm` executable is `dist/cli.js`.

<details>
<summary><b>Windows (source build, not part of the current release)</b></summary>

Windows packaging is planned separately and is not included in the current release. The source can still be built with Node.js 26 x64 from PowerShell or Windows Terminal:

```powershell
npm ci
npm run build
npm link
lmterm --version
```

`npm link` creates the `lmterm.cmd` shim in npm's global prefix (usually `%APPDATA%\npm`); make sure that directory is on `PATH`. Run the TUI inside Windows Terminal so ANSI colors, the alternate screen, mouse events and resize work correctly. The default `lms` lookup also appends `.exe`; if the CLI lives elsewhere, set `lmsBinary` in the config or `LMTERM_LMS_BIN`.

</details>

## Quick start

For the project checkout and a step-by-step guide in Russian, see [Простая инструкция](docs/quick-start-for-beginners.md). After installing, start the API server with `lmterm server start` (or `~/.lmstudio/bin/lms server start`) and open the TUI with `lmterm` or `lmterm start`.

```sh
lmterm                                   # open the TUI (interactive terminal required)
lmterm doctor                            # check config, API compatibility, auth, lms and permissions
lmterm models list                       # list models known to LM Studio
lmterm models load "Qwen3 8B" --context-length 8192
lmterm chat -m "Qwen3 8B" "Explain SSE in two sentences"
echo "Summarize this text" | lmterm chat # piped prompt, one-shot
lmterm history list
lmterm monitor --count 4
```

All commands accept the global options `--endpoint <url>`, `--json`, `--no-color` and `--token-stdin`. Global options can be placed before or after the subcommand.

## Commands

| Command | Purpose |
| --- | --- |
| `lmterm` / `lmterm tui` / `lmterm start` | Open the full-screen TUI (default command). |
| `lmterm chat [prompt...]` | One-shot prompt, piped stdin, or interactive chat with `--session`, `-m/--model`, `--preset`, `--system`, `--title`, `--quiet` and generation flags (`--temperature`, `--top-p`, `--top-k`, `--min-p`, `--repeat-penalty`, `--max-output-tokens`, `--context-length`, `--reasoning`). |
| `lmterm models list [--loaded] [--type <type>]` | List models with size, quantization, context and loaded instances. |
| `lmterm models loaded` | List loaded instances and their configuration. |
| `lmterm models info <model>` | Show full metadata and supported load options. |
| `lmterm models load <model> [options]` | Load via REST (`--context-length`, `--eval-batch-size`, `--flash-attention`, `--kv-cache-gpu`, `--num-experts`, `--no-echo-config`, `--parallel`, `--ttl`) or via the `lms` CLI (`--gpu <ratio\|max\|off>`). |
| `lmterm models unload [<model>] [--all]` | Unload a model/instance or everything loaded. |
| `lmterm models download <model> [--quantization <q>] [--no-wait]` | Download from the LM Studio catalog or a Hugging Face URL. |
| `lmterm models status [job]` | Show a live download job or recent job history. |
| `lmterm history list\|show\|search\|export\|rename\|delete` | Browse, inspect, search, export as Markdown, rename or delete sessions. |
| `lmterm presets list\|show\|create\|update\|delete\|export\|import\|apply` | Manage reusable presets; import/export uses the `lmterm-presets` v1 JSON format. |
| `lmterm mcp list\|add\|remove\|enable\|disable\|session\|policy` | Inspect LM Studio MCP plugins, manage ephemeral servers and per-session opt-in. |
| `lmterm server status\|start\|stop` | Check API health and manage the LM Studio server through `lms`. |
| `lmterm config list\|get\|set\|path\|init\|set-api-token-stdin\|clear-api-token` | Read and validate configuration, show file locations, manage the stored token. |
| `lmterm doctor [--json]` | Diagnose Node, terminal, config, credentials, auth, API, models, `lms`, MCP, logs and hardware. |
| `lmterm logs [-n <lines>] [-f] [--file <path>] [--list] [--source model\|server\|runtime]` | Show, follow, list or stream LM Studio server logs with secrets redacted. |
| `lmterm monitor [--interval <ms>] [--count <n>] [--watch]` | Print CPU, memory, GPU/VRAM and process RSS snapshots. |

`--json` prints machine-readable output. Successful commands use `{ "ok": true, ... }` with command-specific fields; failures use `{ "ok": false, "error": { "code", "message", ... } }`. The `chat` command's per-turn JSON also includes `sessionId`, `text`, `reasoning`, `toolCalls`, `output`, `stats`, `responseId` and `fallback`.

## TUI

Run `lmterm` in an interactive terminal. The TUI re-executes itself with `--experimental-ffi` when needed for OpenTUI. The layout is adaptive: the header hides buttons by priority (`menu`, `+ new`, `models`, `chats`, `settings`), the chat sidebar footer collapses from words to icons to just `+ ‹ ›`, the right panel width is clamped to the terminal, attachment chips collapse into `+N`, and modal lists fit the available height. Session titles, status lines and tab labels truncate instead of wrapping, so the interface stays usable in small windows (covered by tests at 90×28, 52×16 and 38×12).

### Shortcuts

Only three global shortcuts exist; everything else is a slash command, the header `menu` button, or a panel/slash-palette key.

| Key | Action |
| --- | --- |
| `Enter` | Send the message (in the input), open the selected chat/model, or activate the selected panel row. |
| `Shift+Enter` | Insert a newline in the input. |
| `Tab` / `Shift+Tab` | Cycle focus: input → transcript → chat sidebar → right panel. |
| `↑` / `↓` | Move in the focused panel, transcript or list; on an empty input, edit your last message. In the slash palette: pick a command. |
| `←` / `→` | Switch right panel tabs (models, prompt, presets, MCP, skills, system) when the panel is focused. |
| `PgUp` / `PgDn` | Scroll the transcript; in the slash palette, move by a page. |
| `Ctrl+N` | New chat. |
| `Ctrl+K` | Search chats by title and message text. |
| `F1` | Help modal with every key, panel and slash command overview. |
| `Esc` | Close the panel or modal, cancel generation, leave edit mode, or return focus to the input. |
| `Ctrl+C` | Cancel an in-flight generation; press twice within 2 seconds to quit. |

The three global bindings are configurable through `tui.keybindings.newSession`, `tui.keybindings.searchChats` and `tui.keybindings.help` (also editable in `/settings` → Keyboard shortcuts). Key labels in the status line, help modal and buttons follow the configured bindings.

### Panels and lists

- **Chat sidebar**: `↑`/`↓` selects a chat or folder, `Enter` opens it or folds the folder. Folder, move, pin, rename, delete, new-chat and width actions are available from the sidebar footer buttons, the mouse, the message/chat action menus and slash commands (`/folder`, `/move`, `/pin`, `/rename`, `/delete`, `/sort`). When the sidebar is focused, rows fade with distance from the selected chat.
- **Right panel**: the tab bar shows `‹ active-tab n/6 ›`; `←`/`→` (or clicking `‹`/`›`) cycles tabs. Inside a tab, `↑`/`↓` moves and `Enter` opens, applies or toggles the highlighted row. `Tab` leaves the panel and returns to the input, `Esc` closes it. In the system tab the arrows scroll the monitor. The models tab also supports `Enter` to assign a model; `/models` opens the full model manager.
- **Slash command palette**: typing `/` lists every matching command, one per line with a description and a `n/total` counter. The selected row stays centered like a drum, the list wraps at both ends, and rows fade with distance from the selection. Use `↑`/`↓`, `PgUp`/`PgDn`, `Home`/`End`, the mouse wheel, `Tab` to complete, `Enter` to run and `Esc` to close. On narrow windows descriptions are hidden and only command names remain.
- **Modal lists** (chat search, command palette from the header `menu`, model picker, model manager, settings, themes, presets, skills, MCP, folders): `↑`/`↓`, `PgUp`/`PgDn`, `Home`/`End` move with wrap-around, `Enter` selects, `Esc` closes; rows are spaced out, the selected row is a full-width inverse bar centered in the list, and the rest fade toward the background. Click any row with the mouse. The list height shrinks to fit the terminal. Some modals also accept single-letter actions shown in their footer, for example `d` download and `r` refresh in the model manager, `n`/`u`/`d`/`e`/`i` in presets, `n`/`e`/`d` in skills.

Loading a model shows a single page with all supported load options, asks for confirmation, and only offers options the model supports; GPU offload is applied through the official `lms` CLI. `CPU Thread Pool Size` is shown for reference because LM Studio's REST API and `lms` do not expose it.

### Slash commands

Type `/` in the chat input to open the palette. Use `↑`/`↓` (or `PgUp`/`PgDn`, `Home`/`End`, mouse wheel) to select, `Tab` to complete, `Enter` to run a command, and `Esc` to close. Writing `//text` sends a message beginning with a literal `/` instead of invoking a command.

Commands: `/help`, `/new`, `/model [name]`, `/models`, `/load [model]`, `/unload [model]`, `/download <model>`, `/downloads`, `/hf [query]`, `/preset [name]`, `/params`, `/param <name> [value]`, `/system [prompt]`, `/reasoning <off|on|low|medium|high|default>`, `/status`, `/server status|start|stop`, `/refresh`, `/settings`, `/sidebar`, `/sessions [query]`, `/search [query]`, `/rename [title]`, `/delete [session]`, `/export [path]`, `/copy`, `/attach [path]`, `/detach`, `/message`, `/thinking [n]`, `/branch [n]`, `/palette`, `/folder [name]`, `/move [folder]`, `/pin`, `/sort [updated|created|title]`, `/skills`, `/mcp`, `/quit`. `/server start` and `/server stop` call the official `lms` CLI.

## Configuration and data locations

Directories follow XDG conventions and can be overridden with environment variables:

| Purpose | Default (Linux) | Override |
| --- | --- | --- |
| Config and credentials | `~/.config/lmterm/` | `LMTERM_CONFIG_DIR` |
| SQLite history | `~/.local/share/lmterm/` | `LMTERM_DATA_DIR` |
| State | `~/.local/state/lmterm/` | `LMTERM_STATE_DIR` |
| Cache | `~/.cache/lmterm/` | `LMTERM_CACHE_DIR` |
| LM Studio home | `~/.lmstudio` (or pointer file) | `LMSTUDIO_HOME` / `LMS_HOME` |

Files use private permissions where applicable: the config directory is created 0700, `credentials.json` and the SQLite database are 0600, and Markdown exports are written 0600. `lmterm config path` prints the resolved locations. On Windows the same XDG-style names resolve under `%USERPROFILE%` (for example `%USERPROFILE%\.config\lmterm` and `%USERPROFILE%\.local\share\lmterm`) unless the env overrides below are set; private file modes are best-effort on Windows and rely on the user profile ACL.

Runtime settings can come from environment variables:

- `LMTERM_ENDPOINT` or `--endpoint <url>` — LM Studio server address (default `http://localhost:1234`; `/v1` suffixes are stripped).
- `LMTERM_API_TOKEN` or `LM_API_TOKEN` — bearer token for a protected LM Studio server. Prefer `--token-stdin` or `lmterm config set-api-token-stdin` so the token does not appear in shell history. A stored token is read from `credentials.json`.
- `LMTERM_LMS_BIN` or config key `lmsBinary` — path to the official `lms` CLI.

Common config keys (inspect with `lmterm config list` and change with `lmterm config set <key> <value>`):

- `endpoint`, `requestTimeoutMs`, `chatIdleTimeoutMs`, `lmsBinary`, `theme` (`rosewood` by default, or `graphite`), `monitorIntervalMs`, `defaultPresetId`, `mcpPolicy` (`confirm` or `configured`).
- `defaults.temperature`, `defaults.topP`, `defaults.topK`, `defaults.minP`, `defaults.repeatPenalty`, `defaults.maxOutputTokens`, `defaults.contextLength`, `defaults.reasoning`.
- `tui.showReasoning`, `tui.showToolCalls`, `tui.sidebarWidth`, `tui.leftWidth`, `tui.leftCollapsed`, `tui.sortMode`, `tui.monitorPanel`, `tui.targetFps`, `tui.mouse`, `tui.showModelLine`, `tui.animations`, `tui.thinkingCollapsed`, `tui.welcomeSeen`.
- `tui.keybindings.newSession`, `tui.keybindings.searchChats`, `tui.keybindings.help` — the only global TUI shortcuts (defaults: `ctrl+n`, `ctrl+k`, `f1`).
- `customThemes.<name>.<colorRole>` for custom TUI themes.

Example:

```sh
lmterm config set endpoint http://127.0.0.1:1234
lmterm config set defaults.temperature 0.4
printf '%s' "$LM_STUDIO_TOKEN" | lmterm config set-api-token-stdin
```

## Security and privacy

- **No telemetry**: `lmterm` only talks to the configured LM Studio endpoint and, when you explicitly request it, the `lms` CLI and Hugging Face when searching/downloading models.
- **Secrets**: tokens are never printed by CLI output, TUI status, exports or logs. `--json` error payloads omit request headers. Log reading and following redact bearer tokens, `sk-...` keys and `authorization`/`api_key`/`token`/`password`/`secret` fields.
- **MCP secrets**: `lmterm mcp add --header-env Header=ENV_VAR` stores only the variable name; values are resolved from the environment at request time and are never written to SQLite or echoed.
- **Confirmations**: destructive commands (`history delete`, `presets delete`, `mcp remove`), model load/unload and MCP enablement in the TUI ask for confirmation. In non-interactive sessions you must pass `--yes`; piped input is never treated as consent.
- **Token input**: `--token-stdin` and `config set-api-token-stdin` read the first line of stdin and reject empty input or control characters.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success. |
| `1` | Runtime error (API, connection, authentication, configuration, not found, `lms` failure). |
| `2` | Usage error, including invalid options and unconfirmed destructive commands. |
| `130` | Cancelled (for example `SIGINT` during a one-shot chat). |

## Development

```sh
npm run typecheck     # tsc --noEmit
npm run build         # compile to dist/ and mark dist/cli.js executable
npm test              # builds, then runs tests with node:test against a mock LM Studio server
```

Tests live in `tests/` and exercise the compiled `dist/` modules and the CLI entry point. The suite includes a mock LM Studio HTTP/SSE server (`tests/helpers.ts`), client/stream/chat-engine tests, config/library/presets/MCP/model tests, CLI integration tests and TUI tests using `@opentui/core/testing`.

TUI and tests require Node's experimental FFI when running OpenTUI directly:

```sh
node --experimental-ffi --disable-warning=ExperimentalWarning --experimental-strip-types --test tests/*.test.ts
```

## CI/CD

GitHub Actions runs typecheck, build and the full test suite on Linux and Windows for pushes, pull requests and manual dispatches, and uploads test logs and packaged build artifacts. The Release workflow can publish a Linux-only release (the default for manual runs) or include Windows, and creates a GitHub Release for version tags. See [docs/ci-cd.md](docs/ci-cd.md) for workflow details, how to inspect runs and how to cut a release.

## Contact

<p align="center">
  <a href="https://t.me/nebedenxxx"><img src="https://img.shields.io/badge/Telegram-%40nebedenxxx-26A5E4?style=for-the-badge&logo=telegram&logoColor=white" alt="Telegram"></a>
  <a href="https://discord.com/users/1221381492324696145"><img src="https://img.shields.io/badge/Discord-profile-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Discord"></a>
  <a href="https://x.com/NEBEDENXXX"><img src="https://img.shields.io/badge/X-%40NEBEDENXXX-000000?style=for-the-badge&logo=x&logoColor=white" alt="X"></a>
  <a href="mailto:nebeden@tutamail.com"><img src="https://img.shields.io/badge/Email-nebeden%40tutamail.com-d78b9a?style=for-the-badge" alt="Email"></a>
</p>

<p align="center">
  <a href="https://t.me/nebedenxxx">t.me/nebedenxxx</a> ·
  <a href="https://discord.com/users/1221381492324696145">discord.com/users/1221381492324696145</a> ·
  <a href="https://x.com/NEBEDENXXX">x.com/NEBEDENXXX</a> ·
  <a href="mailto:nebeden@tutamail.com">nebeden@tutamail.com</a>
</p>

<p align="center"><sub>Found a bug, have an idea, or just want to say hi? Any of the above works.</sub></p>

## License and attribution

MIT License — see [LICENSE](LICENSE). Third-party dependency and trademark attribution is in [NOTICE](NOTICE).

<p align="center"><sub>LM Terminal is an independent project and is not affiliated with Element Labs, Inc.</sub></p>
