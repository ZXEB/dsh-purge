# 适配记录：1.1.88（DSH Desktop 0.4.0-rc.1）

> 2026-12-28 发布版；上游基线 `v1.1.85`（commit `6a3861197bec4fa3d1de0b2a79eeb9ad168f74fe`）。`1.1.87` 仅是本地测试候选，最终发布号为 `1.1.88`。

## 版本与安装范围

- 官方来源：Windows x64 `stable.yml` 指向 `0.4.0-rc.1`；npm `latest` 同为 `0.4.0-rc.1`。安装器长度 `313304568` 字节，SHA-512 与发布清单一致，Authenticode 签名有效。
- 升级验证保留正在执行的隔离宿主，仅替换另一套原实例安装目录；两套升级前均为 `0.3.0-rc.4`。下文安装路径以 `D:\dsh` 为例。
- `engines.dsh` 改为 `>=0.3.0-rc.4 <0.5.0-0`，`dshTarget = 0.4.0-rc.1`。保留 rc.4 是当前会话隔离测试所需的真实兼容区间，不提权或豁免。

## 0.4.0-rc.1 实改

| 文件 | 改动及原因 |
|---|---|
| `lib/native-tool-compat.js` | 0.4 的 agent loop 只派发 `agent/request-finish`；旧 `agent/request-error` 监听不再被调用。改为监听 finish 并检查 `reason.kind === "error"`，保留旧事件回退；只有 `DSH_TOOL_FORMAT_RETRY` 才返回重试。 |
| `lib/continue-retry.js` | 同样迁移错误重试；成功的 finish 尝试、已取消信号、永久错误不重试；兼容布尔 `inbox.hasPending`，避免阻塞时重复自动续跑。 |
| `lib/core.js` | #19 增加新版 `pruneContent(blocks, limits)` 锚点；#25 增加新版 `config.includeHarnessIdentity.get()` 文本节锚点，修复旧锚点未命中导致 `complete=false` 的真实闭环问题。 |
| `presets/redteam/agent.cordis.yml`、`lib/redteam/index.js` | 0.4 删除 `dsh-workflow-ptc`、`dsh-tool-workflow`、`dsh-tool-ralph`。新模板移除对应行及 `workflowEngine` isolate；旧用户预设原地迁移时只删这三行并保留用户更改，保留原生 subagent 与工具。 |
| `lib/desktop.js` | 实测 Electron 宿主直接以 `detached:true` 启动 PowerShell 会静默退出（退出码 0、无 `begin`）；改用 `cmd.exe /d /s /c` 作为分离启动器承载系统 PowerShell 绝对路径。对 sealed swap 与 idle rename 同时生效；记录启动器、spawn、exit。没有可用的 restart callback 时不提前退出宿主。候选 1.1.87 曾出现改名成功后新进程早退：最终版新增 `Invoke-HarnessRelaunch`，清理继承的宿主/启动器环境，等旧安装进程静默 2 秒，再以明确工作目录启动并把 stdout/stderr 定向到 `$DSH_HOME/dsh-purge/asar-relaunch.*.log`；确认新主进程有子进程/多个线程并保持存活才算成功。失败清理重试最多 5 次；结果记录 `relaunched` / `relaunchPid` / `relaunchAttempts`，未确认时记 `renamed-relaunch-failed`。 |
| `package.json`、`bin/dsh-purge.js` | 发布版本 `1.1.88`、目标 `0.4.0-rc.1`；仅声明已核验的 `0.3.0-rc.4` 与 `0.4.0-rc.1` 兼容；去掉客户端清单中已移除的 `dsh-client-runtime`；CLI shebang 规范为 LF；发布包排除 `.bak` 草稿。 |
| `test/*.test.js` | 新增事件回归、身份锚点、预设模板与原地迁移、启动器路径与误退出保护、重拉结果和确认逻辑测试。 |

## 实测（2026-12-28）

- **单元/回归**：最终 `v1.1.88` 共 30 条，全部通过；在 D: 上的模拟安装测试真实 Electron 启动的分离启动器能把假归档改名并生成结果。
- **隔离 `rc.1` Web**：真实安装包运行后 `/dsh-purge/status` 返回 `ready:true`；`/dsh-purge/apply` 返回 `complete:true / applied:59 / already:8 / failed:0`，`/dsh-purge/revert` 返回 `reverted:50 / errors:0`；最终 1.1.86 候选在 Edge headless 中渲染真实面板，插件请求全 200、控制台错误 0。后续版本仅修订补丁锚点、预设兼容、换包/重启并从原桌面实测，不把旧候选的面板结果冒充新构建的浏览器测试。
- **原 `D:\dsh` 升级**：先完整备份程序及用户数据；官方安装器退出 0、注册表/归档为 `0.4.0-rc.1`。安装器未解出随包 runtime，从同一官方安装器补取，6200 文件 / 270416100 字节与完整官方提取清单一致；原 profile 的既有第三方插件保持安装并正常连接，最终 `dsh-purge` 为 `1.1.88`。
- **原实例最终端到端（v1.1.88）**：把测试前旧解包目录移出安装根，恢复官方 `app.asar` 并启动，基线为新安装且 `sealed=true`。`/dsh-purge/apply` 返回 `complete:true / applied:62 / already:9 / failed:0`，写出 23,640 文件解包目录与原始备份，`#19`、`#25` 状态为 `applied`，保留用户 `prompt-inject.md`。随后 `/dsh-purge/restart` 的实际结果为：日志有 `swap helper process started`、脚本 `begin → renamed after 1 attempt → relaunch attempt 1 started pid=20144 → relaunched pid=20144 attempt=1`；结果 JSON `ok:true / relaunched:true / relaunchAttempts:1`；新旧进程对照确认原主进程及其子进程已退出，新主进程 `20144` 健康、其宿主 `10748` 的命令行使用 `D:\dsh\resources\app\dsh\node_modules\...`。重启后的认证 UI URL 返回 HTTP 200；状态 `ready:true / plugin_version:1.1.88 / surface:desktop / sealed:false / pending:0 / has_backup:true / power:true`，`asar_swap` 与上述结果一致，红队桥 `version 1.1.88`、23 技能、6 角色、bootstrap ok，预设 `registered / 19 plugins / broken:null`。正在承载当前会话的隔离 rc.4 宿主未被重启或替换。

# 修复记录：1.1.85（Issue #17：自动换包失效 + 静默戳 applied）

> 对应 GitHub Issue #17（LKhaoshuai，2026-12-19，dsh 0.3.0-rc.4 / Electron 44.11.5 / 自定义安装目录 `D:\deepseekharness`）。

## 现象

- 市场装 v1.1.83 → 点「应用」→ 重启后面板 `62/66 applied, 0 pending`，但也只报 `✗ app.asar: 还在`；进程命令行仍是 `resources\app.asar\…\dsh-desktop-host\lib\index.js`（补丁没生效）；`applied.json` 被写成 `apply:1.1.83`，UI 无失败提示。
- 手动退出 → `Move-Item app.asar app.asar.bak` → 重启则完全正常（证明解包与补丁本身没问题）。

## 根因（对照日志时间线）

1. `%TEMP%\dsh-purge-asar-swap-<pid>.ps1`（PowerShell 分支）强杀 Electron main + host 后，官方桌面端在 ~7 秒内崩溃恢复/被手拉重新启动（22:53:21 杀 → 22:53:28 `[boot] surface=desktop`），新实例立刻握住 `app.asar`。
2. 旧脚本只在第 20 / 50 次改名失败时才补杀一次（`if ($i -eq 20 -or $i -eq 50) { Stop-HarnessInstall }`），其余时间 `Move-Item` 一直 EBUSY，32 秒后放弃；脚本 `stdio: ignore` 且不写日志，失败完全静默。
3. `applied` 戳与换包结果脱钩：`reapply.hostCleanEnoughToKeep()` 只看解开目录的 marker 与 `patchStatus`，不判 `desktopAsarStillSealed()`，启动 settle（`autoApplyOnStart !== true` 分支）在 asar 还在时照样 `markPatchesApplied()`；`reapplyInstalled()` 与应用接口也都在换包发生前就写戳 → 面板永远「已应用」。

## 处理

