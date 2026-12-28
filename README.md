# TokenLens for Orca

在 Orca 中查看 **Codex** 和 **Antigravity（AGY）** 的上下文构成、KV 缓存命中率、请求耗时、额度与用量趋势。

**独立维护声明**　本项目由社区独立维护，与 [Sonichigo/TokenLens](https://github.com/Sonichigo/tokenlens) 无隶属关系，也未获该项目或 Orca 官方背书。AGY 数据库和 Protobuf 解析涉及 [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools) 的实现，版权和许可见 [第三方声明](THIRD_PARTY_NOTICES.md)。

TokenLens for Orca is an independently maintained community plugin for monitoring Codex and Antigravity sessions. It is unaffiliated with Sonichigo/TokenLens and is not endorsed by Orca.

原显示名为 Powertools (AGY & Codex)。为兼容现有安装，插件 ID 保留为 `agy-codex-powertools`，刷新命令 ID 保留为 `powertools.refresh`。

## 核心功能

1. **状态栏双指示器**
   - **上下文 & KV 缓存**：常驻显示当前聚焦会话引擎（`AGY` / `CDX`）、上下文占用量与百分比、最新 KV 缓存命中率；支持按设置阈值变色预警（偏高 / 危险 / 短间隔掉缓存告警）。
   - **双引擎额度 & 实时速度**：常驻显示 Antigravity 与 Codex 5 小时额度占用，以及运行时的实时生成 TPS。
2. **上下文 / KV 面板 (`Context & KV`)**
   - 圆形上下文水位环、压缩次数统计、最新 vs 均值的 KV 命中率、TPS 与首字耗时（TTFT）。
   - **上下文构成**按已用 Token 计算对话、工具、Skills 和系统指令等占比。AGY 优先按 SQLite 分类数据折算，Codex 和缺少分类数据的 AGY 会话按日志可见文本估算。未识别的技能不会单列。
   - **逐轮双曲线 SVG 图**：同屏展示上下文占用变化、压缩垂直标记、KV 命中率走势以及短间隔掉缓存红点告警。
   - 支持一键跳转关联终端（`↗`）与安全导出当前会话为 Markdown（通过 `orca.files.saveAs`）。
3. **请求明细审计 (`Requests`)**
   - 支持按 `全部 / 掉缓存 / 压缩 / 切模型` 筛选每一轮请求，完整核对未命中输入、缓存命中、输出+思考 Token、TPS 与参考费用。
4. **额度匀速节奏 (`Quotas`)**
   - 展示 Antigravity（Gemini 与 Claude/GPT 池）及 Codex 5 小时 / 7 天窗口用量、重置倒计时，并在 7 天进度条上绘制 **7 天匀速参考刻度线**。
5. **统计总览 (`Overview`)**
   - 支持切换 `今日 / 近 7 天 / 近 30 天` 与引擎筛选（`全部 / AGY / Codex`），汇总请求次数、Token 总量、平均 KV 命中率、缓存节省参考金额、7 天柱状分布与常用模型排行。

## 加载方式

首次打开时优先加载当前工作区的活跃会话，后台分批补齐历史记录。加载提示消失前，统计仅覆盖已加载的会话。Codex 日志追加时增量解析，AGY 仅数据库变化时复用缓存的日志步骤。

## 数据与权限

- **100% 本地只读**：不修改任何 Orca / Antigravity / Codex 安装文件或 `app.asar`，不使用 CDP / DOM 注入。
- 插件以 `trusted-worker` 运行，解析本地会话内容。日志和导出的 Markdown 可能包含敏感信息，分享前请检查。
- 额度通过 Orca CLI 的 `orca account list --json` 获取，可包含账号标识。Codex 也可使用本地日志中的额度记录。费用根据内置参考价估算。
- **读取的本地路径**：
  - Antigravity：`~/.gemini/antigravity*/brain/**`、`<Orca 数据目录>/agy-sessions/*/brain/**`、`.../conversations/*.db`（严格只读、临时目录安全镜像不写入原目录）、`<Orca 数据目录>/antigravity-{chat,accounts}/**`。
  - Codex：`~/.codex/sessions/**/*.jsonl`（或 `CODEX_HOME/sessions`）、`<Orca 数据目录>/codex-{runtime-home,accounts}/**/sessions/**/*.jsonl`。

## 本地验证、加载与卸载

```powershell
# 校验清单与宿主 API 调用
orca plugin validate . --json

# 运行单元测试与 Worker 测试
orca plugin test . --json

# 检查 Worker 与配置健康度
orca plugin check . --json

# 查看插件申请的权限清单
orca plugin inspect . --json

# 以开发插件方式加载（需手动确认权限指纹后再传 --approve）
orca plugin dev load . --json

# 卸载开发插件
orca plugin dev unload . --json
```

### 跟随 Orca 对话标签页

选择全部 Agent 时，TokenLens 每 250 ms 通过 SQLite 检查一次当前工作区的活动对话，切换 Codex 和 Antigravity 标签页无需发送新消息。手动选择历史会话会保持到下次切换对话。单一 Agent 筛选仍然生效。

此功能依赖 Orca 1.4.309 本地默认配置的内部 SQLite 结构。插件只读查询 profile-state.db 中的活动标签组和 agent-session-domain.db 中的会话标识，不修改数据库。复用只读连接和预编译查询，数据库版本变化时更新对应缓存，插件停用时关闭连接。未能匹配时保留原选择或按原有规则排序。新对话需有可解析的本地记录。

Windows 版还会启动一个隐藏的 PowerShell 辅助进程，通过 UI Automation 读取 Orca 标签页的选中状态和标题。标题能唯一匹配当前工作区的会话时，面板会提前切换，再通过 SQLite 校验。遇到同名会话、界面结构变化或辅助进程不可用时，仍可通过 SQLite 跟随标签页。

## v0.4.4 更新

- 修复状态栏 KV 倒计时跳秒问题：拆出纯内存 `buildCacheStatusBarItem` 并在 Worker 中增加按需启停、整秒相位对齐的轻量 `setTimeout` 链，仅在 AGY / DSH 活跃缓存未过期时按 1 秒平滑递减推送 `cache` 状态栏项，不触发文件扫描或配额查询；归零、切换到 Codex / 无缓存会话或停用插件时自动停表。

## v0.4.3 更新

- 支持跟随 Bot 文件夹工作区对话切换（适配 `activeTabId` 为空时的 `unifiedTabs.lastFocusedAt` 与 `bots` 文档回退，并识别 Bot 标签页 UIA 标题与侧边栏切换）。
- 修复 Windows 下 `bun-aot/orca-runtime.exe` 运行环境无法定位 `resources/bin/orca.exe` 导致额度 CLI 调用失败的问题。
- 提升后台刷新稳定性：为宿主 RPC 与状态栏更新增加超时保护、增量扫描改为异步分片让出事件循环、容忍 Codex 日志并发写入瞬态竞争、降低 SQLite 锁等待并增强 UIA 辅助进程的退避与自动重启。
- 修复面板会话下拉框切换后失焦延迟刷新、热力图悬停边界异常，并在面板重新可见时自动刷新快照。

## v0.4.2 更新

- 移除面板底部的只读、额度和费用说明文字，减少视觉噪声。

## v0.4.1 更新

- 子代理区域默认折叠，点击标题后可以展开查看子代理列表。

## v0.4.0 更新

- Orca 底部状态栏新增 KV Cache Timer。AGY 显示估算倒计时，DSH 显示较长时间范围的估算倒计时，登录版 Codex 显示长期缓存状态。
- 缓存计时随活动标签页和现有 250ms 状态同步更新，临近估算期限时显示提醒色。

## v0.3.0 更新

- 新增 DeepSeek Harness 支持，可查看上下文占用与组成估算、KV 命中率、首个 Token 延迟和逐轮 TPS。
- 支持从本地记录识别 DeepSeek Harness 子代理和上下文压缩事件，并将用量纳入 Overview 热力图。
- 修复手动刷新时可能出现的 `Invalid input` 错误，保留当前会话和筛选条件。

## v0.2.0 更新

- 在 Context & KV 中查看子代理各自的上下文、KV 命中率和 TPS。识别依赖本地日志中的父子关联和子会话记录。
- 逐轮图新增 TPS 右轴。上下文分类默认收起子项，点击可查看明细。
- Overview 新增 42 天 Token 用量热力图，包含缓存读取，与官方额度消耗口径不同。
- AGY 压缩完成后更新计数。可估算时用 ≈ 标注上下文占用，下一次推理后用实测值校准。

## DeepSeek Harness（DSH）

自动读取 `~/.dsh/sessions` 下的 v4 JSONL 和 Zstandard 压缩会话。自定义目录可通过 Orca 进程的 `DSH_HOME` 指定。压缩格式需要宿主 Node 支持 Zstandard。可在 Context & KV、Requests 和 Overview 中筛选 DSH。模型首次报告用量后会话才会出现。

上下文按未缓存输入、缓存读取和写入合计。TPS 按首个流式内容片段到消息结束的时间估算，包含推理输出。按可见的对话、系统提示词、技能、工具定义与结果估算上下文构成，未能归类的部分单独显示。支持子代理及团队成员关联，识别摘要压缩与裁剪事件。压缩后等待下一次用量报告。DSH 不参与费用和额度估算。

如果安装了 [dsh-cost-meter](https://github.com/Han-1413141/dsh-cost-meter)，Quotas 会只读复用本地账本中的历史对账余额、记录时间和最近有记录日期的估算费用。账本覆盖范围取决于插件运行的 DSH 配置。TokenLens 不主动请求余额接口，不把账本用量重复计入 Overview。

DSH 的事件处理参考 [dsh-context v0.88.0](https://github.com/bowenliang123/dsh-context/tree/v0.88.0/src/host) 的流式计时、会话用量与多代理关联逻辑，无需运行该插件。
