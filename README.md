# dsh-ciel（夏尔）

<!-- ciel-doc: current -->

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的纯顾问插件。主模型先探查，再调用 `ask_advisor` 获取不同思路、先例、陷阱和验证目标；顾问不写计划、不执行代码，主模型负责核实和最终结果。

[English](README.en.md) · [文档](docs/index.md) · [安全说明](SECURITY.md) · [历史变更](CHANGELOG.md)

## 安装与使用

当前版本：**[0.24.0](https://github.com/higekibaka/dsh-ciel/releases/tag/v0.24.0)** · [npm](https://www.npmjs.com/package/dsh-ciel/v/0.24.0)。

本版要求 **DSH >=0.2.0-rc.2**（兼容 `0.2.1` 与 `0.2.2-rc.1+`），Node.js 为 `^22.19.0 || >=24.0.0`。桌面版可在当前 GUI 中要求代理通过 `plugin_manager` 安装 `dsh-ciel@0.24.0`。CLI 用户在目标 profile 执行：

```sh
dsh plugin --profile <目标-profile> add dsh-ciel@0.24.0
```

包更新后按安装结果提示重启 DSH 并刷新界面；不承诺自动热更新。**0.21.0+ 移除了批注评审及收件箱，旧评审文件保留但本版不能打开**；需要这些功能时先不要升级。升级前保留 profile 配置备份；本版不会自动清理旧评审配置，也不要删除共用的 Gemini Decision 连接配置。详见[升级与兼容说明](docs/compatibility-017.md)。

在目标 DSH profile 中安装匹配的插件包；使用桌面版时不要并行启动另一个 Web profile。在 **插件 → 夏尔 Ciel** 详情页的内联配置里选择已经注册的顾问提供方和模型并保存。默认路由不会自动配置提供方或凭据。

本版新增的咨询参数、Gemini Decision v2 检查和侧栏功能见[变更日志](CHANGELOG.md)。

## 咨询与追问

1. 先读取环境或搜索资料，再向 `ask_advisor` 提交非空的 `question`（具体问题）和 `context`（已核实的背景）。
2. 可用 `constraints` 列出最多 6 条硬约束，用 `newFacts` 列出上次咨询后核实的新事实（最多 6 条）。`focus` 任选 `alternatives`（替代方案）、`pitfalls`（陷阱）、`prior-art`（先例）或 `evaluation`（评估维度）。追问或指定方向时，顾问会优先给出 2～4 条针对性建议。
3. 在工具卡片点击标题，跳到右侧栏的对应建议，或切换本会话的其他咨询记录。独立核实主张，在最终方案中说明取舍。

使用协议要求每个规划阶段至多一次发散咨询，另可有至多两次携带新事实的定向追问。运行时按父代理的真实回合计数，不猜测语义上的规划阶段：`maxCallsPerTurn` 默认三次，同时禁止并行咨询，并按配置要求先探查、追问间隔内做独立工作。准入拒绝不占额度；准入后的提供方失败或取消仍占一次咨询额度，宿主传输重试不额外扣咨询次数。

只有已成功返回的独立工具调用才计入探查。`todo_write` 和 `exit_plan_mode` 只触发规划提醒，不算探查。默认可复用本会话的探查结果；将 `explorationScope` 设为 `turn` 后，每回合都须重新探查。追问前的独立工作必须在上次顾问返回后才发起，提前并行发出的读取不算。

每次咨询只创建一个无工具子代理；**网络失败重试交给宿主提供方策略**，所有尝试共享咨询总时限。Ciel 不再设置底层请求次数上限，避免第一次 `fetch failed` 后宿主重试被误取消。总时限和单次输出上限都不是费用上限；失败或取消后 Ciel 不自动重新咨询。

## 当前范围与旧数据

工具卡片和侧栏共用同一套建议解析规则。解析器先去掉 Ciel 附加的检查头，再识别 `## [high]`、`## [mid]`、`## [low]` 等标题，忽略反引号或波浪号代码围栏内的伪标题，也能识别部分非标准标题和中文字段。首个建议标题之前的说明单独保留为 `preamble`（最多 1,200 字符），例如顾问声明无法核实最新版本；没有标题时不提取前言。

顾问输出先脱敏再解析。`recordStatus` 区分已保存（`saved`）、脱敏后保存（`redacted`）和未写入（`not-saved`）。未写入或侧栏不可用时，卡片直接展示完整的安全文本。`cielAdvisor` 提供四个只读接口：`readAdvice`、`callModelUsage`、`listSessionAdvice` 和 `decisionCredentialStatus`。读取历史和检查凭据状态都不调用模型。

批注评审、批评者执行、证据抓取、评审收件箱、批注草稿与私有评审/PTC 运行时均已移除。旧 `/advise` 命令不再注册。磁盘上的旧 review/evidence/feedback/inbox 数据**保留但不再使用**：不读取、不迁移、不删除。侧栏只列出指定会话最近的建议记录（最多 50 条），不提供跨会话列表、旧命令用量查询或自动清理。

## 配置

修改仅在显式保存后生效。版本校验拒绝覆盖其他位置的新修改；保存失败保留草稿。同页设置导航保留草稿，刷新不保留。支持的宿主使用 Profile 入口 `advisor`；旧 `ciel` 命名空间的迁移仅作为历史兼容说明，不代表支持旧宿主，参见[设置兼容说明](docs/compatibility-017.md)。

| 字段 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 启用顾问调用；关闭会取消在途调用。 |
| `provider` | `kimi-coding` | 已注册的 DSH 提供方路由。 |
| `model` | `kimi-for-coding` | 顾问模型 ID。 |
| `reasoningEffort` | `provider` | 跟随提供方默认，或选择模型支持的思考深度。 |
| `maxTokens` | `4096` | 单次响应的输出上限。 |
| `maxCallsPerTurn` | `3` | 每个父代理回合的咨询上限（1–20）。 |
| `requireExploration` | `true` | 首次咨询前要求已成功完成独立探查。 |
| `explorationScope` | `session` | 探查范围：整个会话（`session`）或当前回合（`turn`）。 |
| `enforceFollowupGap` | `true` | 追问前要求在上次回答后开展并完成新的独立工作。 |
| `planReminderEnabled` | `true` | 尚未咨询时，在开始规划后提醒一次。 |
| `guidanceEnabled` | `true` | 注入顾问使用协议。 |
| `advisorTimeoutSeconds` | `180` | 单次咨询总时限（10–600 秒）。 |
| `advisorDecisionEnabled` | `false` | 顾问回答后，向 Decision 接口发送本次咨询材料和入选建议进行检查。 |
| `decisionCheckDepth` | `standard` | `standard` 做多轴检查，`quick` 只核对背景关系与硬约束。 |
| `decisionTimeoutSeconds` | `10` | 每次 Decision 请求的时限（2～30 秒）。事前判断最多 4 秒，事后检查还受咨询剩余时间限制。 |
| `decisionReminderEnabled` | `false` | 独立开关：允许在咨询前将最新用户消息原文（最多 6,000 字符）发送至所配置的 Decision 接口，判断是否需要规划提醒。 |
| `decisionEffortRoutingEnabled` | `false` | 仅在 `reasoningEffort` 为 `provider` 且本回合已有推荐档位时调整思考深度。 |
| `decisionApiKey` | 未设置 | 原生秘密设置；设置读取不回传密钥。 |
| `decisionEndpoint` | `https://generativelanguage.googleapis.com/v1beta/decisions` | 可信且兼容 Gemini Decisions 的 HTTPS 接口。 |
| `decisionModel` | `gemini-decision-1` | Gemini Decision 模型 ID。 |

## 可选 Gemini Decision 检查

**事后检查与咨询前提醒是两个独立的外发开关，默认都关闭。** 设置页通过 `decisionCredentialStatus({})` 在本地检查接口、模型、密钥格式和来源，不联网、不返回密钥。显示就绪不代表已验证远端权限。

### 回答后：Gemini Decision v2

开启 `advisorDecisionEnabled` 后，每次咨询至多发送一次批量请求。问题、背景、硬约束、新事实和前 6 条建议中符合条件的完整段落分别作为 `input` 文本块，共享 96 KiB 的 UTF-8 预算。缺少 `framing`、疑似含凭据或超出预算的建议会逐条跳过；问题或背景疑似含凭据则整批跳过。

- `quick` 判断背景是否支持建议、与建议冲突或依据不足，并把每条入选建议与每条有效硬约束逐一比对。若发现约束冲突（constraint collision），`conflictingConstraints` 会标明具体约束，例如 `k1: 不新增运行时依赖`。
- `standard` 还检查适用前提及其依据、未经证实的细节、是否越界给出步骤或代码，以及验证目标能否实际检验建议。`inputCoaching` 会提示提问是否在请求批准草案或缺少环境事实。

检查只依据所给材料，不查证外部事实，也不改写建议。可展开查看各项测量；语义概率不是事实正确率。超时、失败或安全拦截时保留脱敏后的回答并标明状态。历史 v1 与 v2 结果只展示，不重新请求。

### 咨询前：语义规划提醒

`decisionReminderEnabled` 默认关闭。开启后，Ciel 会在回合开始时进行本地筛查。即使没有调用 `ask_advisor`，Ciel 也可能将最新用户消息原文（最多 6,000 字符）发送至所配置的 Decision 接口。超长消息只取开头，不会改写成任务摘要。这项后台判断取 `decisionTimeoutSeconds` 与 4 秒中的较小值，不阻塞主请求。若任务只是机械操作，或查看本地环境就能得出答案，它可以省去规划提醒。普通规划提醒 `planReminderEnabled` 本身不会触发外发。另开 `decisionEffortRoutingEnabled` 后，若任务既有多种可选方案又很难撤销，画像可推荐 `high`；没有可用画像或已手动选档时保持原设置。

### 接口与密钥

自定义接口会收到所配置的密钥和原文。只有完整匹配默认官方接口时才会按 DSH 凭据（`GEMINI_API_KEY` → `GOOGLE_API_KEY`）、launchEnvironment、进程环境变量的顺序回退；自定义接口永不继承这些凭据。必须使用 HTTPS；带用户名密码、查询参数或片段的 URL 及重定向会被拒绝。本地配置不是加密保险库，详见[安全说明](SECURITY.md)。

### 从旧版（Jev）升级

自 0.23.0 起，顾问建议检查改由 Google Gemini Decisions API 提供，这是更换服务提供方而不是改名。旧的 4 个配置项（`advisorJevEnabled`、`jevApiKey`、`jevEndpoint`、`jevModel`）**不再被读取，也不会自动迁移或从磁盘删除**：它们不会变成 Gemini 配置，也不会被当作凭据使用。TypeSafe / Jev 密钥与 Gemini API Key 互不通用，需要重新填写 `decisionApiKey`（或让 DSH 凭据提供 `GEMINI_API_KEY` / `GOOGLE_API_KEY`），并且检查默认关闭、需要重新开启。历史顾问记录中旧的 `jev` 字段仍可只读查看，界面会标注为「历史 Jev 顾问建议检查（旧版，仅只读）」，不会据此重新发起检查。Gemini Decisions API 目前处于 EAP 阶段，仅 Gemini Developer API 的 `v1beta/decisions` 与 `gemini-decision-1` 可用；没有 EAP 权限时检查返回明确的失败状态，不影响顾问原文。

## 开发检查

依赖已经就绪时执行：

```sh
pnpm test
pnpm check:client
pnpm check:docs
node scripts/check-publication.mjs --include-untracked
node scripts/check-publication.mjs --package
```

以上是可复现的检查入口，不代表所有宿主和浏览器均已验收。原生离线集成检查需要已构建的 DSH checkout，见[文档索引](docs/index.md)。
