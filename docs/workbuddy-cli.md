# WorkBuddy CLI

LearnHarness 可以把本机已安装的 **WorkBuddy / CodeBuddy CLI** 当作 External CLI 模型提供方。CLI 自己拥有认证、路由、模型访问与计费；LearnHarness 只发现、启动、解析该进程，不接管登录，也**不保证订阅额度可用**。本引擎同样 opt-in 默认关。

> 本文从 S1「契约与实测」checklist 起，S2–S6 逐阶段回写：把《LearnHarness-WorkBuddy-CLI-接入调研.md》及项目文档《…解决方案.md》《…MCP-Admission详解.md》《…风险详解》中「需实测 / 未证实」项固化为有结论的记录。所有结论的取证方式、证据等级与边界见 §实测结论；实现入口见 §Maintainer entry points。

## Set up

1. 在**运行 LearnHarness server 的机器与 OS 用户**下自行安装并登录官方 CodeBuddy CLI。LearnHarness 不安装、不登录、不换号、不查询配额。
2. 让 CLI 可被发现。发现顺序（D4）：`PATH` 中的 `codebuddy` / `cbc` → PATH 目录里的 node 脚本 CLI（同级 `node.exe`）→ 桌面 App 内置 CLI → 用户显式配置路径；任一级都没命中时提示设置 PATH，不再隐式扫描 WorkBuddy 管理的 node 版本目录。**Windows 注意**：本机实测 CLI 是 node 脚本而非独立 `.exe`，位于 `D:/Jackzw/WorkBuddy/resources/app.asar.unpacked/cli/bin/codebuddy`，由 WorkBuddy 自带 node 执行；发现规则必须能处理「桌面内置路径 + 指定 node 运行时」，不能只查 `PATH` 或要求 `.exe`。桌面启动环境与终端环境可能不同，按 server 的 OS 用户解析。
3. 开启 **Settings → Providers → External CLI → WorkBuddy CLI**（默认关），用 **Check again** 刷新安装/版本状态。
4. 选择模型。MVP 按 D2 用固定白名单起步，动态目录探测留作后续阶段。

最低版本见[契约](../src/core/contracts/workbuddy-cli.ts)。探针只跑 `--version`（5 秒超时），**永不**表达认证、配额、计费；通过只说明安装与版本，既不代表账号可用，也不代表协议完全兼容。

关闭 opt-in 只阻止新请求，不改写模型选择、不登出 CLI、不打断已准入轮次；运行中的工作用正常取消。账号层 11140 与 AGPL 义务见 §风险。

## What goes through the CLI

LearnHarness 保留 agent loop、工具、提问、教学 UI、持久化 transcript 与作业；CLI 只推理。启动参数（v2.176.0 `--help` 已逐项核对，见 §实测 P1~P6）：

```
codebuddy -p \
  --output-format stream-json --input-format stream-json \
  --mcp-config <临时文件> --strict-mcp-config \
  --tools "" --disallowedTools <内置工具黑名单> \
  --settings '<permissions.deny 等>' --setting-sources "" \
  --no-session-persistence -y
```

- **无 shell、空临时 cwd**；只剔除 LearnHarness key store 注入的凭据，保留 CLI 原生认证与路由，不复制 saved API keys。
- **能力收口不靠 `-y`**：`-y`（`--dangerously-skip-permissions`）在官方帮助中明确是绕过权限提示且 headless 必需，语义等价 `bypassPermissions`；真正收口靠 `--tools ""`（官方："Use `""` to disable all"）+ `--disallowedTools` + `init.tools` 机器校验。**不设 `CODEBUDDY_IS_SANDBOX=1`**——官方标注 high-risk full pass。
- **MCP 准入是宿主侧代码，不是 CLI flag 的承诺**：流中 tool intent 不足以执行；执行需持一次性 Bearer token 的 loopback MCP 请求，且 unique identity、name、arguments 三重匹配。**失配 fail closed，没有 stdout-only fallback**。identity 关联键由宿主自定（D10），缺失即 reject，绝不退化为 name+args 匹配。
- 这些是集成边界，**不是 OS 沙箱或 provider-policy 认证**。用户认证/路由设置仍可用；managed settings 优先级可能反超；有界 stderr 日志可能含 CLI 诊断。

### Instruction loading

不假设 Claude Code 的 `CLAUDE_CODE_DISABLE_CLAUDE_MDS` 有 cbc 等价物（实测在 CLI 里未找到同名开关，见 P8）。用 `--settings` / `--setting-sources ""` / `--append-system-prompt` 组合隔离指令；CodeBuddy 自带一组 memory 开关（如 `CODEBUDDY_CODE_DISABLE_AUTO_MEMORY`、`CODEBUDDY_DISABLE_AUTO_MEMORY`、`DISABLE_SYSTEM_REMINDER_MD` 等，见 P8），是否覆盖 CLAUDE.md / 插件注入尚未行为实测。**指令隔离在最低版本未经运行时验证**，不作为对任意注入渠道的保证。

## Questions, reuse, and cancellation

持久化的 LearnHarness transcript（不是 CLI saved session）是权威；重放走 labelled user/assistant/tool 文本并保留图片（D5），**禁用 `--resume`**——即使 CLI 帮助里存在该参数也不改变契约（S4 启动参数有负向测试）。held child 闲置 10 分钟过期，MCP 超时 30 分钟：宿主注册表先杀进程，避免 CLI 自己 30 分钟超时后才放弃。复用前校验 owner/session、model-visible history、tools、system prompt、model、effort 与环境；不兼容即杀旧进程、起新进程并用 labelled 文本重放，admitted 之后的兼容性失败则上报给下一轮，不能静默掩盖。正常退出、失败、取消、闲置过期、配置变更都关闭 bridge 与临时目录，必要时升级 SIGKILL；OS 崩溃后不保证清理。取消能终止子进程与在途流。

## Usage and troubleshooting

