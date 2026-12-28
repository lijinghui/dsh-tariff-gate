# Changelog

本文件记录每个发布版本相对上一版的差异。发新版本时（tag `v<version>` 之前）**必须**在顶部加一条。

## 1.8.34 — 2026-12-28

- **兼容 DSH 0.4.0-rc.1（修复更新后插件整体不生效）**：
  - 根因：DSH 0.4.0-rc.1 的 `@deepseek-ai/cordis-plugin-timer` 把服务名从 `timer` 改成了 `std:timer`；
    插件 `inject` 里仍写 `'timer'` → fiber 一直 `pending`，`apply()` 从未执行（无轮询、无峰期拦截、无面板路由，
    状态文件停在重启前）。
  - 修复：`inject` 改为 `['tools', 'webServer']`；轮询改用原生 `setInterval`（`ctx.effect` 里清理）、
    询问超时改用原生 `setTimeout`（完成后 `clearTimeout`）—— 不再依赖任何 timer 服务名/mixin
    （直接调 `ctx.interval`/`ctx.timeout` 在 0.4.x 上会报 `cannot get property "std:timer" without inject`）。
  - 测试：smoke 断言 `inject` 不含 `timer`；新增组 48（访问 `ctx.interval` 直接抛错——模拟 0.4.x 无 `std:timer` inject——插件仍能加载、暂停目标、注册工具）；共 77 组断言全绿。
  - README 增加「兼容性（DSH 版本）」说明（0.2+ / 0.3.x / 0.4.x）。

## 1.8.33 — 2026-12-25

- **修复选 E「等到晚上 8 点」后新目标被标成「已阻塞——需要你处理」而不是闸门暂停**（用户 15:31 截图反馈）：
  - 根因：1.8.32 的 sleep 分支在拒绝步骤前没有调用 `stopGoalForPeak`；选 E 时若旧目标已完成、新目标在随后几步才建好，
    新目标会留在 `active`，下一步被 sleep 分支直接 `reject`；此时宿主 `dsh-goal-round-driver` 会把这次「目标轮被拒」
    写成 `{code:'prompt-rejected', message:'Goal round was rejected before entering its step.'}`，覆盖掉闸门归属。
  - 修复：sleep 分支拒绝前先把 active 目标 block 成闸门归属（`tariff-gate-peak`，并带 20:00 文案）；
    目标交接 / 追加并入进行中时交由 goalSetup / goalMerge 分支收口（建好 / 并好立刻 block），兜底建目标后也会 block。
  - 兼容：宿主 `prompt-rejected`（同一文案）也认作闸门暂停（`isGateBlockedReason`）——面板显示闸门暂停/已暂停到 20:00，
    谷期与 20:00 到点的 `resumeAll` / `wakeDue` 都会自动恢复。
  - 面板：`blockedBanner` / `phaseLabelOf` / 胶囊改用 `ownedByGate`（含 prompt-rejected）；sleep 策略下的提示文案改为「已暂停到 20:00」。
  - 测试：新增组 47（选 E + 旧目标完成 → 建新目标 → 下一步 block 成闸门归属 → 目标轮被拒仍保持闸门 code；prompt-rejected 旧阻塞谷期自动恢复）；smoke **76 组** + HTTP 全绿。

## 1.8.32 — 2026-12-25

- **新增选项 E：夜盘挂单，8点再梭哈**（峰期询问 A/B/C/D 之外的第 5 个选项）：含义是「晚上 8 点（20:00 本地时间）再开工」。
  - 选 E 后：立刻停住本会话（不执行当前步骤、把本会话正在跑的目标停成峰期暂停），并记录唤醒时间；
    到本地 **20:00** 由 `tick()` 自动恢复本会话目标开工（已过 20:00 则顺延到次日 20:00）。
  - 与 B 观望的区别：B 等下一个谷期（默认 18:00 就恢复），E 固定等到 20:00 —— **即使 18:00 已进谷期也不会提前恢复**。
  - 多会话隔离：只影响选 E 的那个会话。
  - 带人类文本时与 B 一样不吞消息（先落地/并入目标，再保持暂停）。
  - 面板「本会话峰期策略」新增第 4 态 **🌙 等到晚上8点（sleep）**，可手动切换；`tariff_gate status` 的 `sessionPolicy` 新增 `sleep` 值并带 `sleepUntil` 字段；状态文件新增 `sleepUntilSessions`。
  - 测试：新增组 46（选 E → 暂停到 20:00 → 谷期不提前恢复 → 到点自动恢复 + 首字母 E 识别）；组 18 断言选项数改为 5；smoke **75 组** + HTTP 全绿；README 中英文同步更新。

