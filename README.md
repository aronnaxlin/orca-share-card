# Orca Share Card

<p align="left">
  <img src="assets/icon.png" width="72" height="72" alt="Orca Share Card icon" />
</p>

将 Orca 本机或远程配对 Server 上的 Agent 对话，一键渲染为高颜值、可分享的 `2x` PNG 卡片插件。  
Render local or remote paired-server Orca agent conversations into crisp `2x` shareable PNG cards.

> **核心使用场景 / Primary Workflow**: 插件安装在 **Mac 桌面端**，worker 通过 Orca 原生 Host API 实时感知当前聚焦的工作区（本地或已配对的 **Debian/Linux Server**），经由 Orca 配对通道并行拉取远端会话与消息并在 Mac 本机即时预览、复制到剪贴板或保存 PNG。  
> Install the plugin on your **Mac desktop**; the worker uses Orca's native Host API to instantly detect the focused workspace (local or paired **Debian/Linux Server**), fetches remote sessions in parallel with in-memory caching, and renders/copies/saves locally on Mac.

---

## 功能特性 / Features

- **原生实时会话跟随 & 跨云端极速加载（v0.2.0） / Instant native active-session follow & fast cloud loading**:
  - 声明 `workspace:read` + `agent:read` 后，直接通过 Orca 原生 Electron IPC（`workspace.readContext` + `workspace.list` + `agents.list`，~5 ms）读取当前聚焦工作区及其 `hostId`（`local` / `runtime:<server>`），Mac 打开时**不再先查本机再手切**，直接定位对应云端 Server 与当前会话。
  - 订阅 `workspace.changed` 与 `agent.status.changed` 实时推送，面板声明 `whenHidden: "keep"`（隐藏不销毁、再打开 0 ms 瞬开），并带可一键暂停/恢复的 `● Auto` / `Follow` 状态徽章。
  - 合并启动为单次 `share.syncActive` 往返；worker 内置内存 SWR 缓存 + 并发去重 + `agent list` / `worktree ps` / `agent read` 并行拉取，大幅降低跨机 RTT。
- **精准区分 Bot 多会话名称（v0.2.0） / Distinct Bot & topic session names**:
  - 自动结合 `worktree ps` 的 `activity.title` 区分同一 Bot 下的多个对话（例如 `Obsidian Keeper / Home Chat` 与 `Obsidian Keeper / PaddleOCR MCP Tool Check`），不再把所有会话统称为 Bot 名；若仍重名则自动附加 Agent 名称区分。
- **全高可搜索轮次选择器 + Paste 旧消息模式（v0.2.0） / Full-height Turn Picker & Paste mode for older messages**:
  - 点击 `Turns` 展开铺满整个预览区的全高选择器（`Session` | `Paste` 双 Tab）：支持实时关键词搜索与 `<mark>` 高亮、按 Q&A 分组展示的 Exchange 卡片（每张卡片带一键 **`Share`** 按钮、3 行去 Markdown 预览、`More`/`Less` 展开与 `Shift+Click` 连选）、`Newest`/`Oldest` 排序与 `Picked` 筛选。
  - **突破 Orca CLI 100 条历史上限**：Orca CLI `agent read --limit` 最多返回最新 100 条记录（含 tool 调用）；达到上限时列表底部会提示并一键跳转 **`Paste`** 模式——在 Orca 聊天里向上翻找到很久之前的消息并 `⌘C` 复制，一键粘贴即可按同样质感渲染并导出分享卡片。
- **预览优先的紧凑界面 / Preview-first compact UI**: 在 ~400px 窄侧边栏中卡片预览占据 **~74%** 高度；底部吸底栏仅保留 **`Copy`** 和 **`Save As…`** 两个主按钮，保存相关选项（`Title`、`User` 显示名、`Quality 1x/2x/3x`、`Filename` 模板、`Fallback folder`）均收进默认折叠的一行 `Options` 区。
- **双尺寸预设 & 独立明暗卡片主题 / Two presets & isolated themes**: `Chat`（`360px`）与 `Post`（`560px`），卡片独立切换 `Light` / `Dark`，6 种背景预设（`None` / `Deep Sea` / `Shallow` / `Aurora` / `Ocean` / `Sunset`）+ `0..96px` 对称画框留白、无背景多余水印、无底框 Orca 官方原生 SVG 标识。
- **完整 Markdown 渲染 / Full Markdown support**: DOM 预览与 Canvas 导出双端一致，支持标题、粗体、斜体、行内代码（含 `` **`code`** ``）、链接、引用块、无序/有序列表、GFM 管道表格（含对齐与 `\|` 转义）、围栏代码块（软换行与语言标签）及分割线。
- **真实用户与 Agent 标识 / Real username & agent labels**: 自动显示当前系统用户名（可在 `Options` 覆盖）与具体 Agent 名称（`Claude`、`Antigravity`、`Codex`、`Pi`、`OpenCode`、`Gemini` 等）。
- **跨平台剪贴板与优雅降级 / Cross-platform clipboard & fallback**: Linux（`wl-copy` / `xclip`）、macOS（`osascript`）、Windows（`PowerShell -STA`），不可用时优雅降级为落盘 `~/Downloads`。