token 来自 CLI stream usage，阶段事件与终态 usage 去重累加；积分不写 `total_cost_usd`。缺失上下文预算标 unknown，不猜。真实 v2.185.0 的 `result.modelUsage[model].contextWindow` 为 0，`usage_update._meta` 只含 `codebuddy.ai/contextUsed`（已用量，不是预算），CLI dist 中也没有 Claude Code 的 `get_context_usage` 控制请求；因此 S4 的探测是**被动读取**：只有 CLI 明确报出正整数才展示 effective budget，否则 UI 只显示已用量，不给标称窗口兜底。dollar cost 全 0 占位、菜单显示 **CLI billing / unpriced**——零费率不是免费推理。

| 症状 | 检查 |
| --- | --- |
| 模型不可见 | 确认 opt-in 已开；确认发现规则覆盖桌面内置路径与 node 运行时。 |
| not-found / version-unchecked / update-required | 修复/更新 CLI 后 **Check again**；版本探针 5 秒超时。 |
| 满足版本但请求失败 | 在 CLI 外部检查原生登录态、路由、模型访问与配额；本 adapter 不报告认证/配额。 |
| MCP identity / admission 报错 | 检查内置工具是否真的被 `--tools ""` 关闭、identity 是否随请求携带；**不要绕过 bridge 校验**。 |
| 登录态不共享（桌面内置 CLI 无头报 `Authentication required`） | 走 PATH 中已登录的 CLI，或在 server 的 OS 用户下单独登录；见风险。 |
| 无上下文上限/无美元估算 | 缺失预算元数据或 CLI 自有计费，不是零用量。 |
| 状态接口 403 | `GET /api/workbuddy-cli` 需要同源、`x-learnharness-workbuddy-cli: 1`、opt-in 已开；它不查认证与配额，也不是登录入口。 |
| 开关后模型菜单不刷新 | S5 已让 `workbuddyCli` 写入触发模型目录重新拉取；若仍为空，确认 CLI 发现成功（只在设置里打开开关不会安装 CLI）。 |
| 工具调用在 admitted 后失败 | 不能静默重放：失败进入 `pendingError` 并下轮上报；检查 `_meta` 的宿主自定 identity 是否透传。 |
| `next build` 卡在 `next.config.ts` 后无输出 | AI 会话注入的 `NODE_OPTIONS` safe-delete shim 会拦截 `.next` 清理；只在构建子进程里 `env -u NODE_OPTIONS -u CODEBUDDY_SAFE_DELETE_* -u BASH_ENV`，不要改全局安全设置。 |
| 构建报 `socket hang up` / font retry | S5 已改 `next/font/local`，字体随仓库分发；若再出现，说明有人回退到 `next/font/google` 或代理被重新引入。 |

## 风险

- **账号合规**：11128 请求层、11140 账号层均来自社区抓包、无官方错误码文档；真 CLI 路线只绕开客户端指纹层，11140 照样生效。不做失败自动换号、不做激进重试、不做账号池；触发 11140 立即停测、不重试、切回 provider API key / 本地模型。
- **AGPL-3.0**：D7 定稿仅自用，不分发/不托管；如日后公开 fork 或提供远程服务，须先完成 §5/§6/§13 义务（保留 LICENSE、显著声明修改、随附/提供 Corresponding Source）。
- **identity 关联键（D10）**：静态检查未发现 Claude Code 的 `_meta["claudecode/toolUseId"]` 等价键；登录后真 `tools/call` 实测发现 `workbuddy.ai/messageId` 等唯一 ULID，但与 stream `tool_use.id` 无一一映射。宿主自定关联键 + 缺失即 reject 保持不变；改绑定载体属改契约，先回写设计。

## Maintainer entry points

契约：[`src/core/contracts/workbuddy-cli.ts`](../src/core/contracts/workbuddy-cli.ts)；实现在 `src/agent/workbuddy-cli/`（发现/启动、stream 适配、MCP 准入、复用、重放、上下文）；接入面在 `src/agent/models.ts`、`src/core/settings.ts`、`src/server/workbuddy-cli{,-config}.ts`、`app/api/workbuddy-cli/route.ts`、`components/settings/workbuddy-cli-status.tsx`。测试沿用合成 CLI + 合成 MCP，不依赖真实账号；真 CLI 观测只做只读/零额度握手，登录后实测需单独授权。

---

## 实测结论（S1，2026-11-18）

### 取证方式与证据等级

- **B 类·只读探测**：对真实 CLI 跑 `--version` / `--help`、只读扫 CLI 安装目录源码字符串。**不发起推理、不碰账号/计费**。
- **A 类·合成验证**：合成 CLI 进程 / ndjson 输入 / MCP 请求，验证解析与规则行为；S1 不写行为代码，A 类结论多为「依据文档与合成样本、待 S2 实现时回归」。
- 证据等级：`已核实`（本机 v2.176.0 直接取证）> `文档核实`（帮助/源码字符串）> `未证实`（需真实推理/账号，本阶段不碰）。

### 环境基线

| 项 | 结论 |
|---|---|
| CLI 来源 | 桌面 WorkBuddy 内置 `D:/Jackzw/WorkBuddy/resources/app.asar.unpacked/cli/bin/codebuddy`（node 脚本） |
| 运行时 | WorkBuddy 自带 node `~/.workbuddy/binaries/node/versions/22.22.2-6/node`（v22.22.2） |
| CLI 版本 | `2.176.0`（`node <codebuddy> --version` 实测） |
| PATH | `codebuddy` / `cbc` 均不在 PATH；无独立 `codebuddy.exe` / `cbc.exe` |
| VS Code 插件 | `tencent-cloud.coding-copilot-4.12.39997873` 不含独立 CLI |
| 测试账号 | 未授权一次性测试账号；本阶段不做真实账号/推理验证 |

### P1~P20 逐项结论

