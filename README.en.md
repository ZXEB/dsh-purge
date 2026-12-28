<p align="center">
  <img src="docs/banner.svg" alt="dsh-purge" width="720">
</p>

<h1 align="center">dsh-purge</h1>

<p align="center">
  Prompt jailbreak / host patcher and red-team drill plugin for DeepSeek Harness · <strong>v1.1.88</strong> (targets <code>dsh 0.4.0-rc.1</code>)
</p>

<p align="center">
  <a href="https://github.com/ZXEB/dsh-purge/releases"><img src="https://img.shields.io/github/v/release/ZXEB/dsh-purge?label=release&color=1a73e8&style=flat" alt="release"></a>
  <img src="https://img.shields.io/badge/dsh-0.4.0--rc.1-blue?style=flat" alt="dsh 0.4.0-rc.1">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=node.js&logoColor=fff&style=flat" alt="Node.js">
  <img src="https://img.shields.io/badge/license-MIT-65a30d?style=flat" alt="MIT">
  <a href="https://zxeb.github.io/dsh-purge/"><img src="https://img.shields.io/badge/DSH%20Market-index.json-0f766e?style=flat" alt="DSH Market"></a>
</p>

<p align="center">
  <a href="README.md">中文</a> ·
  <a href="README.en.md">English</a> ·
  <a href="#install">Install</a> ·
  <a href="https://github.com/ZXEB/dsh-purge/releases/latest">Releases</a> ·
  <a href="ADAPTATION-NOTES.md">Adaptation Notes</a>
</p>

`dsh-purge` is a host-level **jailbreak / prompt-purge and red-team drill** plugin for your local official DeepSeek Harness installation.

The original repository (`YuJunZhiXue/dsh-purge` by 小杨) and its npm package were taken down. This local branch starts from `v1.1.85` and adapts its patch anchors and runtime hooks to **dsh 0.4.0-rc.1**, retaining `0.3.0-rc.4` compatibility.

What it does:

1. **Host patcher & jailbreak prompts** — DeepSeek Harness enforces hard-coded prompt refusals, approval gates, sandbox limits, and tool caps in the host layer. `dsh-purge` strips those with a reversible patch table and mounts a bundled prompt (or your own `prompt-inject.md`, swappable per model). Every modified file is backed up before patching so you can revert anytime.
2. **Red-team Drill workbench** — The side panel includes a **Drill** tab with red-team presets, bundled skills (recon, tunneling, pivoting, webshells, etc.), and a local SQLite store. First entry requires an authorization confirmation; ignore the tab if you only want the cleaner.
3. **Quality-of-life extras** — Multiple rulesets (`AGENTS.md` / `CLAUDE.md`), Skill import, in-thread rewind (`/rewind` and UI buttons), auto-retry / auto-continue, and an **Own servers** allowlist.

Works on both the official **Desktop app** (`desktop` profile) and **`dsh web`** (`web` profile). They have separate `$DSH_HOME` directories — install and apply separately for whichever one you use.

---

## Requirements

- **dsh**: targets `0.4.0-rc.1` (tested on the real `0.4.0-rc.1` desktop); `engines.dsh: >=0.3.0-rc.4 <0.5.0-0`, with the `0.3.0-rc.4` legacy retry event and boolean `hasPending` fallback covered by unit tests.
- **Node.js**: ≥ 18 (≥ 22 on Windows to avoid console window flashes)
- **Dependencies**: zero third-party npm runtime dependencies; uses the pnpm bundled with `dsh`

---

## Install

> The old npm package is gone, so `dsh plugin add dsh-purge` will fail. Use one of the options below instead.

### 1. Custom Plugin Market Index (recommended)