---

## 权限与安全说明 / Permissions & Security

`orca-plugin.json` 遵循最小权限原则（`v0.2.0` 新增两项**只读**能力以实现原生实时跟随）：

| 声明项 / Field | 作用 / Purpose |
| --- | --- |
| `execution: "trusted-worker"` | 在独立 Node.js worker 进程中安全调用内置 Orca CLI（`shell: false`、禁止参数注入、超时强杀进程树）、将 PNG 写入 `~/Downloads`，以及调用系统剪贴板工具。 |
| `storage:own` | 在插件私有存储中持久化你上次手动选择的 `Machine / Environment` 与可选自定义用户显示名。 |
| `notifications:show` | 在 PNG 保存成功、剪贴板复制成功或触发剪贴板降级落盘时发送带插件名的系统通知。 |
| `workspace:read` *(v0.2.0 新增，只读)* | 通过 `workspace.readContext`、`workspace.list`、`project.list` 与 `workspace.changed` 事件实时读取当前聚焦工作区及其所在机器（`local` / `runtime:<server>`），不做任何写操作。 |
| `agent:read` *(v0.2.0 新增，只读)* | 通过 `agents.list` 与 `agent.status.changed` 事件读取当前工作区活跃 Agent 的 `sessionId` 并在回复结束时刷新缓存，不做任何启动或写入操作。 |

- **沙箱 UI 零外网请求**：`panel/index.html` 运行在隔离的 `sandboxed-ui` 帧中，不加载任何外部字体、CDN 或第三方脚本；全界面零 `innerHTML` 拼接。
- **私有库零直读**：对话正文完全通过官方 Orca CLI（`agent list` / `worktree ps` / `agent read`）读取，不直接访问 Orca 私有 SQLite/JSONL 文件。
- **参数与 PNG 严格校验**：`environment` 选择器拒绝 `-` 开头参数、控制字符与超长输入；PNG 写入前校验 `data:image/png;base64,` 格式、8 字节 PNG 文件头并清洗路径穿越文件名。

---

## 安装与升级指南 / Installation & Upgrade

> **重要 / Note**: 本仓库为 **私有仓库 / Private repository**。安装/更新前请确保目标机器的 Git 已配置访问 GitHub 的凭证（`gh auth login && gh auth setup-git`，或加载可访问仓库的 SSH Key）。

### 1. Mac 桌面端新装（推荐主路径）

**UI 安装（Orca 桌面端）**：
1. 打开 Mac 上的 **Orca**（要求 `Orca >= 1.4.291`）。
2. 进入 **Settings → Plugins → 从 GitHub / Git URL 安装**（Install from GitHub / Git URL）。
3. 填入 `aronnaxlin/orca-share-card`（或完整地址 `https://github.com/aronnaxlin/orca-share-card` / `git@github.com:aronnaxlin/orca-share-card.git`），版本可选 `v0.2.0`。
4. 检查弹出的权限确认框（`trusted-worker` + `storage:own` + `notifications:show` + 只读 `workspace:read` + 只读 `agent:read`），确认后点击 **Approve**。
5. 在右侧边栏活动栏打开 **Share Card** 面板，即会自动跟随当前打开的云端 Server 或本机会话。

**CLI 安装（Mac 终端）**：
```bash
# 首次执行返回 exit 3 (approval_required) 并打印授权摘要与 fingerprint
orca plugin install aronnaxlin/orca-share-card@v0.2.0 --json

# 核对权限后，使用 Orca 返回的真实 fingerprint 完成批准
orca plugin install aronnaxlin/orca-share-card@v0.2.0 --approve ap1-... --json
```

### 2. 从 v0.1.0 升级到 v0.2.0

