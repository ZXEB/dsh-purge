<p align="center">
  <img src="docs/banner.svg" alt="dsh-purge" width="720">
</p>

<h1 align="center">dsh-purge</h1>

<p align="center">
  DeepSeek Harness 破甲清洗与红队演练台插件 · <strong>v1.1.88</strong>（适配 <code>dsh 0.4.0-rc.1</code>）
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
  <a href="#安装">安装</a> ·
  <a href="https://github.com/ZXEB/dsh-purge/releases/latest">Releases</a> ·
  <a href="ADAPTATION-NOTES.md">适配记录</a>
</p>

`dsh-purge` 是装在本机官方 DeepSeek Harness 上的**破甲清洗 + 红队演练台**插件。

原仓库 `YuJunZhiXue/dsh-purge`（小杨）和原 npm 包已经下线，这个本地分支以 `v1.1.85` 为基线，将补丁锚点和运行时接口适配到 `dsh 0.4.0-rc.1`，同时保留 `0.3.0-rc.4` 回退兼容。

简单说它干三件事：

1. **宿主清洗与破甲提示词**：DeepSeek Harness 自己在宿主层写死了一堆提示词拦截、审批门、沙箱限制和工具上限。插件用一张可回滚的补丁表把这些限制洗掉，再挂上内置加密破甲提示词（默认偏向国模，也可以自己改 `prompt-inject.md`，不同模型想换什么词都行）。所有改动都在本机 `@deepseek-ai/*` 产物上，随时能一键还原。
2. **红队演练台**：侧栏自带「演练台」页签，内置红队预设、随包技能（侦察、隧道、打点、内网、WebShell 等）和本地 SQLite 状态库。第一次进要过一遍授权确认，用不到红队功能的话可以完全不点。
3. **顺手工具**：多套规则集（`AGENTS.md` / `CLAUDE.md`）、Skill 导入、输入框旁对话回退（`/rewind`）、失败自动重试与续跑、「自己的服务器」白名单。

官方 **桌面 EXE**（profile `desktop`）和官方 **`dsh web`**（profile `web`）都支持。两边是两份独立的 `$DSH_HOME`，装谁就在谁里面点应用，互不影响。

---

## 环境要求

- **dsh**：目标 `0.4.0-rc.1`（已在 `0.4.0-rc.1` 实测；`engines.dsh` 为 `>=0.3.0-rc.4 <0.5.0-0`，旧事件与布尔 `hasPending` 的 `0.3.0-rc.4` 回退路径由单测覆盖）
- **Node.js**：≥ 18（Windows 下不想看到命令行闪窗建议 ≥ 22）
- **依赖**：零第三方 npm 运行依赖，不会卡在 npm 镜像 404，也不需要自己另装 pnpm（`dsh plugin` 会调内置的）

---

## 安装

> 原 npm 包已下线，直接跑 `dsh plugin add dsh-purge` 装不上，下面四种方式选一个就行。

### 1. 自定义插件市场源（最省事，推荐）

1. 打开 DSH，进 **插件 → 发现 → 添加索引源**（没看到「发现」的话，先去 **插件 → 实验性插件 → 更多** 把「自定义插件市场 / 自定义插件索引」打开）。
2. 粘贴下面的地址保存：
   ```text
   https://zxeb.github.io/dsh-purge/index.json
   ```
3. 在列表里找到 **dsh-purge**（确认仓库是 `ZXEB/dsh-purge`），点 **安装**。

### 2. 直接填 `.tgz` 链接

在 DSH 界面打开 **插件 → 添加插件**，或者直接走命令行，贴最新 Release 的 `.tgz` 地址：

```text
https://github.com/ZXEB/dsh-purge/releases/download/v1.1.88/dsh-purge-1.1.88.tgz
```

命令行示例（桌面端把 `web` 换成 `desktop`，装桌面端前先彻底退出托盘）：

```sh
dsh plugin --profile web add "https://github.com/ZXEB/dsh-purge/releases/download/v1.1.88/dsh-purge-1.1.88.tgz"
```

### 3. 远程一键脚本（带 SHA256 校验）

脚本会自动拉最新稳定版、校验 `SHA256SUMS.txt`、备份 profile 的 `package.json`，再调官方 `dsh plugin add` 安装。建议先跑一遍试运行确认目标路径没错再正式装。