## 1.8.31 — 2026-12-17

- **修 npm 元数据中文关键词乱码**：1.8.30 把中文词（峰谷/谷峰/省钱…）放进 `package.json` 的 `keywords` 后，npm registry 元数据里这些非 ASCII 关键词被服务端转成了乱码（`å³°è°·` 等；tarball 内的 `package.json` 本身正常）。现在 `package.json` 的 `keywords` 只保留英文词条；中文搜索词（峰谷/谷峰/省钱/省 token/计费…）保留在 description 与 `market-index.json`（本地索引 JSON 无乱码）。
- 其余与 1.8.30 相同（描述与英文关键词优化）。

## 1.8.30 — 2026-12-17

- **描述与关键词优化（让市场搜「峰谷」「谷峰」能命中）**：插件市场搜索匹配的是名称 / owner / 各语言 description / 分类，不匹配 keywords；此前中文描述只有「峰期 / 谷期」，没有连续的「峰谷」「谷峰」。
  - 新中文描述：「峰谷闸门：按谷峰时段自动暂停/恢复目标——峰期自动暂停已武装的目标、谷期自动恢复（省钱省 token），峰期每一步先问 A/B/C/D；带目标任务清单、进度胶囊与面板、假完成/搁置识别与一键核对。」
  - 新英文描述：补 `peak-valley` / `off-peak` / `cost` 等词（单行、句号结尾）。
  - `package.json` 与 `market-index.json` 的 keywords 扩充：peak-valley、peak-hours、billing、token-saving、task-checklist、峰谷、谷峰、峰期、谷期、省钱、省token、计费、成本控制、任务清单。
  - README 开头描述同步；官方 awesome 条目描述同步提 PR。
- 仅文案/关键词变化，插件运行逻辑无改动。

## 1.8.29 — 2026-12-15

- **内置中国节假日更新为 2027 年**（去掉 2026 年默认值）：按国务院办公厅《关于 2027 年部分节假日安排的通知》（国办发明电〔2026〕10号，2026-11-05 发布）更新 `holidayRanges`（7 段）与 `makeupWorkdays`（5 天：01-31、02-14、05-08、09-26、10-09）。
  - 2027：元旦 01-01~01-03；春节 02-05~02-13；清明 04-03~04-05；劳动节 05-01~05-05；端午 06-09；中秋 09-15；国庆 10-01~10-07。
- 测试组 43 改为断言 2027 默认值（7 段 / 5 天、国庆与调休日判定）；README 节假日表同步更新。
- 需要 2026 年（或其它年份）的用户可在配置里自行覆盖 `holidayRanges` / `makeupWorkdays`。

## 1.8.28 — 2026-12-15

- **修：峰期选了 A 梭哈后模型仍按旧规则暂停**。现场：session-12f4f905 10:27，用户发消息后闸门弹 A/B/C/D，用户选了 A（`ask-answer choice=A` → `pass`），但该老会话的 system 提示词/摘要里还留着"非谷期一律停手、只回「当前非谷期，暂停」"的旧规则，模型放行后仍回复"当前非谷期，暂停"（直到用户再发一句「继续，我选了梭哈」并查 `tariff_gate status` 看到 pass 才开工）。
- 修复：闸门在峰期放行（选 A / C / D，或面板策略 `pass`）时，往决策消息里追加一条 `tariff-gate` 来源的「峰谷闸门 · 峰期放行」指令：明确用户已授权峰期照跑、不要用 Get-Date 自查后暂停、旧提示词里的非谷期规则以用户这次选择为准。
- 测试：新增组 45（A 梭哈注入放行指令 + 后续步骤不再弹问 + pass 策略下新消息也注入）；11b/11c 改为按提醒文案断言；smoke **74 组** + HTTP 全绿；README 计数更新。

## 1.8.27 — 2026-12-15

- **CI 动作升级**：`.github/workflows/publish.yml` 的 `actions/checkout@v4` → `@v7`、`actions/setup-node@v4` → `@v7`（两者都已改用 Node 24 运行时），消除发版日志里的 `Node.js 20 is deprecated ... node24` 警告；发布流程本身不变（tag 校验 → 测试 → OIDC Trusted Publishing + provenance）。

## 1.8.26 — 2026-12-15

