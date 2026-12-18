# Usage Requests — Orca Observability & Antigravity Quota Plugin

一个零第三方依赖、完全本地运行的 **Orca 右侧边栏插件**，灵感来自 [yetone/magpie](https://github.com/yetone/magpie) 的「观测 → 用量 → 请求」界面。插件直接扫描本机各 AI Coding Agent 的会话日志（含 Orca 隔离会话目录），无需运行外部代理或后台服务，同时集成 **Antigravity (`agy`) 同心圆额度仪表盘**、**7d 周期自动叫醒**、**单账号周期 Token 统计**、**活跃热力图**、**6 套主题色** 与 **Orca 联动一键切号**。

---

## 核心特性

### 1. 多 Agent 本地用量与请求观测（全平台）
- **极简 SaaS 指标总览**：支持宽屏 2+3 / 窄屏 2+2+1 紧凑布局——Tokens（含 `in / out / cache` 明细）、估算花费（含单次均价、支持 USD / CNY 切换）、请求数（红底胶囊失败徽章一键过滤）、缓存命中率（进度条）、中位输出速度与平均 TTFT。
- **响应式筛选区**：窄屏自动收纳 Agent / 账号 / 供应商 / 模型 / 状态至带计数角标的「筛选」抽屉，宽屏三列并排展示；顶栏集成无边框操作图标组与 **6 套精选主题色**（樱花粉、翡翠默认、晴海蓝、极光紫、琥珀落日、抹茶森绿，支持深浅双模式并与 Orca 设置双向同步）。
- **趋势图表与维度排行**：支持 `Tokens / 花费 / 请求 / 速度 / TTFT` 指标与柱状图/折线图切换，支持按 `模型 / Agent / 供应商 / 账号 / 模型·供应商` 拆分与点击联动筛选。
- **活跃热力图（Magpie 同款）**：默认优先聚焦 **近 3 个月（13 周）** 铺满卡片，支持标题栏秒切 **`近3月` / `半年` / `1年`** 与 **`Tokens` / `请求` / `花费`**；5 档分位数着色、精确月份锚点、今日高亮、长范围自动定位到当前月，点击任意活跃日即可直接筛选当日请求。
- **速度榜与响应式请求明细**：中位流式解码速度排行、可折叠明细列表（窄屏紧凑卡片流 / 宽屏多列表格）、点击下钻查看完整请求详情与账号归属，支持 RFC 4180 CSV 导出。
- **独立解析 6 类本地 Agent 日志**（Windows 同步支持自动扫描 WSL 发行版）：
  - **Claude Code** (`~/.claude/projects`)
  - **Codex** (`~/.codex/sessions`)
  - **Antigravity CLI (`agy`)**（自动发现 Orca 隔离目录 `agy-sessions/<hash>/brain` 与 `~/.gemini/antigravity-cli/brain` + `conversations/*.db`，并自动解析日志归属具体账号）
  - **DeepSeek Harness (`dsh`)**（支持多帧拼接 `.jsonl.zstd` v4）
  - **Pi** (`~/.pi/agent/sessions`)
  - **OpenCode** (`~/.local/share/opencode`)

### 2. Antigravity 额度仪表盘、单账号周期用量与 7d 自动叫醒（全平台）
- **官方合规查询**：直接调用未修改的官方 CLI 命令 `agy -p /usage --output-format json --print-timeout 20s` 获取实时额度，遇代理/网络瞬断（`EOF` / `connection reset`）自动退避重试一次，不直接访问或逆向任何私有接口。
- **双环同心圆可视化**：外环表示 5 小时窗口，内环表示每周窗口，随消耗比例自动切换预警色（≥75% 琥珀黄、≥90% 珊瑚红），支持标题栏一键切换是否显示 **Claude and GPT models**。
- **单账号周期内 Token 统计**：每个账号卡片下方直接展示**当前 7 天额度周期内**消耗的总 Token、请求次数与估算花费（悬停展示周期起止时间、输入/输出/缓存拆分与近 7 天滚动总计）。
- **7d 周期自动叫醒服务**：针对「7 天周期重置后未发请求不开始计新周期」的机制，支持面板一键开关 `自动叫醒`——在活跃账号每周重置后自动用轻量模型发送一次极简请求开启新周期（带 60 分钟防重复冷却），非活跃已重置账号也支持卡片一键「切号唤醒」。
- **底栏实时监控**：Orca 底部状态栏常驻显示当前紧迫额度（`AG 5h XX% · 7d YY%`），悬停展示完整额度与今日请求摘要，点击立即刷新，默认每 10 分钟（`600s`）后台增量自动刷新。

### 3. Antigravity 一键账号切换与 Orca 统一联动（Windows）
- **Orca 官方联动**：自动对接 `orca account list` / `orca account select`，在插件中点击切换会同步更新 Orca `Settings → Accounts`、后续新开会话及桌面端显示标签，不再出现标签冲突或被 Orca 切回旧号。
- **零明文落盘与进程守护**：通过 Win32 `advapi32.dll`（`CredRead` / `CredWrite` / `CredDelete` / `CredEnumerate`）在内存内直接拷贝 Windows 凭据管理器中的加密凭据（`gemini:antigravity` ↔ `antigravity-switch-profile:<email>`）并立即清零缓冲区；非联动场景下自动扫描 `Antigravity.exe` / `language_server.exe` / `agy.exe` 及活跃对话流，空闲 ACP 自动清理、桌面端切换后自动重开。
- **切换前自动保存原账号额度快照**：每个已保存账号持久记录最近一次查询的 `5h / 7d` 额度、重置倒计时与刷新时间，过期自动高亮 `5h 已重置` / `7d 已重置`。

---

## 平台兼容性

| 功能模块 | Windows | macOS | Linux |
|---|:---:|:---:|:---:|
| 本地日志解析、KPI、图表、热力图、明细与 CSV 导出 | ✅（含 WSL） | ✅ | ✅ |
| Antigravity 额度同心圆、7d 自动叫醒与底栏监控 (`agy`) | ✅ | ✅ | ✅ |
| Antigravity 一键账号切换（Orca 联动 / 凭据保险库） | ✅ | 自动隐藏 | 自动隐藏 |

> **环境要求**：Orca `>= 1.4.248`（内置 Node.js 运行时）；如需 Antigravity 额度展示与自动叫醒，需本机已安装并登录官方 `agy` CLI。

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

1. 在侧边栏展开 **反重力额度** 卡片，点击 **「保存当前」** 将当前登录的账号备份进 Windows 凭据保险库（如已在 Orca `Settings → Accounts` 登录多个账号，插件会自动识别并启用 `Orca 联动`）。
2. 如需添加新号，点击 **「+ 登新号」** 完成官方浏览器 Google OAuth 登录，再点击 **「保存当前」**。
3. 之后所有账号都会展示在卡片中（附带各自额度、重置倒计时与本周期 Token 用量），**点击目标账号卡片即可一键切换**。

> **合规与使用说明**：
> - 本插件不充当 API 代理、不提取或转发 OAuth Token、不做自动轮换/号池负载均衡、不修改设备指纹。
> - 仅限用于个人合法订阅账号的手动按需切换；同一 Google One 家庭组下的账号在 Google 后端共享同一配额池，如需独立额度请确保账号彼此独立且不在同一家庭组内。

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
| `autoWakeupModel` | `gemini-4-hydrogen-low` | 7d 重置自动叫醒使用的轻量 Gemini 模型 |
| `themeAccent` | `default` | 面板主题配色（`default` / `sakura` / `ocean` / `violet` / `amber` / `matcha`） |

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

UI 信息架构、用量统计口径、活跃热力图与 Antigravity 切换防冲突设计深受 [yetone/magpie](https://github.com/yetone/magpie) 启发，特此致谢。

## License

[MIT](./LICENSE)