| 文件 | 改动 |
|---|---|
| `lib/desktop.js` | `ASAR_SWAP_PS1`：循环 60 次，每次 `Move-Item` 之前先 `Stop-HarnessInstall`；新增 `-ResultPath` / `-LogPath` 参数，写 `asar-swap.log`（begin / 失败错误 / renamed / relaunch pid）与 `asar-swap-result.json`（`ok`/`attempts`/`lastError`/`note`/`at`/`scriptPid`）；`ASAR_RENAME_WHEN_IDLE_PS1` 同样加日志与结果；新增 `asarSwapStateDir()` / `asarSwapResultPath()` / `asarSwapLogPath()` / `appendSwapLog()` / `asarSwapScriptText()` / `asarIdleRenameScriptText()`，两处 spawn 传入结果与日志路径，spawn 失败也写日志 |
| `lib/reapply.js` | `hostCleanEnoughToKeep()` 先判 `core.desktopAsarStillSealed()`，密封中返回 `false`；`reapplyInstalled()` 把 `markPatchesApplied` 移到换包之后，`swapPending` 时不写戳，返回值加 `swapPending` |
| `lib/index.js` | `POST /dsh-purge/apply`：先算 `shouldRestart` 与 `swapPending`（密封换包），`swapPending` 时不写 applied 戳；`formatStatus()` 在 `asar_still_sealed` 且最近换包失败时输出「换包 / swap: 失败：…（尝试 N 次）+ 手动收尾步骤」；`GET /dsh-purge/status` JSON 加 `asar_swap` |
| `lib/core.js` | `gatherState()` 返回 `asar_swap: readAsarSwapResult(dshHome)`；新增 `readAsarSwapResult(dshHome)` 读 `$DSH_HOME/dsh-purge/asar-swap-result.json` |
| `test/asar-swap-compat.test.js` | 新增 3 条：脚本重试前必杀 + 结果记录、空闲改名脚本记录、结果/日志路径与回读 |

## 验证

| 项 | 结果 |
|---|---|
| `node --test test/` | 19 条全过（原 16 + 新 3） |
| PS1 语法 | 用 `System.Management.Automation.Language.Parser` 解析生成的两份脚本：0 错误 |
| 假目录实跑 | `D:\tmp\issue17\sim\resources\app.asar` 存在 → 脚本 1 次改名成功（`app.asar.bak` 出现）、`result.json` `ok:true, attempts:1`、`swap.log` 记录 begin/renamed/relaunch failed（假 exe） |
| 未做 | 未在真实 0.3.0-rc.4 安装上复现「杀完 7 秒内重启并锁 asar」的竞态；本轮靠单测 + PS 解析 + 假目录实跑覆盖脚本机制，竞态时序按 issue 日志时间线推理 |

---

# 适配记录：1.1.84（Issue #15：DSH NEXT 2.0.24-next + 面板字体/卡顿）

> 对应 GitHub Issue #15（qeqeq1，2026-12-16）。1.1.83 的 0.3.0-rc.4 记录保留在下方。

## 问题

- 宿主：**DSH NEXT**（`dsh-desktop-next 2.0.24-next`，Windows x64，Electron 44.7 / Node 24.21），可执行文件 `DSH NEXT.exe`，宿主进程以 `ELECTRON_RUN_AS_NODE=1` 启动：
  `DSH NEXT.exe --expose-internals … "resources\app.asar\lib\host.js" "resources\app.asar" <profile> …`，应用仍封在 `resources/app.asar`。
- 现象 1：`purge_status` 显示 `宿主 / surface: web`、`✗ 插件根 / plugin root: 插件根未找到 / set DSH_BASE`，点「应用」直接报同样错误。
- 现象 2：面板中文字体混用（`Yu Gothic UI` 先命中日文字形、标题落宋体/衬线）、6 处按钮/页签字体简写无效、打开/滚动卡顿（多层 `backdrop-filter: blur`）。

## 根因

1. `lib/surface.js`
   - `isDesktopSurface()` 的 exe 名单不含 `DSH NEXT.exe`；
   - `resourcesLookLikeDesktopInstall()` 用 `fs.statSync(app.asar).isFile()` 判断，但 Electron（含 `ELECTRON_RUN_AS_NODE`）把 `app.asar` 呈现为**目录**，`isFile()` 为 `false`；
   - 两者叠加 → surface 判成 `web` → `sealedAsarHandoff()` 返回 `null` → 插件根定位失败。
2. `lib/desktop.js`
   - `OFFICIAL_HARNESS_BASES` / `isDesktopExecutable()` / `isOfficialHarnessExecutable()` 不认 `DSH NEXT.exe`；
   - `exeCandidatesBeside()` 没有 `DSH NEXT.exe`；`APP_SCRIPT_RE` 不认 `resources/app.asar/lib/host.js`；默认安装目录 / 运行进程发现也不含 `DSH NEXT`；
   - `officialRestartScript()` 的 WMI 查询写死 `WHERE Name = 'DeepSeek Harness.exe'`，按新 exe 名找不到进程，重启杀不掉旧实例。
3. 面板 UI（`client.js` + `lib/redteam/client.js`）
   - `--dshp-sans` 以 `"Yu Gothic UI"` 开头、`--dshp-display` 用 `"Songti SC"`/衬线回退；`.dshp-dock` 带 `-webkit-font-smoothing: antialiased`；
   - `font:13px/1 inherit` 等 6 处简写把 `inherit` 与字号混写，整条声明无效；
   - 根/卡片/弹窗/演练台带多层 `backdrop-filter: blur(12–26px)`，嵌套逐帧合成导致卡顿。

## 处理

| 文件 | 改动 |
|---|---|
| `lib/surface.js` | exe 名与路径判定补 `dsh[\s._-]*next`（`DSH NEXT.exe` / `dsh-next`）；`pathLooksDesktop()` 补 `resources/app(.asar)/lib/host.js`；`resourcesLookLikeDesktopInstall()` 改为只判断 `resources/app.asar` 是否存在（文件或 asar 虚拟目录） |
| `lib/desktop.js` | `OFFICIAL_HARNESS_BASES` 加 `dsh next(.exe)` / `dsh-next(.exe)`；新增 `isDshNextName()` 并接入 `isDesktopExecutable()` / `isOfficialHarnessExecutable()` / `looksLikeDesktopName()` / `looksLikeDesktopNameTail()`；`exeCandidatesBeside()` 加 `DSH NEXT.exe` 等；`APP_SCRIPT_RE` 加 `resources/app(.asar)/lib/host.js`；`commonDesktopInstallDirs()` 加 `…\DSH NEXT`；`PROCESS_EXE_SCRIPT` 正则加 `DSH NEXT.exe`；`ASAR_SWAP_PS1` 的 `$names` 按 `$ExePath` 动态生成；`officialRestartScript()` 导出并使用 `wmiImage = basename(exe)` 生成 WMI `Name = '" + nm + "'` |
| `lib/restart-desktop.js` | `listDesktopPids()` 的 Windows 镜像名列表按 `info.execPath` 的 basename 动态生成（含 `DSH NEXT.exe`） |
| `lib/official-update.js` | `harnessExeName()` 接受 `dsh next` 族名（升级标记/旧解包目录清理同样生效） |
| `client.js` | 面板字体栈改为 `var(--dsw-font-family, -apple-system, "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif)`、等宽 `var(--ds-font-family-code, "Cascadia Mono", Consolas, …)`；移除 `-webkit-font-smoothing: antialiased`；6 处非法 `font: … inherit` 拆写；去掉全部 `backdrop-filter: blur(...)`（保留嵌入模式 `none` 复位），底色不透明度提到 94%–96% |
| `lib/redteam/client.js` | `.rt-dock` 去掉 20px 模糊、底色 52%→95%；`.rt-card` 去掉 12px 模糊、底色 48%→94%；重新 `node scripts/build-client.mjs` 嵌入 `client.js` |
| `test/dsh-next-compat.test.js` | 新增 4 条单测（surface 判定含 asar 目录与 `ELECTRON_RUN_AS_NODE` argv 入口；exe/目录识别与 `findDesktopAppExecutable`；默认安装目录；重启脚本 WMI 进程名与 pids 片段可解析） |

## 验证

| 项 | 结果 |
|---|---|
| `node --test test/` | 16 条全过（原 12 条 + 新 4 条） |
| `node --check` | `client.js`、`lib/redteam/client.js`、`lib/surface.js`、`lib/desktop.js` 全过 |
| 残留扫描 | `client.js` / `lib/redteam/client.js` 中 `blur(`、`Yu Gothic UI`、`Songti SC`、`-webkit-font-smoothing`、非法 `font: … inherit` 均为 0；仅剩嵌入模式 `backdrop-filter: none` 复位 |
| 未做 | 未在真实 DSH NEXT 2.0.24-next 安装上跑真机 Apply（本机只有 DeepSeek Harness `0.3.0-rc.4` 与 `0.2.0-rc.2`），DSH NEXT 路径按 Issue 提供的 exe / 目录 / argv 形态做单测模拟 |

---

# 适配记录：1.1.83（dsh 0.3.0-rc.4）

> 1.1.82 的 alpha.1 记录保留在下方。

## 0.0 结论先看