- **修：峰期选 B（观望）后 UI 不切到「观望到谷期」**。现场：新会话 / 无目标模式下选 B，闸门走"目标交接"分支（先放行一步让模型 `create_goal` 再阻塞），但这条分支漏了 `deferred.set(sid, turn)`，导致 `/tariff-gate-tasks/goals` 的 `policies` 与状态文件 `sessionPolicies` 都还是 `ask` —— 面板高亮「❓ 逐步询问」、胶囊不显示「⏸ 观望到谷期」。
- 修复：在无目标交接分支也记 `deferred.set(sid, turn)`（与"已有目标"、"已完成目标"两条 B 分支一致）；任务照旧拆分并停到谷期，面板/胶囊在 5 秒轮询内自动刷新为「观望到谷期」。
- 测试：5a / 5b 增加断言（选 B 后立刻 `deferred`、`sessionPolicies` 为 `defer`，目标建立并阻塞后仍为 `defer`）；smoke 73 组 + HTTP 全绿。

## 1.8.25 — 2026-12-15

- **super agent 集成**：`lib/gate.js` 末尾新增 `ctx.provide('tariffGate', { phase, paused, sessionPolicy, setSessionPolicy })`，供其它宿主插件（lneoi-moss 等）实时读取峰谷状态、为 Worker 会话设置 `ask / pass / defer` 策略；不改变本插件原有行为。
- **自动发布流程**：新增 `.github/workflows/publish.yml` —— 推 `v<version>` 标签即触发 GitHub Actions：校验 tag 与 `package.json` 版本一致 → 跑测试 → 以 npm Trusted Publishing（OIDC，带 provenance）发布，无需 token/OTP。
- **CI 环境修复**：测试会 import DSH 运行时 peer 依赖（`@deepseek-ai/{schemastery,dsh-llm,dsh-tools}`），workflow 里把 `@deepseek-ai/dsh@0.1.7-rc.2` 装到临时目录并软链 `node_modules`（避免 npm 在无 lockfile 仓库 `--no-save` 的 `children` 报错）。
- **文档**：README 增加「发布：Git tag → npm 自动发布」；`market-index.json` 补 1.8.24 / 1.8.25。

## 1.8.24 — 2026-12-15

- 仅版本号变化（代码与 1.8.23 相同）：npm 首次发布走暂存流程（staged publishing）需要新版本号。

## 1.8.23 — 2026-12-14

- **已 `complete` 的目标不可 `resume`**：1.8.15 的「完成前先过清单」指令写着"恢复为进行中（update_goal resume）"，但宿主 `resume` 只接受 active / paused / blocked，`complete` 是终态（实测报 `cannot resume goal from phase "complete"`）。
- 改为：清单还有 `- [ ]` 时**不要尝试 resume**；人类轮次用 `create_goal` 给"补做剩余 N 项"另建带【任务清单】的新目标；自动轮次直接告诉用户还差哪几项。
- 按钮 `/reconcile` 的消息文案同步修正。
- 新测试组 44；smoke 73 组。

## 1.8.22 — 2026-12-14

- **已完成的目标不再吸收新需求**：`holdDeliverStep` 的并入分支要求 `phase !== 'complete'`；目标已 complete 时改为 `goalSetup` + 新指令，明确"旧目标已完结，请为新需求 create_goal 另立新目标（带【任务清单】），不要 update_goal 追加"；模型没建时轮末兜底新建目标并 block 到谷期。
- 决策 `hold-new-goal-start`（带 `replacedCompleteGoal`）/ `hold-handoff-start`。
- 改写测试组 19 / 20 / 22b / 27；smoke 72 组。

## 1.8.21 — 2026-12-14

- 周末 + 2026 年法定节假日全天按**谷期**处理。

## 1.8.20 — 2026-12-14

- 修复假完成检测误报：只认「**关键字 + 冒号**」形式的清单条目。

## 1.8.19 — 2026-12-14

- 快照失效时给出警示：以 `get_goal` 的最新结果为准。

## 1.8.18 — 2026-12-14

- 不可执行项（如 stale goal ref）允许移入 objective 末尾【暂不实施】，但**必须写原因 + 证据**；面板显示「⚠ 已完成·搁置 N」。

## 1.8.17 — 2026-12-14

- 状态里显示 `pausedByGate`（哪些目标是闸门暂停的）。

## 1.8.16 — 2026-12-14

- 新增「🧾核对清单」按钮：调用 `/reconcile`（以 `source.kind = user` 消息 + `agent.followup` 触发）。

## 1.8.15 — 2026-12-14

- 假完成检测：清单还有 `- [ ]` 却标完成时注入「完成前先过清单」核对指令；禁止未做的项标 `[x]`、禁止把未做项搬出清单。
