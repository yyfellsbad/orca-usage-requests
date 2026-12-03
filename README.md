# Usage Requests — Orca Observability & Antigravity Quota Plugin

一个零第三方依赖、完全本地运行的 **Orca 右侧边栏插件**，灵感来自 [yetone/magpie](https://github.com/yetone/magpie) 的「观测 → 用量 → 请求」界面。插件直接扫描本机各 AI Coding Agent 的会话日志，无需运行外部代理或后台服务，同时集成 **Antigravity (`agy`) 同心圆额度仪表盘** 与 **Windows 一键安全切号**。

---

## 核心特性

### 1. 多 Agent 本地用量与请求观测（全平台）
- **2+3 Bento 指标总览**：Tokens（含 `in / out / cache` 明细）、估算花费（含单次均价、支持 USD / CNY 切换）、请求数（失败项一键过滤）、缓存命中率（进度条）、中位输出速度与平均 TTFT。
- **趋势图表与维度排行**：支持按 `Tokens / 花费 / 请求 / 速度 / TTFT` 切换，支持堆叠柱状图与平滑折线图，可按 `模型 / Agent / 供应商 / 模型·供应商` 拆分，点击任意柱条或排行项即可联动筛选。
- **速度榜（模型 / 供应商）**：基于真实流式首字后输出时长统计中位解码速度（`tok/s`）与平均首字延迟。
- **响应式请求明细与详情下钻**：可折叠明细卡片，窄侧边栏自动切换为双行紧凑卡片流（无横向滚动），宽屏展开为完整多列表格；点击任意请求查看完整 Token/费用/耗时/Session/错误详情，支持 RFC 4180 CSV 导出。
- **独立解析 6 类本地 Agent 日志**（Windows 同步支持自动扫描 WSL 发行版）：
  - **Claude Code** (`~/.claude/projects`)
  - **Codex** (`~/.codex/sessions`)
  - **Antigravity CLI (`agy`)** (`~/.gemini/antigravity-cli/brain` + `conversations/*.db`)
  - **DeepSeek Harness (`dsh`)** (支持多帧拼接 `.jsonl.zstd` v4)
  - **Pi** (`~/.pi/agent/sessions`)
  - **OpenCode** (`~/.local/share/opencode`)

### 2. Antigravity 额度仪表盘与底栏监控（全平台）
- **官方合规查询**：直接调用未修改的官方 CLI 命令 `agy -p /usage --output-format json --print-timeout 20s` 获取实时额度，不直接访问或逆向任何私有接口。
- **双环同心圆可视化**：外环（翡翠绿）表示 5 小时窗口，内环（天青蓝）表示每周窗口，随消耗比例自动切换预警色（≥75% 琥珀黄、≥90% 珊瑚红），并支持标题栏一键切换是否显示 **Claude and GPT models**（偏好自动持久化）。
- **底栏实时展示**：Orca 底部状态栏常驻显示当前紧迫额度（`AG 5h XX% · 7d YY%`），悬停展示完整额度与今日请求摘要，点击立即刷新，默认每 10 分钟（`600s`）后台增量自动刷新。

### 3. Antigravity 一键账号切换与进程守护（Windows）
- **零明文落盘**：通过 Win32 `advapi32.dll`（`CredRead` / `CredWrite` / `CredDelete` / `CredEnumerate`）在内存内直接拷贝 Windows 凭据管理器中的加密凭据（`gemini:antigravity` ↔ `antigravity-switch-profile:<email>`）并立即清零内存缓冲区。
- **切换前自动进程确认**：
  - 实时扫描 `Antigravity.exe`、`language_server.exe`、`agy.exe`（区分 `agy ACP (Orca/IDE)` / `agy CLI` / `agy remote-control`），并结合 60 秒非空 `conversations/*.db-wal` 与 15 秒 `transcript.jsonl` 检测活跃对话流。
  - 若仅剩空闲的 Orca `agy ACP` 且无活跃对话，点一下即可自动结束空闲 ACP 并完成切换；若有活跃对话、终端 CLI 或桌面端，则弹出进程守护条列出 PID 供确认，关闭后二次核验剩 0 进程才写入凭据；原本打开的桌面端切换后自动重开。
- **切换前自动保存原账号额度快照**：每个已保存账号卡片都会持久记录最近一次查询的 `5h / 7d` 额度、重置倒计时与刷新时间；若重置时间已过，会自动高亮显示 `5h 已重置` / `7d 已重置`。

---

## 平台兼容性

| 功能模块 | Windows | macOS | Linux |
|---|:---:|:---:|:---:|
| 本地日志解析、KPI、图表、明细与 CSV 导出 | ✅（含 WSL） | ✅ | ✅ |
| Antigravity 额度同心圆卡片与底栏监控 (`agy`) | ✅ | ✅ | ✅ |
| Antigravity 一键账号切换（凭据保险库） | ✅ | 自动隐藏 | 自动隐藏 |

> **环境要求**：Orca `>= 1.4.248`（内置 Node.js 运行时）；如需 Antigravity 额度展示，需本机已安装并登录官方 `agy` CLI。

---

## 在任意电脑上的 Orca 中安装

### 方式一：直接从 GitHub 一键安装（推荐）

在终端运行：

```bash
orca plugin install yyfellsbad/orca-usage-requests
```

由于插件包含本地日志扫描与 Worker 进程（`trusted-worker`），首次安装时 Orca 会展示权限清单并给出对应的确认指纹命令，按终端提示加上 `--approve <fingerprint>` 再执行一次即可启用：

```bash
orca plugin install yyfellsbad/orca-usage-requests --approve <终端提示的指纹>
```

安装完成后，在 Orca 右侧边栏点击 **Usage Requests** 图标打开面板（或在终端执行 `orca plugin open yyfellsbad.usage-requests`）。

后续更新：

```bash
orca plugin update yyfellsbad.usage-requests
```

### 方式二：克隆本地源码以开发模式加载

```bash
git clone https://github.com/yyfellsbad/orca-usage-requests.git
cd orca-usage-requests
orca plugin dev load .
```

---

## Antigravity 账号切换使用步骤（Windows）

1. 在侧边栏展开 **反重力额度** 卡片，点击 **「保存当前」** 将当前登录的账号备份进 Windows 凭据保险库。
2. 点击 **「+ 登新号」**（会自动备份当前号、清空活跃槽并拉起 `agy`），完成另一个账号的官方浏览器 Google OAuth 登录，再点击 **「保存当前」**。
3. 之后所有已保存账号都会展示在卡片中，**点击目标账号卡片即可切换**；切换前会自动保存原账号额度快照并在切换后校验落地身份与最新额度。

> **合规与使用说明**：
> - 本插件不充当 API 代理、不提取或转发 OAuth Token、不做自动轮换/号池负载均衡、不修改设备指纹。
> - 仅限用于个人合法订阅账号的手动按需切换；同一 Google One 家庭组下的账号在 Google 后端共享同一配额池，如需独立额度请确保账号彼此独立且不在同一家庭组内。
> - 切换账号后，如果 Orca 既有聊天标签页提示 `agy is signed in to another account`，在 Orca 的 `Settings → Accounts` 重新选择目标账号或新开聊天即可。

---

## 插件设置项

在 Orca 的插件设置页面可配置以下选项：

| 设置项 | 默认值 | 说明 |
|---|---|---|
| `defaultPeriod` | `today` | 打开侧边栏默认展示的时间段（`today` / `7d` / `30d` / `all`） |
| `refreshIntervalSec` | `600` | 后台自动增量扫描日志与刷新额度的间隔秒数（默认 10 分钟，`0` 为关闭） |
| `currency` | `USD` | 估算费用显示货币（`USD` / `CNY`） |
| `cnyRate` | `7.2` | 显示为 CNY 时使用的汇率 |
| `inUncached` | `false` | 窄屏隐藏缓存列时，`In` 列是否只显示未命中缓存的输入 Token |
| `scanWsl` | `true` | Windows 下是否同时扫描已安装 WSL 发行版内的 Agent 日志 |
| `extraLogDirs` | `""` | 自定义额外日志扫描目录（每行一条，格式 `agent=path`） |
| `agyPath` | `agy` | 官方 `agy` CLI 可执行文件名或完整路径 |

---

## 本地开发与测试

```bash
# 校验插件清单与结构
orca plugin validate .

# 运行全部单元测试（使用 Node 内置 node:test，无需 npm install）
orca plugin test .

# 热重载本地开发插件
orca plugin dev reload .
```

---

## 致谢

UI 信息架构、用量统计口径与 Antigravity 切换防冲突设计深受 [yetone/magpie](https://github.com/yetone/magpie) 启发，特此致谢。

## License

[MIT](./LICENSE)