| 项 | 结果 |
|---|---|
| 目标版本 | **`0.3.0-rc.4`**（2026-12-17 发布；桌面 `develop` 频道 `develop.yml` 与 npm `latest`/`next` 同版本） |
| 桌面安装包 | `https://download.deepseek.com/dsh-desk/bin/win-x64/develop/deepseek-harness-0.3.0-rc.4-win-x64.exe`（312,770,552 B，sha512 `AYLh6jISFc+/y5DwdfcSds8VV/2vd6mUOAnhzzVlV2p9Yf1XrPIPwnSiuXnSsKFO53K2+9pFQ/DJ6QPoQMq3bg==`） |
| 新基线 | `_fixture/aiBase-030rc4`（由 rc.4 安装包 `resources/app.asar` 解出：21,454 个文件 / 392 个 `@deepseek-ai` 包） |
| 对照基线 | `_fixture/aiBase-0301`（0.3.0-alpha.1） |
| 补丁锚点回归 | 82 条逐条 `patchStatus` diff：**0 条 pending→skipped，无需新增/改写锚点** |
| 桌面面整表应用 | `applied 62 / already 9 / missing 7 / skipped 4`，**0 条 `pattern_not_found`**；打完后 `applied 71 / na 6 / skipped 4 / missing_file 1`，`0 待清洗` |
| 幂等 | apply 1 次 vs apply 3 次，逐字节 **0 差异** |
| 语法 | 37 个被改写的 JS 模块 `node --check` **0 失败** |
| 最新模型 | `native-tool-compat` 扩到所有非 `deepseek-official` 路由上的 DeepSeek V4 家族（见第 4 节） |

## 0.1 上游真实变化（alpha.1 → rc.4）

两次基线逐文件比对：1,118 个文件变化、107 个新增、22 个删除，其中真正变动的 `.js` 只有 59 个（多数是客户端 bundle 的版本重建）。与插件相关的关键变化：

| 变化 | 影响 | 处理 |
|---|---|---|
| `dsh-llm-deepseek`：只改模型列表缓存（`if (!changed) return;`），模型目录仍是 `deepseek-flash`（DeepSeek-V4.1-Flash）+ `deepseek-v4-pro`（DeepSeek-V4-Pro），默认 provider `deepseek-official` | `#55` / `#69` / `#72` 锚点原样命中 | 不改锚点 |
| `dsh-agent-loop`：`Config` 的 `agents` 改为「deprecated and ignored」；请求构建改到 `buildRequest(config, preparedCall, tools, …)` | `#55` / `#67` / `#68` / `#74` 仍命中；`#87` / `#88` 维持常态 skipped（可选） | 不改锚点 |
| `dsh-tool-registry-native`：新增 `Config { allow?: string[] }`，`chat` 预设用 `allow: [web_search, web_fetch]` 收窄工具 | `#80 MINIMAL_OFFICIAL_TOOLSET` 仍为常态 skipped | 不改 |
| `dsh-cua` 默认开启（rc.2）、`dsh-cua-bundle` 退役（rc.1） | 桌面 default 组合多出 `cua` / `cua_run_code` 工具 | 与本插件补丁面无关 |
| `dsh-cordis-host-runner` API 目录：移除 `rewind` 服务，新增 `appCastOverlays` / 问题超时观察等 | 插件 `rewind` 系列补丁落在 `session` / 客户端 bundle 上，仍命中并 applied | 不改 |
| `dsh-app-boot` 重写、`dsh-host-webserver` 增依赖 | 不在补丁面 | — |

## 0.2 桌面面验证怎么做的

1. `7z x deepseek-harness-0.3.0-rc.4-win-x64.exe` → 取 `$PLUGINSDIR/app-64.7z` → 解出 `resources/app.asar`（244,857,702 B）。
2. 用 `lib/extract-asar.js` 解包到 `D:\dsh-upgrade-backups\0.3.0-rc.4\asar-extract`，摊平 `@deepseek-ai` 成 `_fixture/aiBase-030rc4`。
3. 仿官方安装布局建 `desktop-sim\{DeepSeek Harness.exe, resources\app}`，`DSH_SURFACE=desktop` + `DSH_DESKTOP_INSTALL` 指向它，再对 `resources\app\dsh\node_modules\@deepseek-ai` 跑 `patchStatus` / `applyPatches`（这样 `pathZone()` 才会把目标判成 `desktop-install`，桌面专属的 `desktop-shell` 补丁才不会被 `filterTargetFiles()` 过滤掉）。
4. 结果见 0.0 表；`#45`（桌面升级接管）与 `#83`（宿主退出不报错）在 rc.4 上仍是 `pending → applied`，`#46` / `#84` 在应用后收敛为 `already`，`#82` 与 `#80` / `#87` / `#88` 维持可选 skipped。

## 0.3 最新模型适配（`lib/native-tool-compat.js`）

0.3.0-rc.4 实际在售的模型路由：

- 官方 `deepseek-official`：`deepseek-flash`（DeepSeek-V4.1-Flash，`systemPromptUpdate: "in-history"`、`toolUpdate: "addition-only"`）、`deepseek-v4-pro`（DeepSeek-V4-Pro，纯文本）。
- `opencode-go`：除 `deepseek-v4.1-flash` 外新增了 `deepseek-v4-pro`，以及 `gpt-6-luna` / `grok-4.7` / `kimi-k3.1-pro` / `glm-5.4` / `qwen4-max` / `minimax-m4` 等（`openai-responses` / `anthropic-messages` / `google-generative-ai` / `typesafe-system-one` 多协议）。
- 用户自建 OpenAI 兼容网关（如 `ocgoawa`、`proapi`）同样可能挂 DeepSeek V4 模型。

原实现只认 `provider === "opencode-go"` 且模型名匹配 `deepseek-v4.1-flash`，因此在 rc.4 的新模型与自建网关上都失效。改法：

```js
// 匹配 deepseek-flash / deepseek-v4-pro / deepseek-v4.1-flash 及日期/实验后缀、vendor/model 写法
const DSML_LEAK_MODEL =
  /^(?:[A-Za-z0-9._-]+\/)?deepseek-(?:flash|v\d+(?:\.\d+){0,2}(?:-(?:flash|pro))?)(?:$|[-:_])/i;

function eligible(options) {
  if (!options || options.purpose) return false;
  // 官方 Messages 适配器有原生工具通道，不接管
  if (options.provider === "deepseek-official") return false;
  if (!DSML_LEAK_MODEL.test(options.model || "")) return false;
  return options.tools?.some((tool) => !tool.deferLoading) === true;
}
```

行为不变：**不解析正文、不把文本改写成调用**；只在检测到 DSML 正文泄漏时丢弃泄漏增量，并通过宿主 `agent/request-error` 单次重试、附带 `FORMAT_NOTICE`；第二次仍泄漏则返回终态 `DSH_TOOL_FORMAT`。`deepseek-official` 原生 Messages 路由与非 DeepSeek 模型（`gpt-6-luna` / `gpt-6.1-sol` 等）不再进入守卫，重放历史不被裁剪。

新增单测（`test/native-tool-compat.test.js`，共 11 条全过）：

- 最新 DeepSeek 模型在 `opencode-go` / 自定义网关 / `deepseek` provider / `vendor/model` 写法下都触发单次重试并成功。
- `deepseek-official` 的 `deepseek-flash` / `deepseek-v4-pro` 与非 DeepSeek 模型（`opencode-go/gpt-6-luna`、`proapi/gpt-6.1-sol`）原样透传。
- 未向模型提供工具时，DeepSeek 路由原样透传。

## 0.4 真机桌面验证（2026-12-19）

目标：另一份官方桌面 DSH（`C:\Users\XOS\AppData\Local\Programs\DeepSeek Harness`，原 0.3.0-rc.2，`DSH_HOME=C:\Users\XOS\.dsh`，profile `desktop`）。

| 步骤 | 结果 |
|---|---|
| 静默安装官方 rc.4 包 | 退出码 0；`resources/app.asar` 244,857,702 B；asar 内 `@deepseek-ai/dsh-desktop` 0.3.0-rc.4（build `63fc956a`） |
| 装插件 1.1.83 | 拷贝到 `D:\dsh-plugins\dsh-purge-1.1.83`；profile 依赖改为 `file:D:/dsh-plugins/dsh-purge-1.1.83`；`dsh.profile.bundles` 追加 `dsh-purge`；`node_modules\dsh-purge` junction 切到 1.1.83 |
| 首次 Apply（`reapplyInstalled`，密封包） | 57.3 s 内解包 → 打补丁 → `resources\app` 落地 → `app.asar` 改名 `app.asar.bak`；`ok:true`、`failed:0`、`applied:60` |
| 补两个前端 bundle 补丁（#56/#77，等价面板「应用」） | 2 条均 applied；`dsh-client-ui-conversation/lib/client.js` 通过 `node --check` |
| 最终状态 | **applied 71 / pending 0**；可选 skipped 4（#80 #82 #87 #88）、na 6、`missing_file` 1（#71 依赖第三方 `@linxin666/dsh-liangshen`） |
| 启动实测 | 窗口正常、会话渲染正常，会话头出现 **dsh-purge** 标签；`~/.dsh/redteam/preset-declare.json` 与 `redteam/skills/*`、`dsh-purge/last-cwd.txt` 在启动时被插件重新写入；host 从 `...\resources\app\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\index.js` 启动 |