因 `v0.2.0` 新增了只读能力 `workspace:read` 和 `agent:read`，更新时 Orca 会弹出一次权限复审（re-consent）：

- **UI 更新**：Orca → **Settings → Plugins** → 找到 **Share Card** → 点击 **Update** → 核对新增的两项只读权限后点击 **Approve**。
- **CLI 更新**：
  ```bash
  orca plugin update aronnaxlin.share-card --json
  # 按返回的新 fingerprint 核对权限后批准：
  orca plugin update aronnaxlin.share-card --approve ap1-... --json
  ```

### 3. Server 端安装（Linux / Debian，可选）

```bash
orca-ide plugin system on
orca-ide plugin install aronnaxlin/orca-share-card@v0.2.0 --json
orca-ide plugin install aronnaxlin/orca-share-card@v0.2.0 --approve ap1-... --json
```

*(Linux 上在 Orca 托管终端外请始终使用 `orca-ide` 而非裸 `orca`，避免误触发 GNOME Orca 屏幕阅读器。)*

---

## 远程会话用法（`--environment`） / Remote Sessions Usage

1. 确认 Mac 已配对目标 Server：
   ```bash
   orca environment list
   # 若尚未配对：
   orca environment add --name Memoh --pairing-code "orca://pair?..."
   ```
2. 打开任意云端 Server 上的工作区或 Bot 对话（例如 `Memoh` 上的 `Obsidian Keeper / PaddleOCR MCP Tool Check`），再展开右侧 **Share Card**：
   - `● Auto` 开启时，插件会通过 `workspace.list` 的 `hostId` (`runtime:<id>`) 直接映射至对应 Server 并同步该会话，无需手动切换。
   - 若手动在左上角切换机器或会话，`● Auto` 自动切为暂停态 `Follow`；再次点击 `Follow` 即可立刻回到当前打开的对话（命中缓存时瞬切）。
   - 下拉框也支持选择 **Custom…** 输入任意已保存环境名、ID 或 `relayed-wsl:` 选择器。

---

## 导出与剪贴板 / Export & Clipboard

| 按钮 / Action | 行为 / Behavior | 大小上限与细节 / Limits & Notes |
| --- | --- | --- |
| **Copy** | 写入当前运行插件那台机器的系统剪贴板 | **Linux**: 优先 `wl-copy --type image/png`（Wayland `stdin`），其次 `xclip`（X11）；<br>**macOS**: `osascript`（`read (POSIX file ...) as «class PNGf»`）；<br>**Windows**: `PowerShell -STA`（`Clipboard::SetImage`，经环境变量传临时路径）。<br>**分片与降级**: 超过 `48,000` chars 自动分片回传 worker（上限 `20 MiB`）；无剪贴板工具或无显示环境时自动降级为落盘 `~/Downloads`。 |
| **Save As…** | 调用宿主 `orca.files.saveAs` 弹出系统保存框（由 OS 记住上次目录） | 上限 `64 MiB`，仅桌面隔离帧可用（无 `files.saveAs` 时退回 worker `share.savePng` 或浏览器 `<a download>`）。 |

---

## 目录与开发自测 / Development & Verification

```text
orca-share-card/
├── assets/icon.png         # 256×256 PNG 插件图标（官方 Orca SVG 无底框）
├── docs/release-entry.json # Orca catalog release-entry 产物 (v0.2.0)
├── panel/                  # sandboxed-ui HTML/CSS/ESM 面板、全高轮次选择器与 Canvas 2D 导出器
├── src/                    # trusted-worker (TS): Host API 跟随、SWR 缓存、CLI 适配器、剪贴板与单测
├── LICENSE                 # Apache-2.0
├── NOTICE                  # Lody Apache-2.0 衍生声明
├── orca-plugin.json        # Manifest v2 (engines.orca >= 1.4.291)
└── tsconfig.json
```

验证命令：

```bash
orca-ide plugin validate . --json
orca-ide plugin test . --json
orca-ide plugin check . --json
orca-ide plugin inspect . --json
```

---

## 许可证与致谢 / License & Attribution

- 本插件基于 **Apache License, Version 2.0** 开源（见 [LICENSE](LICENSE)）。
- 卡片视觉布局常数、6 种背景渐变预设与画框滑块范围改编自 [Lody](https://github.com/LodyAI/Lody)（Apache-2.0），详细来源与修改说明见 [NOTICE](NOTICE)。
