# Powertools (AGY & Codex) — Orca Plugin

本地只读、零联网、零凭据接触的 Orca 插件，为 **Antigravity (`agy`)** 与 **Codex (`codex`)** 提供接近 `agy-powertools` 体验的上下文监控、KV 缓存健康诊断、逐轮请求明细、官方额度匀速节奏与用量统计。

## 核心功能

1. **状态栏双指示器**
   - **上下文 & KV 缓存**：常驻显示当前聚焦会话引擎（`AGY` / `CDX`）、上下文占用量与百分比、最新 KV 缓存命中率；支持按设置阈值变色预警（偏高 / 危险 / 短间隔掉缓存告警）。
   - **双引擎额度 & 实时速度**：常驻显示 Antigravity 与 Codex 5 小时额度占用，以及运行时的实时生成 TPS。
2. **上下文 / KV 面板 (`Context & KV`)**
   - 圆形上下文水位环、压缩次数统计、最新 vs 均值的 KV 命中率、TPS 与首字耗时（TTFT）。
   - 上下文构成拆解：Antigravity 优先通过只读方式解析本地 SQLite `gen_metadata`（精确区分 System Prompt / Skills / Tools / Chat Messages / 剩余窗口），无 SQLite 或 Codex 会话则精确展示 KV 缓存命中 / 新增未命中输入 / 缓存写入 / 剩余窗口。
   - **逐轮双曲线 SVG 图**：同屏展示上下文占用变化、压缩垂直标记、KV 命中率走势以及短间隔掉缓存红点告警。
   - 支持一键跳转关联终端（`↗`）与安全导出当前会话为 Markdown（通过 `orca.files.saveAs`）。
3. **请求明细审计 (`Requests`)**
   - 支持按 `全部 / 掉缓存 / 压缩 / 切模型` 筛选每一轮请求，完整核对未命中输入、缓存命中、输出+思考 Token、TPS 与参考费用。
4. **额度匀速节奏 (`Quotas`)**
   - 展示 Antigravity（Gemini 与 Claude/GPT 池）及 Codex 5 小时 / 7 天窗口用量、重置倒计时，并在 7 天进度条上绘制 **7 天匀速参考刻度线**。
5. **统计总览 (`Overview`)**
   - 支持切换 `今日 / 近 7 天 / 近 30 天` 与引擎筛选（`全部 / AGY / Codex`），汇总请求次数、Token 总量、平均 KV 命中率、缓存节省参考金额、7 天柱状分布与常用模型排行。

## 合规与隐私边界声明（ToS & Security）

- **100% 本地只读**：不修改任何 Orca / Antigravity / Codex 安装文件或 `app.asar`，不使用 CDP / DOM 注入。
- **零凭据读取**：绝不读取、存储或导出任何 OAuth Token、Refresh Token、API Key、系统凭据管理器或 `auth.json`。
- **零外部联网**：不发起任何外网请求（内置主流模型参考费率与上下文窗口表；额度信息仅通过 Orca 官方 CLI `orca account list --json` 与本地 Codex rollout 日志读取）。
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