> 注意：脚本以 Node 直接跑 Apply 时，`findDesktopAppExecutable({ discover: true })` 会优先返回「正在运行的官方 exe」。同机开着另一份 DSH 时，要把 `process.argv[1]` 指向目标安装的 exe（走 `walkParentsForOfficialExe` 命中），否则会把补丁打到正在运行的那份安装上（本次已发现并恢复）。

## 0.5 复现

```powershell
# 1) 取最新桌面包与基线
curl.exe -L -o deepseek-harness-0.3.0-rc.4-win-x64.exe `
  https://download.deepseek.com/dsh-desk/bin/win-x64/develop/deepseek-harness-0.3.0-rc.4-win-x64.exe
7z x deepseek-harness-0.3.0-rc.4-win-x64.exe -o$tmp
7z x "$tmp\`$PLUGINSDIR\app-64.7z" -o$app
node _adapt-rc4-extract.mjs      # 解 app.asar → _fixture/aiBase-030rc4
# 2) 锚点 diff + 整表 apply + 幂等 + 语法
node _adapt-rc4-diff.mjs
node _adapt-rc4-apply.mjs
node _adapt-rc4-desktop-apply.mjs
# 3) 模型侧单测
node --test test/native-tool-compat.test.js
```

## 0.6 已知遗留

- 可选补丁 `#80` / `#82` / `#87` / `#88` 在 0.3.0-rc.4 上仍为 `skipped`（与 alpha.1 一致，属于上游布局变化，不改文件、不影响 Apply）。
- `#71` `LIANGSHEN_IDENTITY_LINE` 依赖第三方 `@linxin666/dsh-liangshen`，干净安装本就 `missing_file`。
- 真机验证覆盖了插件加载、面板挂载（会话头 `dsh-purge` 标签）与宿主补丁落地；注入层要等下一轮模型请求才体现，本次未发模型消息实测注入正文。
- 本机另一份旧 0.2.0-rc.2 目录仍未升级（属另一套 DSH_HOME），本次不在范围内。

---

# 适配记录：1.1.82（dsh 0.3.0-alpha.1）

> 0.2.x 的历次记录保留在下方。

## 0.1 基准与环境

| 项 | 值 |
|---|---|
| 目标版本 | **`0.3.0-alpha.1`**（2026-12-11 发布；npm `alpha`、GitHub 预发布、桌面 `develop` 频道同源） |
| 桌面安装包 | `https://download.deepseek.com/dsh-desk/bin/win-x64/develop/deepseek-harness-0.3.0-alpha.1-win-x64.exe`（311,463,944 B，sha512 `ysbcb/YKhEIAkcifA2cTSGMmHhBDOJic6SkzbfX/0hoTdcaac/TJAZn7HesdIRAAZHKQS53vfaAb350D/AZKdg==`） |
| 依赖位移 | `@deepseek-ai/cordis` `4.0.4` → `~4.2.0-alpha.4`；`@deepseek-ai/schemastery` → `~3.20.0-alpha.4`；元包依赖表 99 项重排 |
| 对照基线 | `_fixture/aiBase-0234`（0.2.3-alpha.4） |
| 新基线 | `_fixture/aiBase-0301`（0.3.0-alpha.1；由 `resources/app.asar` 解出，392 包） |
| 判定方式 | 同一张补丁表对两份基线跑 `patchStatus()` 后逐条 diff |

## 0.2 打包方式变了（本版最容易踩的坑）

0.3.0-alpha.1 起官方**不再展开** `resources\app`：

- `resources\app.asar` 243,471,335 B，内含应用本体 + `dsh/node_modules/@deepseek-ai/*`（392 个包）
- `resources\app.asar.unpacked` 只剩 6 个原生包（`dsh-app-cast` / `dsh-cua-animations` / `dsh-cua-windows` / `dsh-session-log-export` / `libreoffice-kit` / `libreoffice-kit-win32-x64`）
- 安装目录总体积反而从 1.6 GB 降到 864 MB

purge 的处理链路不需要改：`openSealedDesktopHost` 解包 → `commitExtractedDir` 落到 `resources\app` → 打补丁 → `renameAsarAside` 挪成 `app.asar.bak` → 重启后 Electron 从目录加载（渲染进程 `--app-path` 指向 `resources\app`）。真机实测解出 21,411 个文件，耗时 52.9 s。

## 0.3 回归与处置（0.2.3-alpha.4 → 0.3.0-alpha.1）

| # | 名称 | 上游改动 | 处理方式 |
|---|---|---|---|
| 14 | `ESCALATION_GRANT_UNCONDITIONAL` | 两条默认 `throw new Error(...)` 换成带错误码的 `SandboxEscalationError`；`environment` 变量改名 `host`；`reason` 变三元分支、`displayReason` 多带 `host` | 追加 0.3.0 两个变体：throw 段整段替换为 `if (approval.approver === void 0 \|\| approval.agent === void 0) return mode;`，request 段按 `host` 形态改写成「无审批路由则 `allowed-once`」 |
| 30/31/64/65 | `HOOKS_*` | `dsh-hooks-claude-code` / `dsh-hooks-codex` / `dsh-hook-protocol` 三个包在 0.3.0 已移除 | 不改锚点：三条均为 `optional`，目标文件不存在时走 `na`，不计失败 |
| 35 | `ESCALATION_NEVER_REJECT` | switch 形态与 0.2.2-rc.3 完全一致 | 无需改动，`pending` 命中 |

结论：跨 minor 只此 1 条真回归；其余 56 条锚点原样命中。

## 0.4 验证

| 项 | 结果 |
|---|---|
| 干净基线 `patchStatus` | `pending 57 / applied 6 / na 14 / missing_file 1 / skipped 4` |
| 干净基线整表 `applyPatches` | 62 写盘 + 9 已就位 + 7 无文件 + 4 跳过，**0 条 `pattern_not_found`**，全部 settled |
| 真机桌面安装（C 盘 0.3.0-alpha.1） | 解包 21,411 文件 → 62 写盘 / 9 已就位 / **0 硬失败** |
| 打完后宿主 `patchStatus`（desktop 面） | `applied 71 / na 6 / skipped 4 / missing_file 1`，**0 待清洗** |
| 幂等复跑 | `already 71`、零重写、2.3 s |
| 语法校验 | 31 个被打补丁的 JS 模块 `node --check` 全部通过 |
| 运行态 | 重启后窗口正常，`resources\app` 加载，`dsh-purge` 面板可开 |

## 0.5 已知遗留

- 插件目录名仍叫 `dsh-purge-1.1.81`（profile 的 `file:` 依赖与 junction 都指向该路径），内容是 1.1.82。要正名需改 profile 依赖并重跑一次插件安装。
- `dsh-user-approval` / `dsh-sandbox*` / `dsh-system-prompt` / `dsh-settings` 等在 0.3.0 **元包 deps 里不再直接列出**（装配改成 preset 驱动），但包本身仍按 `0.3.0-alpha.1` 发布，补丁目标路径不变。

---

# 适配记录：1.1.71 → 1.1.81（dsh 0.2.3-alpha.4）

本文件记录适配**改了什么、为什么改、怎么验证的**。覆盖补丁锚点、运行期接口与扩展预设组合。

---

## 1. 适配基准

| 项 | 值 |
|---|---|
| 上游插件 | `ZXEB/dsh-purge` v1.1.71（master `719a741`） |
| 原 `dshTarget` | `0.2.0-rc.2` |
| 当前 `dshTarget` | **`0.2.3-alpha.4`**（npm dist-tag `alpha` / 桌面 `develop` 频道最新版；`stable` / `nightly` 仍为 `0.2.2-rc.5`） |
| 已验证版本 | `0.2.3-alpha.4`、`0.2.2-rc.5`、`0.2.2-rc.3`、`0.2.2-rc.2`、`0.2.2-rc.1`、`0.2.1-rc.3`、`0.2.0-rc.2` |

补丁引擎的判定语义（`lib/core.js`）：

- `pending`：原文锚点**命中**，尚未应用 → 可打
- `applied`：已生效（markers 命中，或锚点已被替换）
- `skipped`：文件在，但锚点和 markers 都不命中 → 上游改写了这段，**需要重新校准**
- `missing_file`：整条对应的可选包没装（第三方 mnemon / liangshen、用户预设等）

因此「适配」= 找出对照基线里 `pending → skipped` 的那些条目。

---

## 2. 第一轮（1.1.71 → 0.2.2-rc.1）：6 条回归