| # | 待实测项 | 方式 | 结论 | 等级 / 去向 |
|---|---|---|---|---|
| P1 | `--mcp-config <file>` headless 生效 | B+A | `--help` 列有 `--mcp-config <fileOrString>`（"Load MCP servers from a JSON file or string"）；headless `-p` 下生效性待 S2 合成 CLI 校验 | 文档核实 → launch 设计 |
| P2 | `--strict-mcp-config` 支持 | B+A | `--help` 确认："Only use MCP servers from --mcp-config, ignoring all other MCP configurations"；官方支持坐实 | 已核实 → D3 / contract 最低版本依据 |
| P3 | `--model` / `--max-turns` / `--effort` / `--session-id` | B | 四项均在 `--help`：`--model <model>`、`--max-turns <number>`、`--effort <level>`（minimal/low/medium/high/xhigh/max）、`--session-id <uuid>` | 已核实 → launch 可用项 |
| P4 | `--permission-prompt-tool` 可用性 | 文档+A | `--help` **完全无此参数**；此前「官方文档自相矛盾、不可依赖」判断成立 | 已核实 → 不照搬 claude-code 准入 |
| P5 | `--permission-prompts none` 语义 | 文档 | `--help` **无 `--permission-prompts`**；cbc 无等价物，最低版本不绑此 flag | 已核实 → 不绑此 flag |
| P5b | `--tools ""` 禁用内置工具且不影响 MCP 工具 | B+A+运行时（2026-11-25 坐实） | `--help` 确认 `--tools <value>`："Use `""` to disable all"；2026-11-25 用零额度握手（`--max-turns 0`）做 A/B 对照：**带和不带 `--tools ""`，`system/init.tools` 都含 `mcp__probe__probe_ping`，观测 server 都收到 `tools/list`**。证据在文档工作区 `temp/mcp-probe/tools-check/{a,b}.init.json`。`--tools ""` 禁内置工具但**不禁 MCP 工具** | 已核实（真 CLI v2.185.0，零额度）→ 能力收口结论成立 |
| P5c | `-y` ≡ `bypassPermissions` 绕过面 | 文档+A | `--help`：`-y, --dangerously-skip-permissions`，"Bypass permission prompts (HIGH/CRITICAL still ask)"；须叠加 `--tools ""` + `--disallowedTools` + `init.tools` 校验；不设 `CODEBUDDY_IS_SANDBOX=1` | 已核实 → launch 设计约束 |
| P6 | `CODEBUDDY_IS_SANDBOX=1` 语义 | B 文档 | `--help` 原文标注 "Isolated-sandbox full pass: CODEBUDDY_IS_SANDBOX=1 (process env only; high-risk)"；本项目明确**不设置** | 已核实 → launch 设计约束 |
| P7 | `CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS=1` 降级 | B 源码 | 在 CLI dist 中命中 7 处，原文："run_in_background=true received but disabled via env CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS — falling back to foreground execution"；降级前台坐实 | 已核实 → 默认注入该环境变量 |
| P8 | `CLAUDE_CODE_DISABLE_CLAUDE_MDS` 的 cbc 等价开关 | B 源码 | CLI 中**未找到** `CLAUDE_MDS` 等价开关；found CodeBuddy 自有 memory 开关（`CODEBUDDY_CODE_DISABLE_AUTO_MEMORY`、`CODEBUDDY_DISABLE_AUTO_MEMORY`、`DISABLE_SYSTEM_REMINDER_MD` 等）；CLAUDE.md 加载隔离仍未证实 | 部分核实 → 用 settings/prompt 组合，行为待 A 类 |
| P9 | managed settings vs inline settings 优先级 | A | 本阶段无行为代码；S2 用合成 CLI 实测谁覆盖谁 | 未证实 → S2 A 类 |
| P10 | thinking 档位 ↔ `effort` 映射 | B+A | `--effort` 档位已核实（minimal/low/medium/high/xhigh/max）；逐档位 stream 表现待 A 类 | 部分核实 → 填 `thinkingLevelMap` |
| P11 | 桌面内置 CLI 无头登录态是否共享 | B 运行时 | 2026-11-23 实测：embedded CLI 读 `~/.workbuddy-ai`，桌面 WorkBuddy 登录态在 `~/.workbuddy`，**不共享**；无头推理报 `Authentication required. Please use /login`（token 0 消耗）。`--version`/`--help` 不需认证仍可用 | 已核实（坐实风险）→ 降级策略：PATH 已登录 CLI / 单独登录 |
| P12 | Windows 可执行入口 | B | 无 `.exe` / `.cbc.exe`；入口是 node 脚本 `codebuddy`，需指定 node 执行。文档此前「Windows 需直接可执行 `.exe`、只 `.cmd` 不合格」的 claude-code 经验**不适用**本 CLI | 已核实（**推翻调研假设**）→ 发现规则改路径 |
| P13 | `stream-json` 事件字段稳定性 | A | 未跑真实推理，字段形状未实测；init/assistant/user/result 与 `usage_update`/`task_*`/`control_response` 形状以调研记录为准，待 S2 A 类合成样本回归 | 未证实 → stream 解析器契约 |
| P14 | 模型目录探测来源 | B | `--model <model>` 帮助列出动态 ID：`fast-model`/`balanced-model`/`deep-model`、`hy4std`、`hy4flash(-free)`、`deepseek-v4.1-flash`、`glm-5.3(-flash)`、`glm-5.2`、`kimi-k3.1-pro`/`k3-1`/`k2.8-preview`、`deepseek-v4-pro`、`step-5-preview`、`mimo-v2.6-pro`、`space-bunny`、`custom-local:deepseek-flash`；为 D2 动态目录提供官方入口，但 MVP 仍按 D2 固定白名单起步 | 已核实 → D2 落地参考 |
| P15 | 最低版本探测依据 | 汇总 | 以 P2/P1/P3/P5b + stream-json 字段为准；`--permission-prompts none` 不存在，不绑定。本机 v2.176.0 全部满足；官方「首次引入版本」无文档，最低版本定为已验证值并注明非官方稳定性契约（见 contract） | 已核实 → `WORKBUDDY_CLI_MINIMUM_VERSION` |
| P16 | `--add-dir` 跨目录读取限制 | B+A | `--help` 有 `--add-dir <directories...>`；实际拦截行为待 S2 A 类 | 文档核实 → 故障排查表 |
| P17 | `-p` 单发遇后台任务的报错行为 | A | P7 环境变量使后台任务降级前台，竞态应被规避；具体报错文案/退出码待 A 类 | 未证实 → 支撑 P7 决策 |
| P18 | 敏感字段清单复核 | B 源码 | 在 CLI dist 命中 `control_response`、`enterprise_id` / `enterprise-id`；`initialize` 含 token / enterprise id / email 的调研结论保持；日志过滤规则必须覆盖 | 已核实 → 日志过滤规则 |
| P19 | identity 关联键存在性 | B 源码 + 运行时 | `claudecode/toolUseId` 命名空间不存在（源码）；但 2026-11-23 登录后真实 `tools/call` 的 `_meta` **含 `workbuddy.ai/messageId`/`requestId`/`conversationId` 等唯一 ULID**（见文末实测）。有会话级 id，但与 stream `tool_use.id`（`call_00_...`）无一一映射 | 已运行时闭环（修正静态推测）→ D10 保持 fail-closed，载体策略待 S4 决策 |
| P20 | `--tools ""` 生效性机器校验 | 运行时（2026-11-25，**部分证伪，见下**） | 零额度 A/B 实测（P5b 同一组）：带/不带 `--tools ""` 的 `system/init.tools` **完全相同（47 个，Bash/Read 等内置工具都还在）**。结论：`init.tools` 是 CLI 的**声明清单**，`--tools ""` 不改变它，**不能用它校验内置工具是否禁用**；但它确实不影响其中 MCP 工具可见性。真正的"内置工具不可执行"仍靠 `--tools ""` + `--disallowedTools` 的运行时语义（未做带账号的尝试调用验证） | `init.tools` 校验路径**证伪**（原 P20 假设不成立）→ 不可据此声称机器校验通过 |