**Windows（PowerShell）：**

```powershell
$Installer = Join-Path $env:TEMP ('dsh-purge-install-' + [guid]::NewGuid().ToString('N') + '.ps1')
Invoke-WebRequest -UseBasicParsing -TimeoutSec 90 -Uri 'https://raw.githubusercontent.com/ZXEB/dsh-purge/master/scripts/install.ps1' -OutFile $Installer
powershell -NoProfile -ExecutionPolicy Bypass -File "$Installer" -DryRun
# 确认版本和路径没问题后正式安装（默认 desktop，Web 版加 -Profile web）
powershell -NoProfile -ExecutionPolicy Bypass -File "$Installer"
```

**macOS / Linux：**

```sh
TMP_DIR="$(mktemp -d)"
curl -fsSL --connect-timeout 20 --max-time 90 "https://raw.githubusercontent.com/ZXEB/dsh-purge/master/scripts/install.sh" -o "$TMP_DIR/install.sh"
sh "$TMP_DIR/install.sh" --dry-run
# 确认无误后正式安装（可按需加 --profile=desktop 或 --profile=web）
sh "$TMP_DIR/install.sh"
```

### 4. 离线 / 迁移到另一台电脑

去 [Releases](https://github.com/ZXEB/dsh-purge/releases/latest) 下载 `dsh-purge-1.1.88.tgz` 或 `dsh-purge-1.1.88.zip` 拷过去：

```powershell
dsh plugin --profile desktop add D:\dsh-plugins\dsh-purge-1.1.88.tgz
```

或者解压 `.zip` 到**纯英文路径**跑里面的 `check.ps1` / `install.ps1`。完整离线步骤和常见报错排查见 [INSTALL-OTHER-PC.md](INSTALL-OTHER-PC.md)。

> `dsh` 不在 PATH 里时，桌面版自带的 CLI 在 `<安装目录>\resources\runtime\cli\bin\dsh.cmd`，直接用完整路径调就行。

### 装完之后必须做这一步

光把插件装进 profile **还不会生效**，还需要点一次应用：

1. **完全退出再重新打开**对应的宿主（桌面端记得托盘右键退出，不是光关窗口；`dsh web` 停进程重启）。
2. 点会话标题旁的 **dsh-purge** 打开右侧栏，在 **清洗** 页点 **应用**（不在 DSH 原生设置页里）。
3. 桌面端会自动解包 `app.asar` 并重启一次宿主；重启完成后**新开一轮对话**即生效。

命令行等价：`node <profile>\node_modules\dsh-purge\bin\dsh-purge.js --apply`

---

## 界面预览

<details>
<summary>点击展开实机截图（清洗页 / 演练台 / 规则集 / 自己的服务器）</summary>

**清洗**

![清洗](docs/preview/dock-clean.png)

**演练台授权与界面**

![演练台授权](docs/preview/dock-auth.png)

![演练台](docs/preview/dock-drill.png)

**规则集与自己的服务器**

![规则集](docs/preview/rules.png)

![自己的服务器](docs/preview/own-servers.png)

</details>

---

## 主要功能与用法

### 侧栏面板

点会话标题旁的 **dsh-purge** 展开右侧栏，分两页：

- **清洗**：按组列出所有补丁状态（`已应用` / `待应用` / `跳过` / `缺失`），一键应用、还原、卸载；下面依次是提示词编辑、**自己的服务器**、规则集（多套 `AGENTS.md` / `CLAUDE.md`）和 Skill 管理。
- **演练台**：红队演练工作区，首次进入需勾选授权声明。只用于本机、离线靶标或已获授权的环境，不要拿去碰未经授权的系统。

### 自己的服务器

红队规则默认拦截中国大陆、香港、澳门地址；在对话里口头说「这是我的服务器」也不会放行。如果你有自己的合法测试机，在 **清洗** 页往下滚到 **自己的服务器**，每行填一条保存即可（写入 `$DSH_HOME/net-scope-allow.txt`）：

- 单个 IP：`203.0.113.10`
- 完整主机名：`my-vps.example.com`
- 带用户名写法：`alice@my-vps.example.com`

网段、通配符、密码和密钥会在保存时过滤掉，没登记的大陆/港澳地址仍然拦截。

### 提示词与规则集

- **提示词优先级**：`$DSH_HOME/prompt-inject.md`（非空）→ 当前工作目录勾选的非空本地 md → 插件内置加密默认提示词。
- **规则集**：可在面板切换多套 `AGENTS.md` / `CLAUDE.md`，启用后写入 `$DSH_HOME`，删除只从规则列表移除。
- **Skill**：支持导入压缩包或文件夹到 `$DSH_HOME/skills/<id>/SKILL.md`，交由 DSH 自己加载；Skill 不进注入提示词，卸载插件也不会删你的 Skill。
- **对话回退**：输入框旁边有「回退一次 / 回退上一轮」，或者聊天里直接发 `/rewind`，会把刚发的内容撤回输入框重新改，不另开分支。

### 常用命令

```sh
# 命令行
dsh-purge --status       # 查看当前宿主、DSH_HOME 和每条补丁状态
dsh-purge --apply        # 打补丁 + 挂提示词 + 写 shim
dsh-purge --revert       # 从 .dshpurge.bak 还原原版宿主
dsh-purge --uninstall    # 先还原再卸载插件
dsh-purge --edit         # 编辑 prompt-inject.md

# 聊天框斜杠命令
/purge status | apply | revert | uninstall | edit | help
/rules list | use <id> | create <id> | delete <id> | reset | help
/skills list | import <压缩包或文件夹> | create <id> [说明] | delete <id> | help
/rewind

# 模型侧暴露的工具
purge_status   purge_apply   purge_revert
```

### 高级配置

需要细调行为的话，改 `$DSH_HOME/profiles/<web|desktop>/cordis.patch.yml` 里的 `dsh-purge` 配置段，改完重启宿主生效：

```yaml
- insert:
    - id: dsh-purge
      name: 'dsh-purge'
      inject: [systemPrompt, tools]
      config:
        enabled: true                 # 总开关
        autoApplyOnStart: false       # 启动时自动补打（DSH 升级覆盖 node_modules 后省得手动点）
        autoUpdateOnStart: false      # 启动时检查更新
        stripMnemon: true             # 去掉 mnemon 段
        verbose: false                # 控制台输出详细日志
        postPrompt: ""                # 额外追加的提示词段
        postPromptOrder: 5100         # 必须大于内置顺序，否则跳过
        autoRetry: true               # 请求失败自动重试
        retryMax: 3
        autoContinue: false           # 自动续跑
        continueMax: 3
        continueText: "继续"
        capabilityProtocol: true      # 注入能力协议段
        hooksDenyBypass: true         # 绕过 hooks deny（关掉后恢复用户自定义 hook 的 deny 逻辑）
    - id: dsh-purge-redteam
      name: dsh-purge/redteam
    - id: dsh-purge-redteam-store
      name: dsh-purge/redteam/store
      config:
        root: !!js dshHomePath('redteam')
    - id: dsh-purge-redteam-ui
      name: dsh-purge/redteam/ui
```

---

## 还原、升级与卸载

- **只还原宿主（留着插件）**：点面板「还原」，或者跑 `dsh-purge --revert` / `/purge revert`。每个被改过的文件应用前都存了 `<文件>.dshpurge.bak`，还原会覆盖回去并清理备份；`prompt-inject.md`、`rules/`、`skills/` 是你自己的文件，不会删。
- **升级**：用自定义市场源装的直接在 DSH「插件」页更新；用 `.tgz` 或脚本装的直接重跑新版命令即可。升级重启后记得再去「清洗」页点一次 **应用**（嫌麻烦可以把 `autoApplyOnStart` 改成 `true`）。
- **彻底卸载**：面板「清洗 → 卸载」，或 `dsh-purge --uninstall` / `/purge uninstall`。会先把宿主还原回原版，再删插件登记并重启。

---

## 常见坑

- **装完了但会话标题旁没有 `dsh-purge` 按钮**
  多半是装错 profile 了（桌面端是 `desktop`，`dsh web` 是 `web`，两份 `$DSH_HOME` 互相独立）；或者没彻底退出重启；手改 `package.json` 的话检查 `dsh.profile.bundles` 里有没有加上 `"dsh-purge"`。
- **点了「应用」但是对话表现没变**
  补丁要重启宿主后才加载，而且只影响重启后**新开**的对话。确认顺序：点应用 → 等自动重启 → 新建会话。
- **补丁列表里看到 `跳过`（`skipped`）或 `缺失`（`missing_file`）**
  正常现象。补丁引擎靠纯文本锚点匹配，对不上就跳过，不会乱写半成品；`missing_file` 通常是可选第三方包（如 mnemon / liangshen）没装。在 `0.2.2` 桌面端常态下只有 `#80` 和 `#82` 两条旧版回退项会显示跳过。
- **桌面端跑 `dsh plugin --profile desktop ...` 报错**
  先打开一次桌面客户端让它初始化 `profiles/desktop`，再**彻底退出**后执行命令。
- **报 `pnpm was not found` 或 Windows 路径锁报错**
  用桌面版自带的 `dsh.cmd`（自带 pnpm）；离线解压路径和 `DSH_HOME` 尽量避开中文。
- **跨大版本提示 `incompatible`**
  当前声明兼容 `>=0.3.0-rc.4 <0.5.0-0`。涉及更高版本应先核对 API 再明确扩展范围；不要靠版本豁免当作适配。
  ```sh
  dsh plugin --profile web allow-version dsh-purge@1.1.88 --dsh-version <你的版本> --accept-risk
  ```

---

## 版本与兼容记录

更细的逐条补丁锚点校准过程写在 [ADAPTATION-NOTES.md](ADAPTATION-NOTES.md)。

| 插件版本 | 适配 dsh | 改动摘要 |
|---|---|---|
| **1.1.88** | **0.4.0-rc.1**（`>=0.3.0-rc.4 <0.5.0-0`） | 迁移 `agent/request-finish`、校准 `pruneContent` 与身份 getter 锚点、红队预设移除已删除的 workflow/Ralph 工具并原地迁移；修复 Windows 自动换包与重启未确认：清环境、等旧进程静默、校验新进程健康、结果写入 `relaunched`/`relaunchPid`/`relaunchAttempts`，30 项测试全过并在真实 rc.1 桌面完成应用→改名→自动重启→认证检查 |
| **1.1.85** | **0.3.0-rc.4 / DSH NEXT 2.0.24-next**（`>=0.2.0-rc.1 <0.4.0`） | 修复 Issue #17：自动换包脚本 `ASAR_SWAP_PS1` / 空闲改名脚本每次重试前都重杀本安装目录进程（防官方崩溃恢复/手拉在几秒内重启并重新锁住 `app.asar`），60 次重试，落盘日志 `$DSH_HOME/dsh-purge/asar-swap.log` 与结果 `asar-swap-result.json`；`resources/app.asar` 还在时不再把 `applied` 戳成成功（启动 settle / 应用接口 / `reapplyInstalled` 三处），面板状态显示换包失败原因与手动收尾步骤 |
| **1.1.84** | **0.3.0-rc.4 / DSH NEXT 2.0.24-next**（`>=0.2.0-rc.1 <0.4.0`） | 修复 Issue #15：识别 `DSH NEXT.exe` 桌面宿主（surface / exe 名单 / 候选路径 / Electron 下 `app.asar` 呈目录时的判定 / 重启脚本按当前 exe 名查进程）；面板字体改跟随宿主字体栈、修掉 6 处非法 `font: … inherit` 简写；移除嵌套 `backdrop-filter` 模糊并提高不透明度（打开/滚动不再卡顿） |
| **1.1.83** | **0.3.0-rc.4**（`>=0.2.0-rc.1 <0.4.0`） | 适配 0.3.0-rc.4（桌面 `develop` 频道 / npm `latest`）：82 条补丁锚点逐条对照 alpha.1→rc.4 基线 **0 回归**，整表实测 `applied 71 / na 6 / skipped 4 / missing_file 1`、`0 pattern_not_found`、幂等且语法全过；模型侧 `native-tool-compat` 扩到最新 DeepSeek 家族（`deepseek-flash` / `deepseek-v4-pro` / `deepseek-v4.1-flash`，含自定义 OpenAI 兼容网关与 `vendor/model` 写法），`deepseek-official` 原生 Messages 路由不受影响 |
| **1.1.82** | **0.3.0-alpha.1**（`>=0.2.0-rc.1 <0.4.0`） | 适配 0.3.0-alpha.1：`#14` 沙箱升级授信重校（新版改用 `SandboxEscalationError`、`environment`→`host`）；新包把全部模块打进 `app.asar`（不再展开 `resources\app`），解包→打补丁→挪归档流程实测跑通；hooks 三包在 0.3.0 已移除，`#30 #31 #64 #65` 转 optional `na` |
| **1.1.81** | **0.2.3-alpha.4**（`>=0.2.0-rc.1 <0.3.0`） | 新增破甲总开关（面板 / `purge_power` / CLI / `POST /dsh-purge/power` 四个入口，状态存 `$DSH_HOME/dsh-purge/power.json`，缺文件默认开）；修复桌面端还原空转并从 `app.asar` 回填真原始备份；修复 Windows `EPERM` 覆盖写；开关只作用于当前 `DSH_HOME` 对应的宿主 |
| **1.1.80** | **0.2.3-alpha.4**（`>=0.2.0-rc.1 <0.3.0`） | 适配 0.2.3-alpha.4：重校 9 条锚点（沙箱升级阶梯、审批管线、系统提示装配、DeepSeek Messages 适配器），新增 `dsh-tools/lib/shared-*` 与 `dsh-tool-registry-ptc` 文件键 |
| 1.1.79 | 0.2.2-rc.5（`>=0.2.0-rc.1 <0.3.0`） | `native-tool-compat` 从整包缓冲改成实时流式透传 + 宿主单次重试，修掉首字延迟和 TTFT/TPS 失真 |
| **1.1.78** | **0.2.2-rc.5** | 桌面端 Apply 改成先校验再启用解包目录，失败自动回滚，不再留半改目录（#10） |
| **1.1.77** | **0.2.2-rc.5** | 接入 DSH 官方 format 1 自定义市场索引、标准 `.tgz` Release 和跨平台一键安装脚本 |
| 1.1.76 | 0.2.2-rc.5（向下兼容 0.2.0~rc.4） | 对齐 rc.5 全部 332 包和 `pi-ai@1.6`，修复红队预设 / 子代理接口 / `CONTENT_REFUSED` 和重复解包 |
| 1.1.75 | 0.2.2-rc.3 | 修复 `{{cwd}}` 变量缺失、组装兜底丢工具和 DSML 正文重试 |
| 1.1.73–1.1.74 | 0.2.2-rc.3 | 重校 0.2.2 锚点，修读前校验和 hooks 幂等 |
| 1.1.71 | 0.2.0-rc.2 | 原上游最终版本（在 0.2.2 上有 6 条锚点失效） |

---

## 目录速查

- **包内**：`bin/dsh-purge.js`（CLI）、`lib/core.js`（补丁表和匹配引擎）、`lib/asset-table.js`（加密内置提示词）、`lib/redteam/`（演练台后端与工具）、`presets/redteam/` & `skills/redteam/`（红队预设和随包技能）、`client.js`（侧栏前端）。
- **运行时（`$DSH_HOME` 下）**：`prompt-inject.md`、`rules/`、`skills/`、`net-scope-allow.txt`、`redteam/`（SQLite）、`dsh-purge/`（应用状态）。

---

## 署名与许可

- **原始作者**：[`YuJunZhiXue/dsh-purge`](https://github.com/YuJunZhiXue/dsh-purge)（作者：小杨）
- **当前维护与适配**：[`ZXEB/dsh-purge`](https://github.com/ZXEB/dsh-purge)
- **开源协议**：MIT，见 [LICENSE](LICENSE)（保留原作者版权行）。按原作者要求，二开或借用代码、名称、提示词请注明出处。

本插件只修改你自己本机的 DeepSeek Harness 安装文件，演练台功能请仅用于本机、离线靶标或已获明确授权的环境；按 MIT 协议按现状提供，使用和修改产生的一切后果自行承担。

---

## Star History

<a href="https://www.star-history.com/?repos=ZXEB%2Fdsh-purge&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=ZXEB/dsh-purge&amp;type=Date&amp;theme=dark">
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=ZXEB/dsh-purge&amp;type=Date">
  </picture>
</a>