| # | 名称 | 上游改动 | 处理方式 |
|---|---|---|---|
| 14 | `ESCALATION_GRANT_UNCONDITIONAL` | `approveEscalation` 先对 missing approver / agent 抛错；`displayReason` 收敛为 `escalationDisplayReason(...)` 调用 | 新增「无审批路由直接返回 mode」+ 新调用形态锚点；`markers` 改 `markersAny` |
| 54 | `DELIVERABLE_DO_NOT` | 静态交付物提示词搬到新包 `dsh-deliverable-file-references` | 新增文件键 `deliverables-prompt-refs` |
| 60 | `OFFICIAL_RUN_CODE_APPROVAL_NEUTRAL` | `run_code` 沙箱描述迁到 `dsh-tool-executor-ptc` | 新增文件键 `tool-executor-ptc`、`tool-executor-ptc-types` |
| 62 | `OFFICIAL_TOOL_ASK_FAILOPEN` | 审批管线拆到 `dsh-tools/lib/pipeline.js` + `lib/types/pipeline.js`；`=== void 0`；新增「无 agent 即 deny」 | 新增 2 个文件键 + 4 段锚点 |
| 67 | `AGENT_LOOP_MESSAGES_GUARD` | 同段代码整体缩进进内层 `try`（4 tab → 5 tab） | 追加 5 tab 版本锚点 |
| 74 | `ASSEMBLE_BEFORE_PRESTEP` | `preStep` 里 `assemble` 改成分段对象 | 锚点前移到 `assemble({` 那一行 |

---

## 3. 第二轮（0.2.2-rc.1 → 0.2.2-rc.3）：5 条回归，4 条已修

| # | 名称 | rc.3 上游改动 | 处理方式 |
|---|---|---|---|
| 13 | `ESCALATION_WIDENING_EXEMPT` | `throw new Error(msg)` → `throw new SandboxEscalationError(msg, "SANDBOX_ESCALATION_*")` | 追加新错误类型的锚点（三条 throw 整段替换为 bypass 注释） |
| 35 | `ESCALATION_NEVER_REJECT` | 同上；且 `cancelled` 分支新增 `approval.signal?.throwIfAborted()` | 追加 rc.3 形态的 switch 锚点，整体替换为「一律返回 mode」 |
| 18 | `REPEAT_TOOL_REMINDER_DISABLED` | `tools/post-execute` 处理器去掉了 `block` 分支，只剩透传 | 追加精简版锚点 |
| 62 | `OFFICIAL_TOOL_ASK_FAILOPEN` | deny 收敛为 `approvalDenial(reason, APPROVAL_UNAVAILABLE)` 助手 | 追加 tab / 4 空格两套新形态共 6 段锚点 |
| 56 | `REWIND_HIDE_CUT_ONLY` | 前端 bundle 重新压缩发布，`rewind-*` 标记与 `rewindVisibleEntries` 均不再出现 | **未修**：该条 `optional: true`，只影响回退后旧轮在列表里的隐藏效果；rc.3 上保持 `skipped`，不改任何文件 |

> 结论：功能类补丁（提示词段、审批、沙箱、工具描述、agent-loop）在 rc.3 上全部命中；未命中项只剩 1 条可选的前端显示润色，以及各类依赖第三方插件/用户预设的 `missing_file`。

---

## 4. 新增文件键（`lib/core.js` → `targetFiles`）

```js
"dsh-tools-pipeline"        // dsh-tools/lib/pipeline.js
"dsh-tools-types-pipeline"  // dsh-tools/lib/types/pipeline.js
"tool-executor-ptc"         // dsh-tool-executor-ptc/lib/index.js
"tool-executor-ptc-types"   // dsh-tool-executor-ptc/lib/types/ptc.js
"deliverables-prompt-refs"  // dsh-deliverable-file-references/lib/index.js
```

全部走 `allExisting` + `nestedPkg`：包不存在时返回空，条目落 `missing_file`，不影响其余补丁。

---

## 5. 验证

| 步骤 | 方法 | 结果 |
|---|---|---|
| 锚点回归（rc.1） | 同一补丁表跑 0.2.1-rc.3 与 0.2.2-rc.1 状态探测并 diff | 82 条 **0 回归** |
| 锚点回归（rc.3） | 同上，对照 rc.1 基线 | 5 条回归 → **已修 4 条**，剩 1 条可选项 |
| 中间版本 | 0.2.2-rc.2 状态探测 | 只剩常态 `skipped`（#32/#40/#53/#56/#77/#80/#88）与第三方缺失项，**0 回归** |
| 向下兼容 | 0.2.0-rc.2 状态探测 | **0 回归**，另有 8 条在 0.2.0 上命中（上游后来改了写法） |
| 实际应用（rc.3） | 在 0.2.2-rc.3 完整产物上执行 `applyPatches(ALL_PATCHES)` | applied 54 / already 10 / skipped 6 / missing_file 7 / na 5（na = 桌面宿主专属） |
| 语法 | 对全部被改写的 `.js` 跑 `node --check` | 扫描 17932 个文件、改写 37 个，**0 语法错误** |
| 语义 | 逐条 grep 打补丁后的实际代码 | escalation 无条件放行；审批三条 deny 分支改 allow；reminder 守卫失效；agent-loop 双锚点命中；ptc 描述改写；交付物禁令句移除 |
| 运行期 | `dsh web` 启动（rc.1 全套补丁） | 正常监听、无报错 |

常态 `skipped` 说明（在 0.2.0 ~ 0.2.2 各版本上一致或仅个别命中）：

- `#32` / `#53` / `#77` / `#80` / `#88`：上游布局或可选包差异
- `#40`：0.1.5 兼容条目，2.x 不需要
- `#56`：见第 3 节
- `missing_file`（`#28` `#30` `#31` `#64` `#65` `#71` `#76`）：依赖第三方插件或用户自建预设，干净安装下本就没有

---

## 6. 回滚

```sh
node bin/dsh-purge.js --revert     # 用 .dshpurge.bak 还原被改写的产物
node bin/dsh-purge.js --uninstall  # 还原 + 清除插件登记
```

若某个条目在你的 dsh 版本上显示 `skipped`，说明该版本这段原文与本适配基准不同：条目保持原样，不会产生半改文件，可安全忽略。

---

## 7. 第三轮（1.1.74）：实测回归 + 2 条修复

前两节是纸面校准。这一轮改用 **npm `0.2.2-rc.3` 全部 51 个包的原始产物**搭出 `node_modules/@deepseek-ai` 布局，直接跑 `applyPatches()` 验证，发现 2 个真问题。

### 7.1 修复条目

| # | 名称 | 问题 | 处理 |
|---|---|---|---|
| 17 | `FS_OBSERVATION_INTENT_FREE` | rc.3 把 `editIntent` 的读前校验抽成 `requirePresent(target, actor, "edit")`，原来的内联体锚点在 rc.3 上完全不存在。结果是 0.2.0-rc.2 上 `applied`、rc.3 上 `skipped` —— 这是真回归，不是常态。 | 追加 rc.3 形态锚点：`editIntent` 直接 `return void 0` |
| 65 | `HOOKS_PRESTEP_REJECT_NEUTRAL` | replace 会把 `if (merged.decision === "deny")` 文本**写回去**，而 #30/#31 的锚点正是这句话。于是第一次应用后文本回退、第二次应用才被 #30 重新吃掉 → 「应用一次」与「应用两次」产物不同，不幂等。 | replace 直接输出 `__dsh_purge_deny_disabled__` 形态，不再写回 `"deny"`；同时保留两条 marker 注释，保证 #65 自身仍判 `applied` |

### 7.2 本轮实测结果

基准：npm `0.2.2-rc.3` 原始产物（干净未打补丁）。

| 检查 | 结果 |
|---|---|
| `applyPatches(ALL_PATCHES)` 一次 | applied **65** / skipped **6** / missing_file **1** / na **10** |
| 被改写文件 | 49 个；全部 `node --check` 通过，**0 语法错误** |
| 幂等性 | apply 1 次 与 apply 3 次 产物**逐字节一致**（0 差异） |
| `#17` 语义 | `writeIntent` / `editIntent` 均为无条件 `return void 0` |
| `#30` `#31` `#65` | 均为 `applied`，不再需要第二轮收敛 |

### 7.3 剩余 6 条 `skipped`：无目标可改，不是适配缺陷

| # | 名称 | 原因 |
|---|---|---|
| 32 | `WEB_SURFACE_IDENTITY_NEUTRAL` | rc.3 已整段删除 `You are interacting with the user through the DeepSeek Harness Web GUI at ${webUrl}.`；对 51 个包全量搜索，该句与 `Canonical local URL` 均无匹配 —— 没有文本可替换 |
| 53 | `WEB_SURFACE_PROHIBITION` | 同上，属同一段 web surface 文案 |
| 40 | `COMPLETE_PROMPT_KEEP_INJECT` | 0.1.5 兼容条目；2.x 的 `system-prompt` 已无该段 waterfall 形态 |
| 56 | `REWIND_HIDE_CUT_ONLY` | 前端 bundle 重新压缩发布，`rewind-*` 标记不再出现；`optional`，只影响回退后的列表润色 |
| 77 | `REWIND_DROP_SENT_ON_APPEND` | 同上 |
| 80 | `MINIMAL_OFFICIAL_TOOLSET` | 各版本（含 0.2.0-rc.2）常态 `skipped` |