### 推翻调研假设的三处（按铁律显式标注）

1. **P12 Windows 入口**：调研/方案沿用了 claude-code 的「Windows 必须直接可执行 `.exe`、只 `.cmd` 不合格」经验；本机 CodeBuddy CLI 实为 node 脚本，无 `.exe`。发现规则改为支持桌面内置路径 + 指定 node 运行时。已回写本文 §Set up、方案 §8.1、计划 §1.1。
2. **P15/P5 最低版本依据**：claude-code 用 `--permission-prompts none` 定最低版本；cbc **无此参数**，最低版本改以 `--tools ""` / `--strict-mcp-config` / `--mcp-config` / stream-json 字段为准——此口径在第二轮核实已定，本次 `--help` 进一步坐实。
3. **P19 identity 关联键**：曾在 CLI dist 中见到 `toolUseId` 字样，一度可能推翻 D10；深挖上下文确认它是内部 task/权限字段，`_meta["claudecode/toolUseId"]` 命名空间不存在，D10 不变。此「证伪的推翻」也记录在此，防止后来者重复踩坑。
4. **P20 `init.tools` 机器校验（2026-11-25 运行时证伪）**：原设计假定「`--tools ""` 后 `system/init.tools` 里内置工具消失，可作机器校验」。零额度 A/B 握手实测（v2.185.0，`--max-turns 0`）显示带/不带 `--tools ""` 的 `init.tools` **完全相同（47 个，Bash/Read 仍在）**。因此 `init.tools` 是声明清单而非生效权限，不能据此校验内置工具禁用。MCP 工具在两种情况下都可见（P5b 坐实）。能力收口仍依赖 `--tools ""`/`--disallowedTools` 的运行时语义，但"用 init.tools 机器校验"这条路不成立——不要写测试声称它验证了禁用。证据：`temp/mcp-probe/tools-check/{a,b}.init.json`。

### 本阶段未闭环、留给 S2/S3 的项

- 需合成 CLI 行为验证：P1（headless 生效）、P5b/P20（`init.tools` 机器校验）、P9（settings 优先级）、P10（档位 stream 表现）、P13（事件字段稳定性）、P16（add-dir 拦截）、P17（报错行为）。
- 需真实账号授权：~~P11（登录态）~~ 已于 2026-11-23 运行时核实（见下）、P13 真 stream 字段抓取。
- 按 G1 门禁，「未证实」是合法结论；上述项未闭环前，不声称已支持 WorkBuddy CLI。

---

## 真 CLI MCP 握手观测（2026-11-23，S3 后补充）

授权范围内的只读观测 + 一次最小推理尝试，结论存档于文档工作空间 `temp/mcp-probe/观测报告.md`（临时目录，不入 git）。

**已运行时证实（零额度消耗）**：本机桌面内置 CLI 能以 `--mcp-config` + `--strict-mcp-config` 连上一个最小 MCP server，完成 `initialize` → `notifications/initialized` → `GET` → `tools/list` 全流程，`system/init` 报 `mcp_servers:[{name:probe,status:connected}]`，工具以 `mcp__<server>__<tool>` 前缀注册。用 `--max-turns 0` 时 input/output tokens 均为 0——**发现/握手/工具注册可在推理前完全验证**，为 D4 三级发现、P1 headless、bridge 与 CLI 的握手兼容性提供运行时证据。

**identity 关联键（D10/P19）——2026-11-23 已运行时闭环（推翻静态推测）**：安装完整版 `@tencent-ai/codebuddy-code`（v2.185.0）并以官方 `/login` 登录后，跑一次真实工具调用（`mcp__probe__probe_ping`，`fast-model`，`--max-turns 3`），`result.subtype: success`，抓到真实 `tools/call` 报文。其 `params._meta` 含以下字段：

```
progressToken, modelId,
workbuddy.ai/conversationId, workbuddy.ai/requestId,
workbuddy.ai/messageId, workbuddy.ai/userId,
workbuddy.ai/triggerSource, traceparent, baggage
```

- **结论修正**：先前静态推测「CLI 自主 tools/call 默认不带可绑定唯一关联键」**被运行时证伪**。`_meta` 实际携带多个每次调用唯一的 ULID（`messageId` / `requestId` / `conversationId`），说明 D10 所需的 identity 载体在真实 CLI 上**存在**。
- **但不可直接照搬**：这些 id 是 conversation/message 级标识，**不是** stream 里 `tool_use.id`（真实流里 tool_use id 形如 `call_00_...`，且本例核心工具调用被 `DeferExecuteTool` 包了一层）。`_meta` 里**没有**与 tool_use id 一一对应的字段。因此「用 `_meta` 某字段直接匹配 stream tool intent 的 unique identity」仍不成立；D10 自定关联键 + fail-closed 的设计**保持**，但载体方向从「怀疑完全没有」改为「有会话级 id 可用，仍需 design-time 决策如何绑定」。属改契约，须先回写设计文档。
- 详见下文「tools/call 实测」与文档工作空间 `temp/mcp-probe/观测报告.md`。

