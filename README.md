# Orca Share Card

<p align="left">
  <img src="assets/icon.png" width="72" height="72" alt="Orca Share Card icon" />
</p>

将 Orca 本机或远程配对 Server 上的 Agent 对话，一键渲染为高颜值、可分享的 `2x` PNG 卡片插件。  
Render local or remote paired-server Orca agent conversations into crisp `2x` shareable PNG cards.

> **核心使用场景 / Primary Workflow**: 插件安装在 **Mac 桌面端**，worker 通过 Orca 配对通道（`orca --environment <server> agent list/read`）远程读取 **Debian/Linux Server** 上的对话，并在 Mac 本机直接预览、保存 PNG 或复制到剪贴板。  
> Install the plugin on your **Mac desktop**; the worker fetches sessions from your paired **Debian/Linux Server** over Orca's pairing channel (`orca --environment <server> agent list/read`) while rendering, saving, and copying locally on Mac.

---

## 功能特性 / Features

- **双尺寸预设 / Two layout presets**: `Chat`（`360px` 宽）与 `Post`（`560px` 宽），均以 `2x` DPR 高清 Canvas 导出 PNG。
- **独立明暗卡片主题 / Isolated Light & Dark cards**: 卡片本身可独立切换 `Light` / `Dark`，不受 Orca 宿主界面主题影响；面板 Chrome 自动跟随宿主主题。
- **6 种背景与可调画框 / 6 backdrops & adjustable mat**: `None` / `Deep Sea` / `Shallow` / `Aurora` / `Ocean` / `Sunset`，画框留白 `0..96px`（步进 `4px`），四边对称留白、**背景无多余水印字样**，卡片 caption 使用无底框的 Orca 官方原生 SVG 标识。
- **自动跟随当前会话 / Active session auto-follow**: 展开侧边栏或重新聚焦面板时，自动通过 `orca worktree ps --json`（`isActive`）匹配当前活跃工作区对应会话（无活跃工作区时回退到最近更新的会话）；手动切换下拉框后暂停自动跳动，点 Refresh 可恢复跟随。
- **完整 Markdown 渲染 / Full Markdown support**: DOM 预览与 Canvas 导出双端一致，支持标题、粗体、斜体、行内代码（含 `` **`code`** ``）、链接、引用块、无序/有序列表、GFM 管道表格（含对齐与 `\|` 转义）、围栏代码块（软换行与语言标签）及分割线。
- **预览优先的紧凑界面 / Preview-first compact UI**: 在 ~400px 窄侧边栏中卡片预览占据 **~74%** 高度；顶部压缩为紧凑工具带（机器/会话/刷新、`Turns` 弹出勾选与 `Last 2`/`Last 4`/`All` 快捷 chip、`Chat`/`Post` 与 `Light`/`Dark` 分段、`Mat` 与 `Backdrop` 弹出控件）。
- **真实用户与 Agent 标识 / Real username & agent labels**: 轮次列表不再笼统标注 `You/AI`，而是自动显示当前系统用户名（可在 `Options` 中自定义覆盖）以及具体 Agent 名称（如 `Claude`、`Antigravity`、`Codex`、`Pi`、`OpenCode`、`Gemini`）。
- **精简折叠选项 / Collapsible options**: 保存路径、默认文件名模板（支持 `{preset}`/`{theme}`/`{backdrop}`/`{date}`/`{title}`）、用户显示名、卡片标题与清晰度（`1x`/`2x`/`3x` DPR）均收进默认折叠的 `Options` 区（收起仅占一行）。
- **远程配对 Server 支持 / Remote paired-server sessions**: 顶部 `Machine` 选择器默认 `Local`，可一键切换至已配对的 Server 或输入自定义 environment 名称/ID，偏好保存在 `storage:own` 中。
- **跨平台剪贴板与优雅降级 / Cross-platform clipboard & fallback**: 自动按 `process.platform` 分发剪贴板工具；检测不到可用工具或无图形显示环境时，自动降级为落盘 `~/Downloads`。

---

## 权限与安全说明 / Permissions & Security

`orca-plugin.json` 遵循最小权限原则，仅申请以下执行级别与能力：

| 声明项 / Field | 作用 / Purpose |
| --- | --- |
| `execution: "trusted-worker"` | 在独立 Node.js worker 进程中安全调用内置 Orca CLI（`shell: false`、禁止参数注入、超时强杀进程树）、将 PNG 写入 `~/Downloads`，以及调用系统剪贴板工具。 |
| `storage:own` | 在插件私有存储中持久化你上次选择的 `Machine / Environment` 名称或 ID，以及可选的自定义用户显示名。 |
| `notifications:show` | 在 PNG 保存成功、剪贴板复制成功或触发剪贴板降级落盘时发送带插件名的系统通知。 |

- **沙箱 UI 零外网请求**：`panel/index.html` 运行在隔离的 `sandboxed-ui` 帧中，不加载任何外部字体、CDN 或第三方脚本。
- **私有库零直读**：对话数据完全通过官方 Orca CLI（`agent list` / `agent read`）读取，不直接访问 Orca 私有 SQLite/JSONL 文件。
- **参数安全校验**：`environment` 选择器拒绝以 `-` 开头的参数、控制字符与超长输入；PNG 写入前严格校验 `data:image/png;base64,` 格式、8 字节 PNG 文件头并清洗路径穿越文件名。

---

## 安装指南 / Installation

> **重要 / Note**: 本仓库为 **私有仓库 / Private repository**。安装前请确保目标机器的 Git 已配置访问 GitHub 的凭证（Orca 执行 Git 时不会交互式弹窗输入密码）。

### 0. 私有仓库 Git 凭证准备（Mac 与 Server 均适用）