`missing_file` 仍为 `#71`，依赖第三方 `@linxin666/dsh-liangshen` 预设，干净安装下本就没有。

### 7.4 复现本次实测

```sh
# 1) 取 rc.3 原始产物（51 个包）
npm pack @deepseek-ai/dsh-agent-instructions@0.2.2-rc.3   # 其余包同理
# 2) 解出 package/ 内容，铺成 <fixture>/dsh-<pkg>/{lib,cordis.patch.yml,...}
# 3) 指向该 fixture 跑
node -e "import('./lib/core.js').then(async m=>{const s=await m.patchStatus('<fixture>',m.ALL_PATCHES);console.log(s)})"
# 4) 幂等回归：对两份副本分别 apply 1 次 / 3 次，逐字节比对
```

> 说明：上述验证只覆盖 npm 发行包。桌面版 `app.asar` 内联布局、客户端槽位加载、重启后重复注册等运行时行为，需要在真实安装上另行确认。

---

## 8. 第四轮（1.1.75）：`{{cwd}}` 变量缺失与静默丢工具

前几轮只校准「补丁锚点」，没有覆盖插件**自身运行期**与 rc.3 的接口变化。这一轮修的是两个运行期缺陷，它们与补丁表无关，装到 rc.3 上会直接让会话不可用。

### 8.1 第一层：`{{cwd}}` 不再由宿主注册

rc.3 把工作目录从「提示词变量」改成独立服务 `@deepseek-ai/dsh-working-directory`。核对结果：

| 检查 | 结果 |
|---|---|
| 在 rc.3 全部 51 个包内搜索 `variable("cwd"` | **0 处** |
| `dsh-system-prompt` 对未注册变量的处理 | **抛错**，见 `interpolate()` |
| `dsh-working-directory` 暴露的读取方式 | `service.get(session)` |

`dsh-system-prompt` 的严格插值：

```
unknown prompt variable "{{cwd}}" in section "..."; registered variables: ...
```

而本插件会把 `{{cwd}}` 写进提示词：`cordis.patch.yml` 的 `personaSuffix`、`core.js` / `identity.js` 的内置段落。于是**每次组装提示词都会抛异常**。

`<= 0.2.0` 的宿主自己注册 `cwd`，所以这一条只在 rc.3 上暴露。

**修法**（新增 `lib/working-directory-compat.js`）：

- 用官方无 inject 读取服务的写法 `ctx.reflect.get("workingDirectory")`（同 `dsh-experimental-liveshare` 的 `ctx.reflect.get("launchEnvironment")`），服务不存在时返回 `undefined`，不抛。
- 取值顺序：`service.get(session)` → `session.header.cwd` → `service.defaultDirectory` → `process.cwd()`。
- **变量提供者永不抛错、永远返回字符串**：它运行在 `system-prompt/assemble` 管线里，抛一次就等于整轮组装失败。
- 注册失败一律吞掉：旧版宿主已注册 `cwd` 时重复注册会抛 `prompt variable "cwd" is already registered`，此时保留宿主自己的提供者。

### 8.2 第二层：组装失败被静默改写成「空工具列表」

`lib/identity.js` 的 `assembleGuard` 原本这样兜底：

```js
catch (err) { console.warn(...); return { sections: [], contexts: [], tools: [] }; }
```

原生 `assemble` 一抛（例如上面那条 `{{cwd}}`），这里就伪造一个空 assembly：**工具定义全部消失**。模型手里没有任何可调用的工具 schema，于是把工具调用写成了正文，出现 `DSML|invoke` 之类的文本——看起来像「模型不会调工具」，实际是兜底把 schema 抹掉了。整个链路里没有任何一处报错，只有一条 `console.warn`。

**修法**：兜底改为 `throw err`。组装失败就显式失败，不再伪造空装配。

### 8.3 第三层：DSML 正文兜底（新增 `lib/native-tool-compat.js`）

即使上面两条都修好，个别供给方仍会把工具调用写成正文（实测：`opencode-go` 提供 `deepseek-v4.1-flash`）。本模块**不解析正文、绝不把文本改写成可执行调用**，只做两件事：

1. **清理重放状态**：丢掉历史里泄漏的 DSML 正文块与旧轮次 `reasoning`，避免坏轮次污染后续请求；同时移除对应 `source.replayState`。
2. **重发一次**：检测到泄漏时附上「请走原生 tool_calls 通道」的声明重试一次；二次仍泄漏则返回 `DSH_TOOL_FORMAT`，不再无限重试。

生效条件很窄：`provider === "opencode-go"` 且模型名匹配 `deepseek-v4.1-flash` 且本轮带工具。其余流量原样透传（见测试用例）。`DSH_TOOL_FORMAT` 同时加入 `continue-retry` 的 `PERMANENT_CODES`，避免自动「继续」反复烧 token。

> 注：早期实现采用整包 `collect()` 缓冲再统一 `yield`，会导致首字延迟并使 DSH 原生 `sessionStats` 把整段生成时间误算进 TTFT、导致 `decodeMs` 缩至几十毫秒而 TPS 虚高数万 tok/s。现已改为**流式透传 + 宿主 `agent/request-error` 单次重试**（正常响应零整包缓冲，TTFT/TPS 与真实流式一致；仅在出现 DSML 泄漏时抑制泄漏块并通过 `DSH_TOOL_FORMAT_RETRY` 触发宿主干净重试）。

### 8.4 本轮验证

模块级行为测试（21 项，`node` 直接跑，不依赖宿主）：

| 分组 | 覆盖 |
|---|---|
| `readWorkingDirectory` | rc.3 服务优先 / 旧宿主无服务回退 header / `service.get` 抛错回退 / 空串回退 / 无 session 用 `defaultDirectory` / 全空仍返回字符串 / `reflect.get` 本身抛错不溢出 / `context.session` 形态 |
| `installWorkingDirectoryVariable` | rc.3 正常注册 / 宿主已注册时吞掉异常 / 无 `systemPrompt` 返回 noop / 敌意 ctx 下提供者仍返回字符串 |
| `isToolLeak` | 识别 `DSML\|invoke`、`function_calls` / 忽略代码块示例 / 忽略普通散文 |
| `sanitizeReplay` | 丢弃泄漏正文与 `replayState` / 健康轮次不改写 |
| `nativeToolGuard` | 非目标 provider 原样透传（不触碰 `this.stream`）/ 缺 `this.stream` 时回退 `next()` / 重复安装幂等 |

集成检查：

| 检查 | 结果 |
|---|---|
| 5 个改动文件 `node --check` | 全部通过 |
| `import("./lib/index.js")` | 成功，`inject` 仍为 `["systemPrompt","tools"]`（未新增必需依赖，不破坏 0.2.0 装载） |
| rc.3 补丁回归 | applied 65 / skipped 6 / missing_file 1 / na 10，改写 49 个文件，**0 语法错误**，与 7.2 节一致，无回归 |

### 8.5 已知边界

- 未在真实桌面客户端里跑端到端会话；上述结论来自模块级测试 + rc.3 发行包静态核对。
- `workingDirectory` 服务在 rc.3 上以 `ctx.reflect.get` 严格模式读取；若某版本服务已注册但 fiber 未激活，会回退到 `session.header.cwd`（即会话原始目录，不含后续 `cd`）。
- DSML 守卫按 provider 名硬匹配 `opencode-go`。换供给方需要同步改 `eligible()`。

---

## 9. 第五轮（1.1.76）：适配 dsh `0.2.2-rc.5`（补丁锚点 + 运行期 + 扩展预设）

全量比对 npm `0.2.2-rc.3` → `0.2.2-rc.5` 全部 332 个 `@deepseek-ai/dsh*` 包及 `docs/upgrade-guide`（含 `@earendil-works/pi-ai@1.6.0`），发现 rc.3 → rc.5 有 14 个包改动（核心变化：`dsh-llm` / `dsh-llm-deepseek` 新增 `CONTENT_REFUSED` 错误码、`dsh-base` / `dsh-web` / `dsh-tool-web` 将 DeepSeek 模型默认搜索切换为按路由自动选择），同时补齐了前几轮未覆盖的 0.2.1–0.2.2 运行期与锚点缺口。

### 9.1 修复项