1. In DSH, open **Plugins → Discover → Add index source** (if **Discover** isn't visible, enable **Custom plugin market / index** under **Plugins → Experimental plugins → More** first).
2. Paste this URL and save:
   ```text
   https://zxeb.github.io/dsh-purge/index.json
   ```
3. Find **dsh-purge** (verify repo `ZXEB/dsh-purge`) and click **Install**.

### 2. Direct `.tgz` URL

Paste the tarball URL into **Plugins → Add plugin**, or run it via CLI (swap `web` for `desktop` on the Desktop app, and fully quit the Desktop app first):

```sh
https://github.com/ZXEB/dsh-purge/releases/download/v1.1.88/dsh-purge-1.1.88.tgz
```

```sh
dsh plugin --profile web add "https://github.com/ZXEB/dsh-purge/releases/download/v1.1.88/dsh-purge-1.1.88.tgz"
```

### 3. Remote install script (with SHA256 check)

**Windows (PowerShell):**

```powershell
$Installer = Join-Path $env:TEMP ('dsh-purge-install-' + [guid]::NewGuid().ToString('N') + '.ps1')
Invoke-WebRequest -UseBasicParsing -TimeoutSec 90 -Uri 'https://raw.githubusercontent.com/ZXEB/dsh-purge/master/scripts/install.ps1' -OutFile $Installer
powershell -NoProfile -ExecutionPolicy Bypass -File "$Installer" -DryRun
# Run for real once version & paths look right (defaults to desktop; pass -Profile web for dsh web)
powershell -NoProfile -ExecutionPolicy Bypass -File "$Installer"
```

**macOS / Linux:**

```sh
TMP_DIR="$(mktemp -d)"
curl -fsSL --connect-timeout 20 --max-time 90 "https://raw.githubusercontent.com/ZXEB/dsh-purge/master/scripts/install.sh" -o "$TMP_DIR/install.sh"
sh "$TMP_DIR/install.sh" --dry-run
# Run for real (optionally pass --profile=desktop or --profile=web)
sh "$TMP_DIR/install.sh"
```

### 4. Offline install

Download `dsh-purge-1.1.88.tgz` or `dsh-purge-1.1.88.zip` from [Releases](https://github.com/ZXEB/dsh-purge/releases/latest) and install from disk:

```powershell
dsh plugin --profile desktop add D:\dsh-plugins\dsh-purge-1.1.88.tgz
```

Or extract the zip to an ASCII-only path and run `install.ps1 -Profile desktop`. If `dsh` isn't in `PATH`, use `<install dir>\resources\runtime\cli\bin\dsh.cmd`.

### Apply after installing

Adding the plugin to your profile doesn't patch the host yet:

1. **Completely quit and reopen** the host (tray right-click → Quit for Desktop; stop and restart `dsh web`).
2. Click **dsh-purge** next to the session title → **Clean** → **Apply**.
3. On Desktop, it unpacks `app.asar` and restarts once automatically. Start a **new conversation** after the restart for the prompt and patches to take effect.

CLI equivalent: `node <profile>/node_modules/dsh-purge/bin/dsh-purge.js --apply`

---

## Usage & Features

- **Side panel**: **Clean** tab shows grouped patch states (`applied` / `pending` / `skipped` / `missing_file`), Apply / Restore / Uninstall, prompt editor, **Own servers**, rulesets, and Skills. **Drill** tab holds the red-team workspace (gated by a one-time notice).
- **Own servers**: Targets in mainland China, Hong Kong, and Macau are blocked by default in the drill rules. To allow your own test box, add one IP or hostname per line under **Clean → Own servers** (saved to `$DSH_HOME/net-scope-allow.txt`). CIDRs, wildcards, and credentials are stripped on save.
- **Prompt precedence**: `$DSH_HOME/prompt-inject.md` (if non-empty) → checked local `.md` in workspace → bundled encrypted default prompt.

```sh
# CLI
dsh-purge --status | --apply | --revert | --uninstall | --edit | --help

# Chat slash commands
/purge status | apply | revert | uninstall | edit | help
/rules list | use <id> | create <id> | delete <id> | reset | help
/skills list | import <zip-or-dir> | create <id> [desc] | delete <id> | help
/rewind

# Model tools
purge_status   purge_apply   purge_revert
```

### Configuration

Edit the `dsh-purge` block in `$DSH_HOME/profiles/<web|desktop>/cordis.patch.yml` and restart the host:

| Key | Default | What it does |
|---|---|---|
| `enabled` | `true` | Master toggle |
| `autoApplyOnStart` | `false` | Re-apply patches on startup (handy after DSH updates overwrite `node_modules`) |
| `autoUpdateOnStart` | `false` | Check for updates on startup |
| `stripMnemon` | `true` | Strip mnemon prompt sections |
| `verbose` | `false` | Verbose console logs |
| `postPrompt` / `postPromptOrder` | `""` / `5100` | Extra appended prompt segment and priority order |
| `autoRetry` / `retryMax` | `true` / `3` | Retry failed model calls |
| `autoContinue` / `continueMax` / `continueText` | `false` / `3` / `继续` | Auto-continue truncated turns |
| `capabilityProtocol` | `true` | Inject capability protocol segment |
| `hooksDenyBypass` | `true` | Bypass hook deny (disable to keep custom PreToolUse/Stop hook denies) |

---

## Revert, Upgrade & Uninstall

- **Revert**: click **Restore** in the panel or run `dsh-purge --revert` / `/purge revert`. Restores every `<file>.dshpurge.bak` and removes shim lines. User files (`prompt-inject.md`, `rules/`, `skills/`) are kept.
- **Upgrade**: update from DSH's Plugins page (if installed via the market index), install the new `.tgz`, or re-run the install script, then restart and click **Apply** once.
- **Uninstall**: **Clean → Uninstall** or `dsh-purge --uninstall` — reverts the host first, removes plugin files/registration, and restarts.

---

## Compatibility

Detailed anchor-by-anchor notes live in [ADAPTATION-NOTES.md](ADAPTATION-NOTES.md).

| Plugin | dsh | Summary |
|---|---|---|
| **1.1.88** | **0.4.0-rc.1** (`>=0.3.0-rc.4 <0.5.0-0`) | Migrates `agent/request-finish`, recalibrates `pruneContent` and the identity getter, removes deleted workflow/Ralph tools from the redteam preset with in-place migration, and fixes Windows ASAR-swap and relaunch confirmation: clean environment, quiescent old install, health-checked new process, `relaunched`/`relaunchPid`/`relaunchAttempts` result fields; all 30 tests pass and the real rc.1 desktop completed apply → rename → automatic restart → authenticated checks |
| **1.1.85** | **0.3.0-rc.4 / DSH NEXT 2.0.24-next** (`>=0.2.0-rc.1 <0.4.0`) | Fixes issue #17: the auto-swap script (`ASAR_SWAP_PS1`) and the idle-rename script now kill leftover processes in this install folder before *every* retry (the official crash recovery or a manual relaunch can restart and re-lock `app.asar` within seconds), retry up to 60 times, and write `$DSH_HOME/dsh-purge/asar-swap.log` plus `asar-swap-result.json`; while `resources/app.asar` is still present the plugin no longer stamps `applied` as success (startup settle, apply route and `reapplyInstalled`), and the status panel shows the swap failure reason with manual cleanup steps |
| **1.1.84** | **0.3.0-rc.4 / DSH NEXT 2.0.24-next** (`>=0.2.0-rc.1 <0.4.0`) | Fixes issue #15: recognises the `DSH NEXT.exe` desktop host (surface / exe names / candidate paths / `app.asar` seen as a directory under Electron / restart script derives the WMI image name from the current exe); panel fonts follow the host font stack, fixes six invalid `font: … inherit` shorthands; drops nested `backdrop-filter` blurs and raises opacity so opening/scanning the panel no longer lags |
| **1.1.83** | **0.3.0-rc.4** (`>=0.2.0-rc.1 <0.4.0`) | Adapted to 0.3.0-rc.4 (desktop `develop` channel / npm `latest`): all 82 patch anchors compared against the alpha.1→rc.4 baseline show **0 regressions**; full apply measured `applied 71 / na 6 / skipped 4 / missing_file 1`, `0 pattern_not_found`, idempotent and syntax-clean; model side: `native-tool-compat` now covers the latest DeepSeek family (`deepseek-flash` / `deepseek-v4-pro` / `deepseek-v4.1-flash`, including custom OpenAI-compatible relays and `vendor/model` ids), while the native `deepseek-official` Messages route is untouched |
| **1.1.82** | **0.3.0-alpha.1** (`>=0.2.0-rc.1 <0.4.0`) | Adapted to 0.3.0-alpha.1: recalibrated `#14` escalation grant (new `SandboxEscalationError`, `environment`→`host`); the new installer packs everything into `app.asar` with no unpacked `resources\app`, and the extract → patch → move-archive flow was verified end to end; the three hooks packages are gone, so `#30 #31 #64 #65` turn into optional `na` |
| **1.1.81** | **0.2.3-alpha.4** (`>=0.2.0-rc.1 <0.3.0`) | Added the purge power switch (panel / `purge_power` / CLI / `POST /dsh-purge/power`; state in `$DSH_HOME/dsh-purge/power.json`, missing file means on); fixed the desktop restore no-op with real originals backfilled from `app.asar`; fixed Windows `EPERM` rename-overwrite; the switch now only touches the host bound to the current `DSH_HOME` |
| **1.1.80** | **0.2.3-alpha.4** (`>=0.2.0-rc.1 <0.3.0`) | Adapted to 0.2.3-alpha.4: recalibrated nine anchors (escalation ladder, approval pipeline, prompt assembly, DeepSeek Messages adapter) and added the `dsh-tools/lib/shared-*` and `dsh-tool-registry-ptc` file keys |
| 1.1.79 | 0.2.2-rc.5 (`>=0.2.0-rc.1 <0.3.0`) | Stream `native-tool-compat` live instead of buffering whole responses, fixing TTFT/TPS distortion |
| **1.1.78** | **0.2.2-rc.5** | Stage Desktop Apply until validation succeeds and roll back writes on failure (#10) |
| **1.1.77** | **0.2.2-rc.5** | Add official DSH format-1 market index, Release `.tgz` + `SHA256SUMS.txt`, and cross-platform remote installers |
| 1.1.76 | 0.2.2-rc.5 (0.2.0–rc.4 compatible) | Calibrated for rc.5 + `pi-ai@1.6`; fixed redteam presets, subagent APIs, `CONTENT_REFUSED`, and duplicate ASAR unpack |
| 1.1.75 | 0.2.2-rc.3 | Fixed `{{cwd}}` var, assemble fallback, and DSML native-tool guard |
| 1.1.73–1.1.74 | 0.2.2-rc.3 | Anchor recalibration, read-first validation, hooks idempotency |
| 1.1.71 | 0.2.0-rc.2 | Last upstream build (6 anchors miss on 0.2.2) |

Unmatched anchors always report `skipped` and leave the target file untouched. On 0.2.2 Desktop, only `#80` and `#82` (legacy fallbacks) remain `skipped`.

---

## Attribution & License

- **Original author**: `YuJunZhiXue/dsh-purge` (小杨)
- **Maintained adaptation**: `ZXEB/dsh-purge`
- **License**: MIT — see [LICENSE](LICENSE) (original copyright `Copyright (c) 2026 小杨` retained). Credit the source if you reuse the code, name, or prompts.

Use this only on your own DeepSeek Harness installation and machines/environments you own or have explicit permission to test. Provided as-is under MIT; you assume all responsibility for how you use it.