- **方式 A（推荐，HTTPS + GitHub CLI）**：
  ```bash
  gh auth login
  gh auth setup-git
  ```
- **方式 B（SSH）**：确保 `ssh-agent` 已加载可访问 `github.com/aronnaxlin/orca-share-card` 的 SSH Key，并使用 `git@github.com:aronnaxlin/orca-share-card.git` 安装。

### 1. Mac 桌面端安装（推荐主路径）

**UI 安装（Orca 桌面端）**：
1. 打开 Mac 上的 **Orca**。
2. 进入 **Settings → Plugins**，选择 **从 GitHub / Git URL 安装**（Install from GitHub / Git URL）。
3. 填入 `aronnaxlin/orca-share-card`（或完整地址 `https://github.com/aronnaxlin/orca-share-card` / `git@github.com:aronnaxlin/orca-share-card.git`），版本可选 `v0.1.0`。
4. 检查弹出的权限确认框（`trusted-worker` + `storage:own` + `notifications:show`），确认无误后点击 **Approve**。
5. 安装完成后，在右侧边栏活动栏打开 **Share Card** 面板。

**CLI 安装（Mac 终端）**：
```bash
# 首次执行会返回 exit 3 (approval_required) 并打印授权摘要与 fingerprint
orca plugin install aronnaxlin/orca-share-card@v0.1.0 --json

# 核对权限后，使用 Orca 返回的真实 fingerprint 完成批准
orca plugin install aronnaxlin/orca-share-card@v0.1.0 --approve ap1-... --json
```

### 2. Server 端安装（Linux / Debian，可选）

如果也需要在无头或桌面 Linux Server 上直接安装：

```bash
# 无头 Server（orca serve）先确保插件系统已开启
orca-ide plugin system on

# 安装并按提示核对 fingerprint 后批准
orca-ide plugin install aronnaxlin/orca-share-card@v0.1.0 --json
orca-ide plugin install aronnaxlin/orca-share-card@v0.1.0 --approve ap1-... --json
```

*(提示：在 Linux 上如处于 Orca 托管终端外，请始终使用 `orca-ide` 而非裸 `orca`，避免误触发 GNOME Orca 屏幕阅读器。)*

---

## 远程会话用法（`--environment`） / Remote Sessions Usage

### 前置条件：配对 Server

在 Mac 终端确认已保存目标 Server（例如 Debian NUC）：

```bash
orca environment list
# 若尚未配对，可使用 Server 的 pairing code 添加：
orca environment add --name NUC --pairing-code "orca://pair?..."
```

### 在面板中切换机器

1. 打开右侧边栏 **Share Card** 面板。
2. 在顶部 **Machine** 下拉框中切换目标环境：
   - **Local**（默认）：读取当前机器（Mac）本地会话。
   - **Server · \<name\>**：自动列出 `orca environment list` / `orca host list` 中的所有已配对 Server，选中后 worker 会持久化该选择并立即拉取远端会话列表与正文。
   - **Custom environment…**：可手动输入任意已保存的 environment 名称、ID 或 `relayed-wsl:` 选择器。
3. 当 Mac 本地无会话但存在已配对 Server 时，面板会主动提示切换至 Server；若远端 Server 暂时离线（`remote_runtime_unavailable`），会给出明确报错且可一键切回 `Local`。

### 等效 CLI 命令 / Equivalent CLI Commands

插件 worker 在后台实际调用以下无 shell 命令：

```bash
orca --environment <env> agent list --json
orca --environment <env> agent read --json --id orca_session_id:<id> --limit 100
```

> `orca environment list --json` 始终读取本机配对存储，**不会**附带 `--environment`。

---

## 导出与剪贴板 / Export & Clipboard

面板底部默认仅保留 **两个主按钮**（路径、文件名模板、DPR 等细节收在默认折叠的 `Options` 内）：

| 按钮 / Action | 行为 / Behavior | 大小上限与细节 / Limits & Notes |
| --- | --- | --- |
| **Copy** | 写入当前运行插件那台机器的系统剪贴板 | **Linux**: 优先 `wl-copy --type image/png`（Wayland `stdin`），其次 `xclip`（X11）；<br>**macOS**: `osascript`（`read (POSIX file ...) as «class PNGf»`）；<br>**Windows**: `PowerShell -STA`（`Clipboard::SetImage`，经环境变量传临时路径）。<br>**分片与降级**: 超过 `48,000` chars 自动分片回传 worker（上限 `20 MiB`）；检测不到剪贴板工具或无显示环境（如 `Can't open display`）时，自动降级为落盘 `~/Downloads` 并在状态栏与 `Options` 中提示。 |
| **Save As…** | 调用宿主 `orca.files.saveAs` 弹出系统保存框（由 OS 记住上次目录） | 上限 `64 MiB`，仅桌面隔离帧可用（无 `files.saveAs` 时退回 worker `share.savePng` 或浏览器 `<a download>`）。 |

---

## 目录与开发自测 / Development & Verification

```text
orca-share-card/
├── assets/icon.png         # 256×256 PNG 插件图标
├── docs/release-entry.json # Orca catalog release-entry 产物 (v0.1.0)
├── panel/                  # sandboxed-ui HTML/CSS/ESM 面板与 Canvas 2D 导出器
├── src/                    # trusted-worker (TS): CLI 适配器、剪贴板适配、IPC 与单测
├── LICENSE                 # Apache-2.0
├── NOTICE                  # Lody Apache-2.0 衍生声明
├── orca-plugin.json        # Manifest v2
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
- 卡片视觉布局常数、6 种背景渐变预设、画框滑块范围与署名降级行为改编自 [Lody](https://github.com/LodyAI/Lody)（Apache-2.0），详细来源与修改说明见 [NOTICE](NOTICE)。