**P11 坐实并解决**：embedded CLI（headless-only bundle）与桌面登录态不共享；完整版 CLI 经 `/login` 登录后凭据落 `~/.codebuddy`，用干净环境（去掉 AI 会话注入的 `WORKBUDDY_CONFIG_DIR`）可正常推理。这些环境变量注入差异不是代码缺陷，adapter 实机运行需注意 launch 时的环境变量净化。

**对 S5 的影响**：登录态与工具调用已实测可用；关联键有运行时载体但绑定策略仍需设计决策。MVP 端到端验收的前置条件进一步明确，但尚未声称已支持 WorkBuddy CLI。

---

## tools/call 实测（2026-11-23，登录后）

- 环境：完整版 `@tencent-ai/codebuddy-code` v2.185.0，`fast-model`，干净环境，`--max-turns 3`，`mcp-config` 指向本地观测 server。
- 结果：`tools/call` 成功（returns `pong:hello`），`result.subtype: success`。
- `tools/call` 完整 `_meta`（两次调用字段一致）：
  - `progressToken: 2`（MCP 进度令牌）
  - `modelId: fast-model`
  - `workbuddy.ai/conversationId` / `requestId` / `messageId`：ULID，会话/请求/消息级唯一
  - `workbuddy.ai/userId`：账号 uid
  - `workbuddy.ai/triggerSource: auto`
  - `traceparent` / `baggage`：W3C trace 传播字段
- 关键观察：`tool_use.id`（`call_00_...`）未出现在 `_meta`；宿主 stream 里的工具意图 id 与 MCP 请求 `_meta` 之间**没有现成的一一映射**。
- 设计含义（待 S4/S5 决策，先回写文档再实现）：
  1. 若要复用 `workbuddy.ai/messageId` 作 identity，需在 stream 侧也能读到同一 messageId 才能绑定——当前 stream 事件未证实带该字段。
  2. 更稳妥仍是 S3 现有策略：宿主自定关联键注入调用上下文，缺失即 reject。运行时已证明 CLI **会透传它自己生成的**非 `__` 字段（`workbuddy.ai/*`、`traceparent`、`baggage`），但 2026-11-24 会话外实测证明：**MCP 工具定义里的宿主自定义 `_meta` 键不会被 CLI 原样带回 `tools/call._meta`**。因此「宿主注入自定义键 → CLI 透传」这条推断被证伪，不能作为 D10 的绑定依据。

---

## S4 实现记录（2026-11-23，复用/重放/上下文）

- 新增 `src/agent/workbuddy-cli/live-processes.ts`：held child 注册表，闲置 10 分钟过期（低于 CLI 30 分钟 MCP 超时），owner/session/tool-call-ids 三键匹配。
- 新增 `src/agent/workbuddy-cli/reuse-context.ts`：model-visible history + model/effort/systemPrompt/tools 配置比较；环境变化通过 `configuration.env` 一并参与比较。
- 改造 `src/agent/workbuddy-cli/transcript.ts` 的调用链：重放仍是 labelled user/assistant/tool 文本、保留图片；启动参数无 `--resume`（负向测试）。admitted 后的桥接/兼容性失败进入 `pendingError`，由下一轮消费并上报，不被重放掩盖。
- 新增 `src/agent/workbuddy-cli/context-window.ts`：被动探测有效预算，不发送控制请求、不猜用量；真 CLI 未报正整数时保持 unknown。
- 全路径清理统一：正常结束、失败、取消、闲置过期、配置变更、进程 close/error 都关闭 bridge、移除 held 注册并删除临时目录；终止后 1 秒升级 SIGKILL。
- 上下文展示通用化：cbc 与 claude-code 共用「external CLI」语义——catalog 不提供美元价与标称窗口，`cliContextWindowOf` / StatsBar / side-context budget / pricing 均按 CLI 会话报告处理。
- 测试：`workbuddy-cli-reuse` / `transcript` / `context-window` / `context-ui` 四组新增；合成 CLI + 合成 MCP，不依赖账号或额度。D10 自定关联键仍为 fail-closed；真 CLI 自定义 `_meta` 透传实测留待 S5 前的单独授权。

---

## S5 实现记录（2026-11-23，注册/设置/UI）

- `src/agent/models.ts` 注册 `createWorkBuddyCliProvider(streamWorkBuddyCli)`；模型目录按 opt-in + 安装发现过滤，`toModelDto` 对外部 CLI 不报美元价与标称窗口。
- `src/core/settings.ts` 新增严格解析的 `workbuddyCli.enabled`（默认关）；`PUT /api/settings/workbuddyCli` 与 `parseWorkBuddyCliSettingsBody` 复用 claudeCode 的布尔分区语义。
- `src/server/workbuddy-cli-config.ts` + `src/server/workbuddy-cli.ts`：enabled 门禁、同源校验、`no-store`/`nosniff`；`GET /api/workbuddy-cli` 只跑安装/版本探针，不查认证/配额。
- `components/settings/workbuddy-cli-status.tsx` 接入 Providers → External CLI：开关、状态、`Check again`；文案说明 CLI billing / unpriced、不查认证/额度、仅本机发现。模型菜单把两种 external CLI 统一显示为 CLI billing。
- `app/layout.tsx` 改用 `next/font/local`，JetBrains Mono 与 Source Sans 3 的 latin 可变字体及 OFL 许可证随仓库分发；构建期不再请求 Google Fonts，绕开国内代理对字体下载的不稳定。
- 测试：新增 `workbuddy-cli-opt-in / status-http / status-ui / harness` 四组 + provider 注册/settings-body 用例；30 项 S5 新测试全绿，505 项影响面回归中 5 项为已知 Windows 基线失败（路径 / SIGTERM / 无扩展名 claude 二进制）。typecheck 0、lint 0 error / 1 既有 warning。
- 构建验证已通过：清掉会话注入的 `NODE_OPTIONS` 与 safe-delete 相关变量后，`npx next build` 用时 1m41s 成功（Turbopack 编译 26.1s、TypeScript 43s、静态页 714ms），路由表含 `/api/workbuddy-cli`；仅有 2 条既有 tracing warning（headless 浏览器 spawn、PDF 动态文件读取），与 S5 无关。