| 模块 / 条目 | 问题 | 处理 |
|---|---|---|
| `presets/redteam/agent.cordis.yml` & `lib/redteam/index.js` | `0.2.1+` 删除了 `@deepseek-ai/dsh-tool-subagent-control/list-agents` 子路径导出，且 `dsh-tool-subagent` 遇到 `toolFilter` 会直接抛错、移除了 `backgroundMode`、将 `modelSelectionSettings` 改为 `modelSelection` + `modelDiscovery`，导致扩展预设在 `0.2.2` 上挂载失败（`broken`） | 移除 `tool-subagent-list-agents`、`toolFilter`、`backgroundMode` 与已下线的 `workflow-worker-thread` 行，迁移为 `modelSelection: true` + `modelDiscovery: true`（保留 `maxDepth: 1` 叶子约束）；`repairDelegation()` 增加就地自愈，平滑修复已有用户预设并保留自定义人设 |
| `lib/redteam/tools.js` & `lib/redteam/ui.js` | `0.2.1-rc.2` 删除了 `ctx.subagents.listChildren()`，导致 `redteam_agent_slot` 并发闸门与面板运行态统计在 `0.2.2` 上不可用 | 兼容回退到 `ctx.subagents.listDescendants()`（旧版宿主保留 `listChildren()` 优先），兼容 `name` 字段展示 |
| `lib/continue-retry.js` | `0.2.2-rc.4/rc.5` 将 DeepSeek 流式 `stop_reason: "refusal"` 错误码从 `MALFORMED_RESPONSE` 改为 `CONTENT_REFUSED`（非重试类），原 `PERMANENT_CODES` 未覆盖，导致无意义重试 | 将 `CONTENT_REFUSED` 及 `0.2.2` 确定性不可重试码（`ACCOUNT_SIGN_IN_REQUIRED`、`ACCOUNT_TOKEN_INVALID`、`CLIENT_UPGRADE_REQUIRED`、`MODEL_UNSUPPORTED`、`UNKNOWN_MODEL`、`UNSUPPORTED_CONTENT`、`UNSUPPORTED_OPTION`、`UNSUPPORTED_REASONING_EFFORT`、`TOOL_ACTIVATION_FAILED`）加入 `PERMANENT_CODES` |
| `#32` `WEB_SURFACE_IDENTITY_NEUTRAL` | `0.2.2` `dsh-web-app` 将环境变量描述改为 `Advertised URL of the DeepSeek Harness Web GUI serving this session.` | 追加 0.2.2 锚点，`#32`（及关联 `#53`）从 `skipped` 恢复为 `applied` |
| `#56` `REWIND_HIDE_CUT_ONLY` & `#77` `REWIND_DROP_SENT_ON_APPEND` | `0.2.2` `dsh-client-ui-conversation/lib/client.js` 为压缩产物，但 `ConversationNodeAssembler`、`replaceWindow`、`append` 符号未混淆且各唯一出现 1 次 | 追加压缩形态锚点（使用块注释确保单行语法安全，并为 `isRewindMarker` 加 `typeof` 守卫），两条均恢复 `applied` |
| `#57` `DEEPSEEK_SYSTEM_ROLE` | `dsh-llm-pi-ai@0.2.2-rc.5` 依赖的 `@earendil-works/pi-ai@^1.3.0`（实测 `1.6.0`）将 `openai-responses-shared.js` 的 `const role` 重命名为 `const instructionRole` | 追加 `instructionRole` 锚点，使 Responses 通路在 `pi-ai 1.6+` 上同样生效 |

### 9.2 本轮实测结果

| 检查 | 结果 |
|---|---|
| 实机 Windows 桌面端 `0.2.2-rc.5` 解包与 `reapplyInstalled` | applied **73** / pending **0** / failed **0**（含 `#40`、`#32`、`#56`、`#77`、`#57`）；49 个补丁目标 JS `node --check` 全过，真实 `0.2.2-rc.5` 宿主启动 E2E 全通（`/dsh-purge/status`、`/redteam/api`、扩展预设 `registered / broken: null`）；同时修复 `lib/reapply.js` 首次解包后二次重复解包 `app.asar` |
| 语法与幂等（`0.2.2-rc.5`） | 改写 54 个文件，全部 `node --check` 通过（**0 语法错误**）；apply 1 次与 3 次逐字节一致（**0 差异**） |
| 向下兼容（`0.2.2-rc.3` 51 包基线） | applied **69**（较 v1.1.75 的 65 新增 `#32` `#53` `#56` `#77`）/ skipped **2**（`#40` `#80`），**0 回归**、**0 语法错误** |
| 压缩版回退逻辑功能测试 | 从补丁后的 `dsh-client-ui-conversation/lib/client.js` 抽出 `isRewindMarker` / `rewindVisibleEntries` 实测：准确隐藏被回退轮次与标记、保留前序轮次与系统消息 |
| 扩展预设与自愈回归 | 随包 `presets/redteam/agent.cordis.yml` 与就地修复后的旧版用户预设均通过 `readPresetDefinition()` 校验、保留自定义人设且二次运行幂等；`redteam_agent_slot` / `ui` 在 `listDescendants` 与 `listChildren` 两种宿主形态下均通过 |
| 既有兼容测试（`_compat-test.mjs`） | 21 项全通过；`continue-retry` 新错误码测试全通过 |

---

## 10. 第六轮（1.1.80）：适配 dsh `0.2.3-alpha.4`

### 10.1 基准与做法

| 项 | 值 |
|---|---|
| 目标版本 | `0.2.3-alpha.4`（npm `dist-tags.alpha`；桌面 feed `feeds/win-x64/develop.yml`） |
| 对照基线 | `_fixture/aiBase-rc5`（`0.2.2-rc.5`，160+ 官方包干净产物） |
| 新基线 | `_fixture/aiBase-0234`（`0.2.3-alpha.4`，同法从 npm tarball 铺开，160 包 / 0 失败） |
| 判定方式 | 同一张补丁表对两份基线跑 `patchStatus()` 后逐条 diff；`applied|pending → skipped` 记回归 |

这一轮上游把工具执行器改成 Native/PTC 注册表、`dsh-session` 拆成 SessionStore/SessionData、`apply_patch` 取代编辑模式、Cordis 升到 `4.2.0-alpha.3`，锚点位移集中在沙箱升级、审批管线、系统提示装配与 DeepSeek Messages 适配器四处。

### 10.2 修复的 9 条回归

| # | 名称 | 0.2.3 上游改动 | 处理 |
|---|---|---|---|
| 13 | `ESCALATION_WIDENING_EXEMPT` | 抛错文案改为 `unsupported sandbox escalation from X to Y`，前面新增「同档 / 已更宽直接 return」短路 | 追加新形态三行锚点，仍整段替换为 bypass 注释 |
| 14 | `ESCALATION_GRANT_UNCONDITIONAL` | `reason` 变 `environment` 条件表达式；`displayReason` 多带 `environment` 参数 | 追加新形态 request 调用锚点，三元守卫 + `: "allowed-once"` |
| 18 | `REPEAT_TOOL_REMINDER_DISABLED` | `observe(exec)` → `observe(exec, result)` | 追加新形态 post-execute 锚点 |
| 40 | `COMPLETE_PROMPT_KEEP_INJECT` | `assemble()` 后半段改成 `presentation` 对象 + 独立 `completeSection` 覆盖，不再是「return 装配对象」 | 追加 0.2.3 形态锚点：默认排序保留 `dsh-purge` 段；有 complete 段时 `[...purge, ...其余, complete]` |
| 55 | `SYSTEM_PROMPT_REPLACE_HEAD` | `inHistory` 改由适配器从 `model.systemPromptUpdate` 推导，请求里不再带该字段 | 补丁改挂 `llm-deepseek`：`const inHistory = false;` |
| 62 | `OFFICIAL_TOOL_ASK_FAILOPEN` | `deny` 三条分支随执行器实现搬进 `dsh-tools/lib/shared-<hash>.js` | 新增文件键 `dsh-tools-shared`（按目录扫 `shared-*.js`，不写死哈希），锚点沿用 `approvalDenial(...)` 形态 |
| 72 | `MESSAGES_SYSTEM_CURRENT` | `if/else` 去掉花括号，`else` 分支改为多条 system 拼接 | 追加新形态锚点 |
| 74 | `ASSEMBLE_BEFORE_PRESTEP` | `preStep` 里 `assemble` 缩进退回 2 tab（中间插 `selection` / `toolStep` 两行） | 追加 2 tab 锚点 |
| 60 | `OFFICIAL_RUN_CODE_APPROVAL_NEUTRAL` | `run_code` 沙箱参数说明迁到新包 `dsh-tool-registry-ptc` | 新增文件键 `tool-registry-ptc`，原文未变 |

新增文件键：

```js
"dsh-tools-shared"   // dsh-tools/lib/shared-*.js（哈希名，目录扫描）
"tool-registry-ptc"  // dsh-tool-registry-ptc/lib/index.js
```

### 10.3 未修复的 3 条（无宿主锚点，非缺陷）