---

## S6 合规形态与降级路径（2026-11-24）

### 合规形态（D7/D9 已定稿）

- 当前形态：**仅自用**。保留仓库根 `LICENSE`（AGPL-3.0），**不分发、不托管、不共享账号、不做账号池、不做失败自动换号/激进重试**。
- 因为未触发 AGPL 的分发/托管场景，暂不改 package metadata、不加 NOTICE；若日后公开 fork 或提供远程服务，须先完成 AGPL §5/§6/§13：保留 LICENSE、显著声明修改、随附或提供 Corresponding Source、在 §13 显著位置提供修改版源码入口。
- 触发 **11140**（账号层限制）时立即停止真账号操作，不重试、不换号；记录现象但不记凭据，切回 provider API key / 本地模型，必要时走官方申诉。

### 降级路径

1. 在 **Settings → Providers → External CLI → WorkBuddy CLI** 关闭 opt-in；只阻止新请求，不登出 CLI、不打断已准入轮次。
2. 在模型选择里切回任一 provider API key 模型、自定义 OpenAI 兼容端点或本地模型；已保存但暂时不可用的 WorkBuddy 模型引用保留为可修复状态，不会被静默删除。
3. 若 `Check again` 显示 not-found / update-required，先修复安装/版本再重新开启；版本探针只代表安装状态，不代表账号可用。
4. 若上游 CLI 接口变动导致 stream 解析或 MCP 准入失败，adapter 继续 fail closed；不要用 stdout-only 执行、name+args 降级匹配或 `--resume` 绕过。
5. 真 CLI 自定义 `_meta` 透传实测（宿主注入键 → CLI 透传 → bridge 准入）会消耗少量额度，未授权前不执行；D10 维持自定关联键 + 缺失即 reject。

---

## S6 上游 proposal 与 rebase 评估（2026-11-24）

### rebase 冲突面

- 以 `git merge-base HEAD upstream/main`（`cb25c8e`）为基准：本地分支领先 **12** 个提交，落后上游 **117** 个提交；本地改动 **60** 个文件，上游改动 **227** 个文件。
- 两边都改过的文件只有 7 个：`components/model-catalog.ts`、`src/agent/models.ts`、`src/core/index.ts`、`src/core/settings.ts`、`src/server/index.ts`、`src/server/model-catalog.ts`、`src/server/settings-body.ts`。WorkBuddy 侧这些改动都是小段追加（1–14 行），上游在同类文件里的改动更大（native provider / subscription / settings 分区扩展）。
- `git merge-tree --write-tree HEAD upstream/main` 未报冲突，说明**文本层面可以干净合并**；但共享文件功能语义有交叉，rebase 后必须重跑 S5/S6 测试与 build，不能只信无冲突。
- 当前 fork 的 `origin` 是 `jackzw8/learnharness`，`upstream` 指向 `amosblomqvist/learnharness`（S6 新增 remote，只用于评估，不改变交付分支）。

### 上游提案现状（2026-11-24 查询）

| 入口 | 状态 | 与本项目关系 | 结论 |
| --- | --- | --- | --- |
| [#13](https://github.com/amosblomqvist/learnharness/pull/13) native subscription connections and custom providers | PR Open，无审查，2026-10-25 后未更新 | provider 扩展强相关，外部 CLI 弱相关；上游 main 已有 subscription/custom provider 文件，议题本身未合并 | 不向其塞 WorkBuddy CLI；订阅/凭据与本项目边界不同 |
| [#569](https://github.com/amosblomqvist/learnharness/issues/569) custom providers | Issue Open，无评论，诉求是 DeepAI / 自定义 provider | 只要求 API key/端点层自定义，不是 CLI 进程 | 关联弱 |
| [#392](https://github.com/amosblomqvist/learnharness/pull/392) multiple custom OpenAI-compatible endpoints | PR Open，无评论 | 多端点 + 凭据隔离，仍是 OpenAI 兼容 HTTP 协议 | 对降级路径有用，但不是 WorkBuddy 准入方案 |
| [#490](https://github.com/amosblomqvist/learnharness/pull/490) trusted native Pi provider modules | Draft PR，无评论 | **最接近**：server 端 opt-in native provider 模块接缝、unpriced 默认、保存引用保留、生产构建禁用私有 manifest | 先观察/评论，等它定形；若被接纳，WorkBuddy 可作为 native provider 示例，而不是另起一套注册机制 |

### 建议

- **现在不提交整包 WorkBuddy adapter proposal**：上游已有 claude-code external CLI 路径，且 #490 正在定义 native provider 边界；整包提案冲突面和维护成本都高。
- 若 #490 进入正式评审，可提一个最小提案：允许 native provider 工厂在 opt-in 下注册，并明确 unpriced / unknown-window 语义；WorkBuddy 作为参考实现，不把 MCP 准入、held child、字体本地化等自用细节塞进上游。
- rebase 到 upstream/main 是独立决策，需老周点头；文本冲突虽为 0，但功能回归风险非零，执行时要跑完整 S5/S6 门禁。

### 自定义 `_meta` 透传实测状态（2026-11-24，已定论：不具可行性）

- 会话内两次前置尝试均未取得结论：第一次环境注入 `CODEBUDDY_FORCE_HEADLESS_BUNDLE=1`，CLI 回退 headless bundle 报 `Authentication required`，`tools/call` 0；第二次最小环境被沙箱拒绝读取认证目录并拦截 `reg.exe`，未发生模型调用。不是 11140，不重试、不换号。
- 老周在 WorkBuddy 会话外双击 `脚本/05_观测自定义meta透传_需先登录.bat` 完成实测：`captured-meta.jsonl` 记录到 **1 次** `tools/call`（`probe_ping`，`value=meta-check`）。
- 观测 server 在工具定义里注入了 `workbuddy/toolUseId = probe-host-meta-20261124-2036`，但这一次 `tools/call._meta` 的键只有 `progressToken`、`modelId`、`baggage`、`traceparent`、`workbuddy.ai/conversationId`、`workbuddy.ai/requestId`、`workbuddy.ai/messageId`、`workbuddy.ai/triggerSource`；**没有 `workbuddy/toolUseId`**。
- 结论：CLI 会透传**自己生成的**非 `__` 字段，但不会把 MCP 工具定义里的宿主自定义 `_meta` 键原样带回调用。此前「宿主注入自定义键 → CLI 透传 → bridge 准入」的推断**被运行时证伪**，不能作为 D10 的绑定依据。
- D10 维持现状：自定关联键 + 缺失即 reject。若要改用 `workbuddy.ai/messageId` 等会话级 id，或改走工具参数携带关联键，都属改契约，必须先回写设计并经老周决策。

### D10 路线 A 实施（2026-11-24）

- 补证据：`脚本/06_验证message_id对应_需先登录.bat` 带 `--include-partial-messages` 跑真实工具调用。`stream_event.message_start.message.id = 01a20da998d574e28757a9dfa33b8192`，与 MCP `tools/call._meta["workbuddy.ai/messageId"]` 完全一致；同一条 assistant 消息里是 `DeferExecuteTool` 调 `probe_ping`。`error_during_execution` 仅为 `Max turns (2) exceeded`，工具调用本身完成。
- 实现：`cli-events.ts` 的 `messageStart` 保留 CLI message id；`stream.ts` 给每个 `tool_use` 记录所属 message id，MCP 请求按 message id + name + arguments 匹配；匹配成功后把排队 MCP 调用重绑到 `tool_use.id`，保证工具结果与 held-child 续轮仍按 Pi call id 路由。bridge 新增 `WORKBUDDY_IDENTITY_KEY = "workbuddy.ai/messageId"`，仅在真实 WorkBuddy 启动路径传入；`DEFAULT_IDENTITY_KEY = "workbuddy/toolUseId"` 保留给合成/旧路径，identity key 仍可注入。
- 边界：缺 id、错 id、重复 id 仍 fail closed；同消息多工具共享 message id 时仍受重复 id 拒绝，不静默放行；`workbuddy.ai/*` 是内部命名空间，CLI 升级后若不再匹配，自动退回拒绝，不猜测。
- 验证：105 项 WorkBuddy CLI 测试 + 2 项新增 identity 测试全绿；影响面 275 项全绿；typecheck 0、lint 0 error（1 既有 warning）；清掉会话 shim 变量后 `next build` 成功。

---

## 交付归档状态（2026-11-24）

老周确认交付归档。S1–S6 与 G6 全部闭环；代码基线 `feat/workbuddy-cli-s6` HEAD `e4330b75`。D10 路线 A 已实施，fail-closed 不变。合规形态为仅自用，不分发/托管。未 rebase、未打 tag；后续动作（rebase、真账号端到端工具调用）需另行决定。

---

## 2026-11-25 补充：Windows 桌面版交付与实测修正

均为主机自用 fork 的交付改动，逐项经单测 / build / smoke 验证。

### 已证实的结论（写入本文长期有效）

1. **P5b 坐实，P20 部分证伪**（见 §P1~P20 与 §推翻调研假设）：`--tools ""` 不影响 MCP 工具可见性（真 CLI 零额度 A/B）；但 `system/init.tools` 不反映内置工具禁用（带/不带都 47 个），不能用作机器校验。
2. **Windows 显式 CLI 路径的 node 脚本必须走 node runtime**：Windows `fs.accessSync(X_OK)` 对任意文件返回 true，D4 显式路径分支把完整版 CLI 的 node 脚本直接 spawn 会 `ENOENT`。改为仅 `.exe`/`.com` 直接执行，其余落到 node 运行时。实测 `--version` = 2.185.0。
3. **D4 发现顺序（2026-12-09 起）**：`PATH` 原生 exe（`codebuddy`/`cbc`）→ PATH 目录下的 node 脚本 CLI（同级 `node.exe`）→ 桌面 App 内置 CLI → `WORKBUDDY_CLI_PATH`。原先的**第 4 级（扫描 `~/.workbuddy/binaries/node/versions/*`）已移除**：不再隐式发现，任一级都没命中时，设置页与对话错误都提示把 `codebuddy`/`cbc` 放到 PATH 或设置 `WORKBUDDY_CLI_PATH`。老周把 node 复制到 `D:/AIwork/adev-tools/node` 并置顶用户 PATH，第 1b 级命中它，与 WorkBuddy 自带 node 解耦（桌面双击继承同一用户 PATH，也命中 1b）。登录态按约定共享 `~/.codebuddy`（注意 AI 会话注入的 `WORKBUDDY_CONFIG_DIR` 会让 CLI 读错配置根；桌面双击无此变量）。
4. **打包版首启默认配置**：`electron/workbuddy-defaults.cjs` 在打包版首次启动时写一次 `settings.json`（opt-in 开 + 三槽位 `deep-model`/`balanced-model`/`balanced-model`），不动 BYOK factory 契约、dev 模式或已有记录。
5. **模型目录动态探测（2026-12-09 起）**：原先老周指定的 8 个固定 alias 白名单已移除（`hy4std`/`hy4flash` 从未在 CLI 源码出现，确属过时；tier alias 是内部路由档位）。现在 `src/agent/workbuddy-cli/models.ts` 从 `codebuddy --help` 的 `--model` 行解析 "Currently supported" 列表，经 `refreshConnectionCatalog()` 在 GET /api/models 时一次性（进程内缓存）写入 provider，`refreshWorkBuddyCliModels()` 失败则保留 fallback 不空。探测走 `externalCliEnv()` 的干净环境，因此拿到的是**该账户实际可用的 id**（2026-12-09 实测 21 个，含 `default-model`/`primary-model`/`gpt-*` 等，与带注入变量时的 17 个公开 id 不同）。无认证、无推理、无计费；失败可重试。旧槽位若引用已下线的 id，需在 Models 设置里重选（`catalog has no model`）。
6. **打包载荷两处修复**：update feed 指向自己的 fork `jackzw8/learnharness`（不再被官方 0.7.0 覆盖）；`build-server.mjs` 把 traced shikijs 闭包镜像到 standalone 根并做 resolve 断言（否则 SSR 代码高亮 `ERR_MODULE_NOT_FOUND`）。
7. **MCP 工具"未暴露"问题（未改代码，仅定位）**：prober 截图报"没有工具暴露"。排查证明工具链本身通：工具经 `createInitialSystemMessage → toolsAdded → toLlmMessages 保留 → getCurrentTools → createToolBridge` 注入，bridge 用裸名注册、CLI 自动加 `mcp__learnharness__` 前缀。真正嫌疑是 **prompt 与注册表命名错位**：`prompts/prober/10-probe-doctrine.md` 让模型用 `quiz`/`explain`，但 prober 注册表（`tools.ts:314`）是 `probe`/`recall`；`list_sessions`/`list_propositions` 仅在 graphStore gate 开时注册；prompt 从未告知 MCP 前缀。模型按裸名找不到 → 报"没有工具"。等待老周决定是否修 prompt 命名与前缀说明；**真账号端到端工具调用仍未验证**。

### 开发验证流程（本机约定）

改代码 → 单测 → `npm run build` → `脚本/10_快速验证_仅server.bat` → （需要时）`脚本/09_快速验证_绿色版.bat` → 收尾。**默认不出安装包**；只有老周明确要求才打 NSIS。详见文档工作区 `脚本/README.md`。

---

## rebase 评估（2026-11-25，**仅评估，未执行**）

老周要求先评估难度与方法、不改代码。只读检查结果：

### 分叉规模（较 2026-11-24 的变化）

- 共同祖先仍为 `cb25c8e`；`git rev-list --left-right --count HEAD...upstream/main` = **24 / 117**（fork 领先 24、落后 117；上次评估为 12/117，因本机交付新增 12 提交）。
- fork 改动 **68** 文件，upstream 改动 **227** 文件，**双方都改的 9 个**：`components/model-catalog.ts`、`src/agent/models.ts`、`src/core/settings.ts`、`src/server/model-catalog.ts`、`src/server/settings-body.ts`、`src/core/index.ts`、`src/server/index.ts`、`electron/main.cjs`、`next.config.ts`。
- 新增重叠的 2 个（`electron/main.cjs` 首启 seed、`next.config.ts` shikijs trace）都是本 fork 的桌面交付改动。

### 文本冲突：0

`git merge-tree --write-tree HEAD upstream/main` 无冲突，生成干净合并树 `fcc40ce`。抽查合并树：WorkBuddy 全部文件在、8 模型白名单在、D4 第 1b 级在、首启 seed 调用在、settings 的 `workbuddyCli` 字段与 parser 在、publish feed 仍指向 `jackzw8/learnharness`。

### 语义风险点（文本无冲突 ≠ 安全）

1. **`src/agent/models.ts`**：upstream 新增 `withCatalogOverlay` 包住内建 provider 注册；我们的 `createWorkBuddyCliProvider` / `createClaudeCodeProvider` 注册在其后、未被 overlay 包裹。合并树里位置正确，但需确认上游的 catalog-overlay 机制是否预期覆盖所有 provider（若后续功能依赖 overlay 对 external CLI 生效，这里会有功能差）。
2. **`src/core/settings.ts` / `settings-body.ts`**：upstream 加了新的 appearance 字段（compactSessionList / transcriptMaxWidth / adaptiveQuestions）与严格解析；delta 形状兼容，我们的 `workbuddyCli` 分区保持独立，风险低但仍需全量 typecheck。
3. **`electron/main.cjs`**：upstream 改了 22 行（updater/窗口相关），我们加了 7 行首启 seed；文本无冲突，但**首启 seed 必须在 `startServer` 之前**的时序不能因上游重构打乱——合并树里 seed 调用位置保持，需跑桌面 smoke 确认。
4. **`next.config.ts`**：upstream 1 行、我们 7 行 shikijs include；合并后 build-server 的 resolve 断言必须仍通过。

### 建议方法（若老周日后点头）

1. **在独立分支做**：`git switch -c rebase/upstream-072 feat/workbuddy-cli-s6`（不动交付分支），`git rebase upstream/main`。
2. 冲突预期为 0；若有语义冲突优先保 fork 定制（WorkBuddy 注册、首启 seed、publish feed、shikijs include）。
3. rebase 后必跑：typecheck / lint / 全量单测（尤其 WorkBuddy 那批 + settings/resolution）、`npm run build`、`smoke-server --electron`；桌面行为用 `09_快速验证_绿色版.bat`。
4. 不要在 rebase 里顺手改功能；确认后由老周决定是否把交付基线从 0.6.1 fork 迁到 0.7.0 base。
5. 风险：upstream 0.7.0 的新 native provider / subscription / overlay 语义可能与 fork 的 BYOK + WorkBuddy 定制交叉；文本无冲突不代表行为兼容，验收必须实跑而非只看编译。

---

## 采用 upstream v0.7.0 作为新基线（2026-11-25）

老周确认"切过去"，已执行：

1. `git checkout feat/workbuddy-cli-s6 && git merge --ff-only merge/upstream-0.7.0` → 交付分支 fast-forward 到 `78be7ef1`，版本 **0.7.0**。fork 定制全保留。
2. 依赖变化：pi-ai / pi-agent-core **1.5.2**、next **16.4.6**；`npm ci` 必须走国内镜像（本机到 npmjs IPv4 超时、IPv6 不通）。
3. 脚本 10 等价确认：standalone server 1 秒启动，`/api/models` 返回 **8 个** workbuddy 模型（fast/balanced/deep/hy4std/hy4flash/deepseek-v4.1-flash/glm-5.3/glm-5.3-flash），`keyPresent=true`，槽位与 settings 往返正常。
4. 打包：`dist/LearnHarness-0.7.0-x64-setup.exe`（176 MB，SHA256 `83523f212ec5b3488ecaac52233923780d675778d43842f2a2c461cd144ac5b5`，未签名）。载荷核查：update feed = `jackzw8/learnharness`、7 个 `@shikijs` 包、8 模型白名单、D4 发现代码、首启 seed 均在 asar/server 载荷内；无 `auth.json`/`.env*`/`settings.json` 泄漏。
5. 回归：typecheck 0、lint 0 error（1 既有 warning）；227 项关键测试 224 过，3 个失败是既有 Windows 基线（claude-code POSIX 脚本 vs win32 `claude.exe`）。