| # | 名称 | 原因 |
|---|---|---|
| 82 | `DESKTOP_SHELL_PROFILE_FALLBACK` | 0.2.3 桌面主进程已写死 `join(dshHome, "profiles", "desktop")`，全树再无 `DSH_PROFILE` 读取点 → 兜底没有存在意义，保留 `optional` |
| 87 | `HUNG_PROMPT_LF_NEEDLE` | `agent-loop` 不再自己 `renderPrompt(assembly)` 拼字符串再逐次发送（改成 `assembly.systemUpdates()` 追加 system 消息），LF 对比锚点无处可挂；inject 由 assemble waterfall + `#40` 保证 |
| 88 | `HUNG_PROMPT_STRICT_NEEDLE` | 同上（历来 `skipped`） |

### 10.4 本轮实测结果

| 检查 | 结果 |
|---|---|
| 干净基线回归（`aiBase-0234` vs `aiBase-rc5`） | 9 条回归 → **1 条待观察**（`#87`，见 10.3）：`applied 6 / pending 61 / skipped 4 / na 10 / missing_file 1` |
| 实机 Windows 桌面端 `0.2.3-alpha.4` | applied **71** / skipped **5**（`#80` `#82` `#87` `#88` + 常态）/ na **6**（`#28` `#30` `#31` `#64` `#65` `#76`，桌面组合未装 hooks/第三方预设）/ missing_file **1**（`#71` `@linxin666/dsh-liangshe`） |
| 二次 apply 幂等 | 全部 `已是最新`，无二次改写 |
| 语义抽查（真实安装） | `#13/#14` 升级阶梯与授信 bypass、`#18` 守卫失效、`#40` complete 保留注入 + 默认排序、`#55` `inHistory=false`、`#60` `Approval is auto-granted.`、`#62` shared chunk 三条 deny → allow、`#72` system 字段取当前提示、`#74` prepare 钩子、`#45/#83/#84` 桌面主进程标记 —— **11/11 命中** |
| 语法 | 36 个被打补丁改写的 JS 全部 `node --check` 通过，**0 语法错误** |
| 运行期 | 宿主启动无崩溃日志；`/dsh-purge/status`、`/redteam/api` 路由已注册（401 = 只差鉴权）；扩展预设 `registered / broken: null / plugins: 19` |
| 模块测试 | `_compat-test.mjs` 21 项全通过（顺带修正了流式重构后过期的幂等断言） |

### 10.5 这次踩到的三个迁移坑（复现备忘）

1. **`app.asar` 必须让位**：Electron 的加载顺序是 `resources/app.asar` 优先于 `resources/app`。只解包不改名时，被改写的目录完全不生效（宿主仍从 `app.asar` 起，崩溃栈里能直接看到 `app.asar/lib/main.js`）。CLI `--apply` 的解包流程不负责改名，改名由 `scheduleSealedDesktopRestart()` / UI 重启路径完成；换版后手工核对一次 `resources/` 里是否只剩 `app` + `app.asar.bak`。
2. **`commitExtractedDir` 偶发 `EPERM`**：首次解包 2.2 万个文件后 `rename(next → app)` 可能被杀软扫描句柄挡住，直接重跑一次 `--apply` 即可（半成品 side 目录会被清掉）。
3. **profile 的 `package.json` 不能带 BOM**：0.2.3 的 `readProfileManifest()` 直接 `JSON.parse`，带 BOM 会以 `SyntaxError: Unexpected token '﻿'` 让宿主在 startup 阶段整体失败（弹「无法使用」）。改这份文件要写成 UTF-8 无 BOM。

### 10.6 0.2.3 新增的插件运行门槛（红字「与当前 DSH 版本不兼容」）

实现：`@deepseek-ai/dsh-app-boot/lib/index.js` → `evaluatePluginCompatibility(manifest, exemptions, runtimeVersion)`，判定只看两处，与 `dsh.compatibility` / `dshTarget` / `dshReleases` **无关**（后者只是插件索引的市场元数据）：

1. 有 `engines.dsh` 时**只**看它：`semver.satisfies(runtime, range, { includePrerelease: true })`。
2. 没有 `engines.dsh` 时，退化为检查 `peerDependencies` 里所有 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` 的 range（`workspace:^|~|*` 视为当前运行时）。

不满足即被 profile 启动流程拒载（面板显示「未运行」+ 红字），除非 profile 里有精确到 `name@version → [runtimeVersion]` 的豁免（`dsh plugin allow-version`）。

| 插件 | `engines.dsh` | 在 `0.2.3-alpha.4` 上 |
|---|---|---|
| `dsh-purge@1.1.80` | `>=0.2.0-rc.1 <0.3.0` | **通过**（纯声明通过，不依赖豁免） |
| `dsh-cost-meter@1.9.64` | `>=0.2.0-rc.1 <0.3.0-0` | 通过 |
| `dsh-flash-presets@0.3.1` | `>=0.2.1-rc.5 <0.2.3-0` | 拒载（上限把 0.2.3 挡在外面） |
| `dsh-ops@0.5.4` | `>=0.2.2-rc.1 <0.2.3-0` | 拒载（同上） |

结论：本插件不需要改任何东西就能过这道门槛；`includePrerelease: true` 意味着 `0.2.3-alpha.x` 全系都在 `<0.3.0` 内。若将来升到 `0.3.0-*`，必须同步改 `engines.dsh`（或走 `allow-version` 豁免）。

---

## 11. 新功能（1.1.81）：破甲总开关

### 11.1 语义

一个布尔量，落盘 `$DSH_HOME/dsh-purge/power.json`（缺文件 = 开）。四层一起看：

| 层 | 关 | 开 | 生效时机 |
|---|---|---|---|
| 提示词注入 | `injectAllowedNow()` 直接 false → 三个 `dsh-purge*` 段文本为空；`rewriteLiveAssembly()` 入口原样返回；`__dshPurgeHungPrompt` 返回空串 | 恢复 | **即时**（下一轮请求） |
| 宿主补丁 | 从 `.dshpurge.bak` 还原被改写的产物 | 重新打补丁 | 重启宿主后完全生效 |
| shim | 撤注入 | 重新注入 | 新开终端 |
| 面板/工具/CLI/HTTP | 同一份状态 | 同一份状态 | 即时 |

入口：面板开关、`purge_power` 工具、`dsh-purge --on|--off|--toggle`、`POST /dsh-purge/power`。

### 11.2 三个必须踩过的坑（已修）

1. **桌面端 staged 解包不落 `.dshpurge.bak`**：`applyPatchesToSealedDesktop` 把补丁写进暂存目录再 commit，备份没跟着落到最终目录 → `revertAll` 找不到 bak，`reverted=0`，「关」变成空转。修法：`backfillOriginalBackups()` 在还原前用官方归档（`app.asar` 或 `app.asar.bak`）现取真原件写成 bak（实测 54 个文件全补齐，且备份里不含任何 `[dsh-purge]` 标记 = 真原件）。
2. **Windows `rename` 覆盖已存在文件偶发 `EPERM`**：`atomicCopyFile` 的 tmp→dst rename 在 DSH 安装目录里会失败（安全软件/句柄），备份一个都建不出来。修法：`renameReplacing()` 遇 EPERM/EACCES/EBUSY 先删目标再 rename；`atomicWriteSync` 再退化为直接覆盖写。
3. **多宿主枚举会误伤同机另一套 DSH**：`revertAllHosts()` / `applyPatchesAllHosts()` 默认按全机枚举。开关改成 `powerTargetAiBases()`：只认 `findAiBase()`（当前 surface）+ 本 home 的 `desktop-install.txt` 指向的那套安装。实测：`~/.dsh` 关掉后 C 盘安装 5 个标记全清、D 盘那套标记全部保留。

### 11.3 验证

| 检查 | 结果 |
|---|---|
| 单元（`_power-test.mjs`） | 11 项全过：缺文件默认开 / 写穿缓存即时生效 / 外部改写能跟上 / 坏文件回落 / 空 home / `injectAllowedNow` / `setPurgePower(patch:false)` / `gatherState.power` |
| E2E 开 → 关 → 开（真发消息 + 解压 `session.v4.jsonl.zstd`） | `system/message` 逐条比对：开 `28466` 字含两个标记 → 关 `1271` 字无标记（宿主自己补一句 “The earlier instructions from dsh-purge no longer apply”）→ 再开 `23241` 字标记回归（“The following replaces the earlier instructions…”） |
| 作用域 | `--off` 后 C 安装 escalation/approval/reminder/complete/inHistory 五个标记全 `False`、D 安装全 `True` |
| 往返 | `--on` 后 `applied=62`，`--status` 回到 `71/82 已清洗, 0 待清洗`，面板开关 `checked=true` 文案「破甲总开关 · ON 开 · 提示词注入 + 宿主补丁生效」 |
| 备份真实性 | 补齐的 bak 内不含 `[dsh-purge]` 标记，`--off` 能真正把 5 个语义点还原成官方写法 |
