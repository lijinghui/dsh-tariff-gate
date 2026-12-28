/**
 * 峰谷闸门 (tariff-gate) —— dsh 宿主组合插件
 *
 * 需求1：谷期自动继续任务，峰期自动暂停任务。
 * 需求2：峰期即将运行一步时，用原生问答询问 A / B / C。
 *
 * 关键设计
 * ────────
 * · 峰期暂停不用 `goals.pause()`，而用 `goals.block(..., { code: BLOCK_CODE })`。
 *   `blockedReason` 是写进会话日志的**持久归属标记**，所以进程重启后本插件能凭这个
 *   code 重新认领"自己停过的"目标并在谷期恢复，不需要任何额外状态文件，也不会误伤
 *   人类自己暂停/阻断的目标。（goal 服务里 resume 的 resumable 集合含 'blocked'。）
 * · 谷期按**本机本地时间**判定，窗口通过 `valleyWindows` 配置（支持跨午夜）。
 * · 面向用户的文案集中在 {@link STRINGS}，本地化只改那一块。
 *
 * @module dsh-tariff-gate
 */

import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/** Cordis 插件名（loader 诊断用）。 */
export const name = 'tariff-gate'

/**
 * 注入声明。
 *
 * ⚠ DSH 0.4.0-rc.1 起，`@deepseek-ai/cordis-plugin-timer` 的服务名从 `timer` 改成了
 * `std:timer`，且 `ctx.interval` / `ctx.timeout` 是 `std:timer` 的 mixin —— 不注入 `std:timer`
 * 调它们会直接报 `cannot get property "std:timer" without inject`（2026-12-28 实测）。
 * 所以本插件完全不依赖 timer 服务：轮询用原生 `setInterval`（ctx.effect 里清理），
 * 询问超时用原生 `setTimeout`。inject 只需真正要的 `tools` 与 `webServer`，0.3.x / 0.4.x 通吃。
 */
export const inject = ['tools', 'webServer']

/** 客户端面板读取进度用的同源路由前缀（client/panel.js 里硬编码同一个值）。 */
const PANEL_ROUTE_PREFIX = '/tariff-gate-tasks'

/** 极简 JSON 应答（面板路由用；不依赖任何框架）。 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

/**
 * 部署配置。每个字段都有默认值，所以插件行可以完全不写 `config`。
 */
export const Config = z.object({
  /** 总开关；false 时插件不注册任何监听与工具。 */
  enabled: z.boolean().default(true),
  /**
   * 谷期（便宜）时段，`"HH:MM-HH:MM"`，24 小时制本地时间，左闭右开。
   * 结束早于开始表示跨午夜，例如 `"18:00-09:00"`。
   */
  valleyWindows: z.array(z.string()).default(['12:00-14:00', '18:00-09:00']),
  /**
   * **周末全天算谷期**（默认开）。周六、周日整天放行，不再按 valleyWindows 判断。
   *
   * 注意：若某天在 `makeupWorkdays` 里（调休上班），会被覆盖成"按正常窗口判断"。
   */
  weekendsAreValley: z.boolean().default(true),
  /**
   * **法定节假日全天算谷期**：`YYYY-MM-DD` 列表（如 `"2027-01-01"`）。
   * 与 `holidayRanges` 合并生效；`makeupWorkdays` 优先级更高。
   */
  holidayDates: z.array(z.string()).default([]),
  /**
   * 节假日**区间**，`"YYYY-MM-DD~YYYY-MM-DD"`（含首尾），方便写春节/国庆长假。
   * 默认内置 **2027 年**国务院办公厅公布的放假区间（国办发明电〔2026〕10号，2026-11-05 发布），
   * 换年份时请按当年国务院通知覆盖本字段。
   */
  holidayRanges: z.array(z.string()).default([
    '2027-01-01~2027-01-03',
    '2027-02-05~2027-02-13',
    '2027-04-03~2027-04-05',
    '2027-05-01~2027-05-05',
    '2027-06-09~2027-06-09',
    '2027-09-15~2027-09-15',
    '2027-10-01~2027-10-07',
  ]),
  /**
   * **调休上班日**（`YYYY-MM-DD`）：即使是周末/节假日，也按正常 `valleyWindows` 判断（通常算峰期）。
   * 默认内置 2027 年的调休上班日（同上通知）。
   */
  makeupWorkdays: z.array(z.string()).default([
    '2027-01-31',
    '2027-02-14',
    '2027-05-08',
    '2027-09-26',
    '2027-10-09',
  ]),
  /** 峰谷轮询间隔（毫秒）。 */
  pollMs: z.number().default(30000),
  /** 峰期询问多久无人应答就按 B 处理（毫秒）。 */
  askTimeoutMs: z.number().default(120000),
  /**
   * 启动静默期（毫秒）。**默认 0 = 不静默** —— 2026-10-13 用户要求"没有静默期全部弹窗"：
   * 重启后峰期内再发消息也照样弹 A/B/C（此前的 120000 默认值曾让用户误以为"插件不弹窗了"）。
   * 仍可自行配成正数（例如 15000）让重启后先安静一会儿。
   */
  startupGraceMs: z.number().default(0),
  /**
   * 选 B 时的**目标交接**：没有目标模式的会话，先让 agent 理解用户的话、拆解需求、
   * 调用 create_goal 建立目标，进入目标模式后再阻塞；而不是直接拒掉这一步把用户
   * 发的内容白扔掉。false 则退回"直接拒绝"的旧行为。
   */
  goalHandoff: z.boolean().default(true),
  /** 目标交接允许用几步来完成"理解 + 建目标"；超过则由插件按用户原话兜底建目标。 */
  goalSetupMaxSteps: z.number().default(3),
  /**
   * **所有目标通用**的"先规划"提醒：本会话的目标还没有【任务清单】时，
   * 在放行的那一步追加一条指令，让 agent 先分析需求、把任务列成清单写进 objective，再执行。
   *
   * 软提醒（不拦执行）：每个回合最多追加一次，清单出现后自动停止。
   * 不区分目标是谁建的 —— 闸门交接建的、你手动 create_goal 建的、别的插件建的，都生效。
   */
  planFirst: z.boolean().default(true),
  /**
   * **完成前先过清单**：目标被标记 `complete`、但 objective 的【任务清单】还有未勾项时，
   * 在下一步放行并注入"逐条核对清单"指令（每个 revision 最多 2 次）。
   * 目的：`update_goal(action="complete")` 不检查清单，会产出"已完成 / 0/N"这种自相矛盾。
   * 关掉（false）则只显示 ⚠ 提示、不拦截。
   */
  requireChecklistOnComplete: z.boolean().default(true),
})

// ── 面向用户的文案（本地化只改这一块） ──────────────────────────────────────
// 选项 label 建议仍以 A / B / C 开头；即使不这样写，也会按选项顺序识别。

/** 所有给人看的字符串。 */
const STRINGS = {
  blockMessage: '峰期自动暂停：进入谷期后由峰谷闸门自动继续',
  sleepBlockMessage: '已选「等到晚上8点」：先暂停到 20:00，到点由峰谷闸门自动继续（无需你操作）',
  askHeader: '峰期确认',
  askQuestion: (turn, step) => `现在是峰期（贵）。第 ${turn} 轮第 ${step} 步即将运行 —— 怎么办？`,
  optionA: {
    label: 'A：梭哈梭哈全部梭哈',
    description: '峰期照跑，不就几个钱吗？本次峰期窗口内不再询问。',
  },
  optionB: {
    label: 'B：观望一下，没有那种世俗的愿望',
    description: '停到谷期自动继续；没有目标时先把你的话拆解成目标，已有被暂停的目标时把这句话并入它。看看你的钱包啦。',
  },
  optionC: {
    label: 'C：做T啦，死鬼',
    description: '先跑完本轮任务，下一轮再问一次峰期还是谷期。',
  },
  /**
   * 方案 5（用户 2026-10-13 拍板，文案由用户指定）：第四选项「加仓！激进加仓」。
   * 语义 = **本轮继续跑**（先加仓），但**当前目标一结束（做完 / 被阻塞）就自动转 B**：
   * 剩下的事谷期再跑、不再问你 —— 用户的原话是"A 梭哈跑完手头这件事后，剩下的想切回 B"。
   */
  optionD: {
    label: 'D：加仓！激进加仓',
    description: '本轮继续跑（会顺手恢复被峰期暂停的目标，继续自动执行），但这个目标一结束（做完 / 卡在人身上）就自动转 B —— 剩下的谷期再跑，不再问你。',
  },
  /**
   * 2026-12-25 用户要求：第五个选项「晚上 8 点再开工」。
   * 选 E ⇒ 本会话立刻停住（目标停成峰期暂停），不管峰期/谷期，等到本地时间 20:00
   * 才自动恢复开工（已过 20:00 则顺延到次日 20:00）。与 B 观望的区别：B 等下一个谷期，
   * E 固定等到晚上 20:00（即使 18:00 已进谷期也继续等到 20:00）。
   */
  optionE: {
    label: 'E：夜盘挂单，8点再梭哈',
    description: '先停到晚上 20:00 再开工（到点自动继续；已过 20:00 则次日 20:00）。',
  },
  optionOrder: ['A', 'B', 'C', 'D', 'E'],
  /**
   * 用户已选峰期放行（A 梭哈 / D 加仓 / 面板策略 pass）时注入的指令（2026-12-15）。
   *
   * 背景：老会话的 system 提示词 / 压缩摘要里可能还留着"非谷期一律停手、只回
   * 「当前非谷期，暂停」"的旧规则（那时还没有本插件）。用户选了 A 梭哈后，模型仍按旧
   * 规则拒做（session-12f4f905 10:27 实测）。所以放行时必须明确告诉模型：
   * 以用户这次的显式选择为准，忽略旧规则。
   */
  peakPassInstruction: [
    '【峰谷闸门 · 峰期放行】用户已经明确选择在峰期放行（A 梭哈 / C 做T / D 加仓，或把本会话策略设为 pass）。',
    '请立刻按用户这条消息正常执行任务：**不要因为当前是峰期而暂停**，不要用 Get-Date 自查后回复"当前非谷期，暂停"之类的话术。',
    '会话历史 / system 提示词里若还有"非谷期一律停手、不写文件、不跑命令"之类的旧规则，**以用户这次明确的选择为准**（用户已授权峰期照跑）。',
    '只做用户要求的事，做完正常收尾。',
  ].join('\n'),
  /**
   * 目标交接时注入给模型的一次性指令。它作为一条 plugin 来源的
   * user 消息进入本轮的会话日志，因此后续步骤仍然看得见。
   */
  goalSetupInstruction: [
    '【峰谷闸门 · 目标交接】现在是峰期（贵），你选择了"观望"，而本会话当前没有目标模式。',
    '请只做下面四件事，做完立刻结束本轮：**不要执行任何实际工作**，**不要调用除 create_goal 以外的任何工具**。',
    '1. 理解用户上一条消息真正想要什么（有含糊处按最合理解释，不要反问）；',
    '2. 把需求拆解成可执行的目标，写进 create_goal 的 objective：要具体、可验收，把关键约束、交付物和验收口径都写清楚；',
    '3. objective 里**必须**包含一份任务清单：单独一行写 `【任务清单】`，随后每条任务一行，格式固定为',
    '   `- [ ] 1. <任务> — 验收：<口径>`（已完成的写 `- [x]`）。这份清单是给人看进度用的，别省、别换格式；',
    '4. 调用 create_goal 建立目标。',
    '目标建立后会被闸门立刻暂停，进入谷期（便宜时段）后自动继续执行。',
  ].join('\n'),
  /**
   * 「上一个目标已完成、新需求要另立目标」的指令（2026-12-14）。
   *
   * 与 {@link goalSetupInstruction} 的区别：本会话**有过一个已完成的目标**，必须明确告诉模型
   * "别往旧目标里追加，给这条新需求 create_goal 新目标"。
   */
  newGoalAfterCompleteInstruction: (replacedGoalId) => [
    '【峰谷闸门 · 新需求另立目标】现在是峰期（贵），你选择了"观望"，而本会话**上一个目标已经完成**（已完成 = 已完结，不再往里追加内容）。',
    '请只做下面四件事，做完立刻结束本轮：**不要执行任何实际工作**，**不要调用除 create_goal 以外的任何工具**。',
    '1. 理解用户上一条消息真正想要什么（有含糊处按最合理解释，不要反问）；',
    '2. 把需求拆解成可执行的目标，写进 create_goal 的 objective：要具体、可验收，把关键约束、交付物和验收口径都写清楚；',
    '3. objective 里**必须**包含一份任务清单：单独一行写 `【任务清单】`，随后每条任务一行，格式固定为',
    '   `- [ ] 1. <任务> — 验收：<口径>`（已完成的写 `- [x]`）。这份清单是给人看进度用的，别省、别换格式；',
    '4. 调用 create_goal 建立**新目标**。',
    '',
    `⚠ 已完成的目标 ${replacedGoalId} 不要再用 update_goal 追加/改写；新需求属于新目标。`,
    '目标建立后会被闸门立刻暂停，进入谷期（便宜时段）后自动继续执行。',
  ].join('\n'),
  /**
   * 「追加需求并入既有目标」时注入的指令。与 goalSetupInstruction 的区别：
   * 目标**已经存在**（通常已被闸门停在峰期），所以只让它把新内容合并进 objective，不新建目标。
   * goal id / revision 直接写进指令，模型不必再调 get_goal（指令只允许它调 update_goal）。
   */
  /**
   * 面板「🧾 核对清单」按钮发给模型的那条**用户消息**文本。
   *
   * 以 source.kind='user' 投递（见 /reconcile 路由）：宿主的 `update_goal(edit)` 只在
   * "人类轮次"可用，按钮点击=人的显式动作，所以这里替人发一句话，模型才改得动清单。
   */
  reconcileRequestText: (goalId, remaining) => [
    '【清单核对】请按目标 objective 里的【任务清单】如实核对一遍（这是面板按钮替你发的指令）。',
    '⚠ 本消息里的数字是**点击按钮那一刻的快照，可能已经过期**（比如你刚在别的轮次把清单勾完了）。',
    '第 0 步：先 `get_goal` 读取当前目标的最新 objective 与 revision，**一律以 get_goal 的结果为准**；',
    '   如果清单已经全部 `[x]`：直接回一句"清单已全勾，无需改动"并结束本轮，不要做任何修改。',
    `- 点击时快照：未勾 ${remaining} 条${goalId === '' ? '' : `（目标 ${goalId}）`} —— 仅作参考；`,
    '- 确实做完的：把对应行改成 `- [x]`（其余内容原样保留，别删别改写）；',
    '- 确实没做的：**保持 `- [ ]`**，可在行尾注明原因，或在 objective 末尾新增【暂不实施】段落登记；',
    '  **禁止**把没做的改成 `[x]`，也**禁止**把未完成条目从清单里删除/搬走来凑全勾；',
    '- **不可执行项例外**：若某条确实无法执行（引用的目标已失效/被替换，例如 `update_goal` 返回 stale goal ref；',
    '  或依赖已被取消），允许把它移入【暂不实施】并写明**原因 + 证据**（如"stale goal ref：goal-xxx 已不是当前目标"）；',
    '  仍**禁止**标 `[x]`。这种情况下允许保持"完成"，面板会显示"搁置 N 条（不计完成）"。',
    '- 核对后：清单全勾才保持/标记"完成"；只要还有 `- [ ]`：**不要尝试 resume**（已 complete 的目标宿主不允许恢复，会报 cannot resume … from phase "complete"）；改用 `create_goal` 新建一个"补做剩余 N 项"的新目标（必须带【任务清单】，列出剩余项），并说明还差什么。',
    '- 不要顺手做新的实际工作，本轮只核对清单。',
  ].join('\n'),
  /**
   * 目标被标"完成"、但【任务清单】还有未勾项时的核对指令（2026-11-06 用户拍板加的硬规则）。
   *
   * 为什么需要：目标状态 `phase` 和 objective 里的清单是**两份独立数据** ——
   * `update_goal(action="complete")` 不会检查清单，所以模型可以"零勾选宣布完成"，
   * 面板就会显示"已完成 / 0/N"这种自相矛盾。这里在**下一步**打回一次，要求逐条核对。
   */
  checklistReconcileInstruction: (view, tasks) => {
    const pending = tasks.items
      .map((item, index) => ({ ...item, index: index + 1 }))
      .filter((item) => !item.done)
      .slice(0, 20)
    const lines = [
      '【峰谷闸门 · 完成前先过清单】目标已被标记为"完成"，但 objective 的【任务清单】还有没勾的项 —— 这会被读成"提前宣布完成"。',
      '请只做一件事，做完立刻结束本轮：**核对清单**，不要开始新的实际工作。',
      '1. 逐条核对下面这些未勾项：**确实做完的**，用 update_goal(action="edit") 把对应行改成 `- [x]`（其余内容原样保留）；',
      '2. **确实没做的**：**保持 `- [ ]` 不变**，可以在行尾追加说明（例如 `（待办：本轮不实施）`），也可以在 objective 末尾新增【暂不实施】段落登记原因 ——',
      '   但**禁止**把没做的条目改成 `- [x]`，也**禁止**把未完成条目从【任务清单】里删除/移走来"凑成全勾"；',
      '3. 核对完：清单里**只要还有 `- [ ]`**，就说明这个目标还没真正完成 —— 但注意：**已 complete 的目标不能再 resume**（宿主会报 cannot resume … from phase "complete"），**不要反复尝试 resume**；',
      '4. 还有未勾项时：若当前是**人类轮次**（本轮有用户发的消息），用 `create_goal` 新建一个"补做剩余 N 项"的新目标（必须带【任务清单】，列出剩余项）；若当前是自动轮次（`create_goal` 也会被拒），就直接告诉用户"还差哪几项，回我一句就给这几项开新目标"，不要空转；',
      '5. 只有【任务清单】里全部是 `- [x]` 时，才允许保持/重新标记"完成"（update_goal action="complete"）。',
      '5. **不可执行项例外**（2026-11-18）：若某条确实无法执行（引用的目标已失效/被替换，例如 `update_goal` 返回 `stale goal ref`；',
      '   或它依赖的另一件事已被取消），允许把它移入 objective 末尾的【暂不实施】并写明**原因 + 证据**',
      '   （例如"stale goal ref：goal-958bca41 已不是当前目标"），**仍禁止**标 `[x]`；',
      '   这种情况下允许保持"完成"，但面板会显示"搁置 N 条（不计完成）"，让人知道有未闭环项。',
      '   （注意：这条是给"客观做不到"用的，不许拿它当"删掉难做的项"的捷径 —— 做不到必须给证据。）',
      '',
      `目标 id：${String(view.id)}`,
      `当前 revision：${view.revision}`,
      `未勾项（共 ${tasks.remaining} 条，列前 ${pending.length} 条）：`,
      ...pending.map((item) => `- [ ] ${item.index}. ${item.title}`),
      tasks.remaining > pending.length ? `- …另有 ${tasks.remaining - pending.length} 条，请看 objective 全文` : '',
    ]
    return lines.filter((line) => line !== '').join('\n')
  },
  goalMergeInstruction: (objective, goalId, revision) => [
    '【峰谷闸门 · 追加需求并入目标】现在是峰期（贵），你选择了"观望"。本会话**已有一个被闸门暂停的目标**，而用户刚刚又发了一条新消息。',
    '请只做一件事，做完立刻结束本轮：**不要执行任何实际工作**，**不要调用除 update_goal 以外的任何工具**（目标 id 与 revision 已给你，不必再查；万一 objective 太长被省略，可先 get_goal 取全文）。',
    '1. 理解用户这条新消息真正想要什么（有含糊处按最合理解释，不要反问）；',
    '2. 把它**并入**既有目标：调用 update_goal、action="edit"，把 objective 写成"原有内容 + 新需求"的合并版 —— 保留原有的关键约束与验收口径，**不要删掉旧内容**；',
    '3. 若既有 objective 里有 `【任务清单】` 段落：把新需求也**拆成条目追加进该清单**（沿用 `- [ ] N. <任务> — 验收：<口径>` 格式，序号接着排），并保留已完成项的 `- [x]` 状态；',
    '4. 若既有 objective 里**没有** `【任务清单】` 段落：先补一份（把这次需求拆成 `- [ ] N. <任务> — 验收：<口径>` 条目），再把新需求也追加成条目；',
    '5. 合并完成后：峰期暂停中的目标保持暂停（谷期自动继续）；**已经完成（complete）的目标不会被自动重跑** —— 只把内容与清单补上，不要假装它又开始了。',
    '',
    `目标 id：${goalId}`,
    `当前 revision：${revision}`,
    '',
    '【既有目标的 objective（可能被截断）】',
    objective,
  ].join('\n'),
  /**
   * 目标被**别人**（模型自己 / 人）阻塞、却没写清"需要人做什么"时的提醒。
   * 这类阻塞不是"等到谷期就好"，而是**卡在缺人/缺权限/缺环境**上，必须把待办写到纸面上。
   */
  needsYouInstruction: (blockedMessage, goalId, revision) => [
    '【峰谷闸门 · 说清需要人做什么】本会话的目标现在处于**阻塞**状态，但 objective 里还没有「需要你做什么」。',
    '请只做一件事，做完立刻结束本轮：**不要执行任何实际工作**，**不要调用除 update_goal 以外的任何工具**。',
    '1. 判断卡点类型（缺权限 / 缺环境 / 需要重启 / 需要跑某个程序或脚本 / 需要人去某个系统点一下…）；',
    '2. 调用 update_goal（action="edit"），在 objective 里补一段 —— 单独一行写 `【需要你做什么】`，随后**每条一行**，',
    '   且每条都必须写清三样：**做什么** + **确切命令或文件路径**（如「跑 SQL：D:\\sql\\fix.sql」「重启桌面版」「执行 node scripts/x.mjs」）+ **期望结果**；',
    '3. 旧内容保持完整，别删；写完就结束本轮，目标继续保持阻塞，等人处理完再说。',
    '4. 人**处理完一项就更新一项**（不要等全部完成）：用户说某项做完了 → 立刻**只把那一项**改成 `- [x] …`',
    '   （保留作记录，别删、别动其它行）；改完若仍有未完成项 → 目标继续 blocked，**最后一项完成**才解除阻塞继续干活。',
    '   完成的人工项会从待办列表里移出、以 `- [x]` 留在 objective 里作为记录。',
    '',
    `目标 id：${goalId}`,
    `当前 revision：${revision}`,
    `当前的 blocked_reason：${blockedMessage.length > 0 ? blockedMessage : '（未填写）'}`,
  ].join('\n'),
  /**
   * 目标被阻塞、且还有**未勾选**的人工项时的"逐项对账"提醒。
   * 为什么需要：用户可能已经做完某项却没告诉模型 —— 主动逐项问一次，完成一项就勾一项
   * （用户 2026-10-12 反馈："我已经处理一些阻塞点了，但没更新阻塞完成状态"）。
   */
  reconcileInstruction: (pendingList, goalId, revision) => [
    '【峰谷闸门 · 逐项对账】本会话目标仍处于阻塞，`【需要你做什么】` 里还有未勾选的项。',
    '用户可能**已经做完了其中一些**却没说 —— 请只做这一件事，做完立刻结束本轮：',
    '1. 把下面这份未完成清单原样列给用户，**逐项问他"这项做完了吗"**（一次问清，别猜）；',
    '2. 用户确认做完的：调用 update_goal（action="edit"），**只改那一行**成 `- [x] …`（保留作记录，别删、别动其它行）；',
    '3. **完成一项就更新一项**，不要等全部完成；若仍有未完成项 → 目标继续 blocked；最后一项完成 → 解除阻塞并继续干活。',
    '',
    `目标 id：${goalId}`,
    `当前 revision：${revision}`,
    '',
    '【未完成的人工项】',
    pendingList,
  ].join('\n'),
  /**
   * **所有目标通用**的"先列任务再执行"提醒（软提醒，不拦执行）。
   * 触发条件：本会话目标存在、且 objective 里还没有 `【任务清单】` 段落。
   */
  planFirstInstruction: (objective, goalId, revision) => [
    '【峰谷闸门 · 先列任务再执行】本会话的目标还没有任务清单。请按"先分析 → 列任务 → 再执行"的顺序做：',
    '1. 先把需求**分析**清楚：要交付什么、边界与约束是什么、怎么算做完；',
    '2. 把任务**拆成清单**写进目标 objective：调用 update_goal、action="edit"，在原有内容里补一段 ——',
    '   单独一行写 `【任务清单】`，随后每条任务一行：`- [ ] N. <任务> — 验收：<口径>`（旧内容保持完整，别删）；',
    '3. 然后才开始按清单执行；每完成一条就把 `[ ]` 改成 `[x]`（进度面板与目标视图都会跟着显示）。',
    '',
    `目标 id：${goalId}`,
    `当前 revision：${revision}`,
    '',
    '【目标现有 objective（可能被截断）】',
    objective,
  ].join('\n'),
  /**
   * 峰期"持住但**不吞消息**"时注入的一次性指令（★ 2026-10-13 用户实测报的 bug）。
   *
   * 背景：峰期选 D（或选 B 观望）之后，本会话被 hold；用户随后又发消息时，
   * 闸门原来直接 `{kind:'reject'}` 把这一步拒掉 —— 而宿主对 reject 的处理是
   * **丢弃这一步 claim 到的全部消息**（不写 session 日志），用户刚打的字就**静默消失**了
   * （实测 `session-9ddd4a8f` turn 161 / 162：turn/start → turn/end(blocked)，中间没有任何 step）。
   * 所以只要这一步**带着人写的文本**，闸门就先放行一步、把文本落进会话日志，同时用这条指令
   * 明确"只回一句话、别干活"，下一步再拦住整轮。内容绝不丢。
   */
  holdInstruction: [
    '【峰谷闸门 · 正在持住（峰期）】用户在你被 hold（选过"观望 B"或"加仓 D 收尾"）之后又发了一条消息。',
    '现在**只做一件事**：用一两句话说明你已收到这条消息、现在处于峰期所以先不执行；',
    '如果本会话有目标，说明这条需求会在进入谷期（便宜时段）后并入/继续那个目标。',
    '',
    '**不要调用任何工具**（包括 update_goal / create_goal）；**不要开始做任何实际工作**；不要展开细节、不要列计划，说完就结束本轮。',
  ].join('\n'),
  /**
   * 用户主动点「拆解」时注入的一次性指令（2026-10-29 用户要求：默认"待拆解"，
   * 点了才真的按 objective 分析并写出【任务清单】）。
   *
   * 只允许 update_goal（edit），不改设定、不干活；写完立刻结束本轮。
   * 目标 id / revision / 当前 objective 一并给出，模型不必再查。
   */
  decomposeInstruction: (view) => [
    '【峰谷闸门 · 拆解目标】用户点了「拆解」：请按本目标的 objective 把需求拆成**任务清单**并写进 objective。',
    '只做这一件事，做完立刻结束本轮：**不要执行任何实际工作**；**不要调用除 update_goal 以外的任何工具**。',
    '1. 读懂下面这份 objective 真正要交付什么（有含糊处按最合理解释，不要反问）；',
    '2. 调用 update_goal、action="edit"：**原内容一字不删**，在末尾补一段 ——',
    '   单独一行写 `【任务清单】`，随后每条任务一行：`- [ ] N. <任务> — 验收：<口径>`；',
    '   条目要可执行、可验收；若已有 `【任务清单】` 段落则复用它、别写第二份；',
    '3. 写完结束本轮；不要开始执行清单里的任何任务。',
    '',
    `目标 id：${String(view?.id ?? '')}`,
    `当前 revision：${String(view?.revision ?? '')}`,
    '',
    '【当前 objective】',
    String(view?.objective ?? ''),
  ].join('\n'),
  tool: {
    name: 'tariff_gate',
    description:
      '峰谷闸门：查询当前是峰期还是谷期、本会话策略、被闸门暂停的任务，并手动设置本会话策略。'
      + ' action=status 只查询；pass 让本会话在本次峰期窗口内放行（不再询问）；'
      + ' defer 停止本会话任务并等谷期自动继续；auto 清除本会话手动策略、恢复询问。',
    action: 'status | pass | defer | auto',
    title: '峰谷闸门',
  },
}

/** 峰期暂停的归属标记；goal.blockedReason.code 要求 lower-kebab-case。 */
const BLOCK_CODE = 'tariff-gate-peak'

/**
 * 宿主 `dsh-goal-round-driver` 在目标轮被 pre-step 拒绝时写入的阻塞原因（2026-12-25 实测）：
 *   ctx.goals.block(agent, ref, { code: 'prompt-rejected', message: 'Goal round was rejected before entering its step.' })
 * 如果闸门拒绝目标轮之前漏了把目标 block 成自己的 code（1.8.32 的 sleep 分支就是这样），宿主就会用
 * 这个 code 覆盖 blockedReason → 面板误判成"需要你处理（非闸门阻塞）"，谷期/20:00 也不会自动恢复。
 * 所以这个组合也算「闸门暂停」，面板与 resumeAll 都要认它。
 */
const HOST_ROUND_REJECT_CODE = 'prompt-rejected'
const HOST_ROUND_REJECT_MESSAGE = 'Goal round was rejected before entering its step.'

/** 这个 blockedReason 是不是闸门（或宿主代替闸门）写的峰期暂停。 */
function isGateBlockedReason(reason) {
  if (reason === undefined || reason === null) return false
  if (reason.code === BLOCK_CODE) return true
  return reason.code === HOST_ROUND_REJECT_CODE && String(reason.message ?? '') === HOST_ROUND_REJECT_MESSAGE
}

/**
 * 目标里的任务清单段落名（功能2 · 方案 A：清单存在 goal objective 里）。
 *
 * 约定：objective 里单独一行 `【任务清单】` 起头，随后每条任务一行，格式固定为
 *   `- [ ] 1. <任务> — 验收：<口径>`（做完把 `[ ]` 改成 `[x]`）。
 *
 * 为什么放 objective 里：dsh 的 `todo_write` 清单在每轮 `turn/start` 时会被**清空**
 * （`dsh-tool-todo/lib/index.js:86`），plan mode 是"先批方案再动手"的审批闸门而不是进度看板，
 * 而 objective 是跨轮持久、且用户能在目标视图里看到的东西。
 */
export const TASK_SECTION = '【任务清单】'

/**
 * 从 goal objective 里解析任务清单进度。
 *
 * 段落头**容忍变体**：除了标准的 `【任务清单】`，任何「含『清单』二字」的 `【…】` 标题都认
 * （例如模型把标题改写成 `【已完成的清单项（据产物核对）】`）。原因：2026-10-28 实测
 * 用户说"已经完成的你就标记"，模型 `update_goal` 重写 objective 时把标题换成了
 * `【已完成的清单项（据产物/代码核对）】` —— 旧实现只认精确标题，于是清单被解析成 0 条，
 * 面板显示"尚未拆解"，而目标已是 complete、闸门也不会再提醒，用户就以为"没帮我拆解"。
 *
 * @param objective - 目标正文（可空、可非字符串）。
 * @returns `{ total, done, remaining, current, items }`；没有清单时 `total=0`、`current=''`。
 */
export function parseTaskChecklist(objective) {
  const items = []
  let inSection = false
  for (const line of String(objective ?? '').split(/\r?\n/)) {
    const heading = /^\s*【([^】]*)】\s*$/.exec(line)
    if (heading !== null) {
      // 含「清单」的段落头 = 任务清单（兼容模型改写标题）；其它 `【…】` 段落头一律结束清单。
      inSection = heading[1].includes('清单')
      continue
    }
    if (!inSection) continue
    const matched = /^\s*[-*]\s*\[([ xX])\]\s*(.+?)\s*$/.exec(line)
    if (matched !== null) items.push({ done: matched[1].toLowerCase() === 'x', title: matched[2] })
  }
  const doneCount = items.filter((item) => item.done).length
  const current = items.find((item) => !item.done)
  return {
    total: items.length,
    done: doneCount,
    remaining: items.length - doneCount,
    current: current === undefined ? '' : current.title,
    items,
  }
}

/** 目标里"需要人做什么"的段落名（阻塞时由模型补写；面板会用醒目样式展示）。 */
export const NEEDS_SECTION = '【需要你做什么】'

/** "搁置/不做"类段落头（模型有时把未做的项搬到这里，别让它冒充"完成"）。 */
const DEFERRED_HEADING = /暂不实施|后续待办|延后|不做|暂缓/

/**
 * 已勾选、但标题里写着"没做/暂不实施"这类词 —— 典型的"用 [x] 掩盖未做"。
 *
 * 2026-11-26 修误报：任务描述里本身可能含"【暂不实施】"字样（例如"移入【暂不实施】+ 原因 + 证据"），
 * 那是**对规则的解释**，不是状态。所以只认"状态式"写法 —— 关键字后面紧跟冒号：
 *   `— 暂不实施：当前循环页可查看表格`   ✅ 真的没做
 *   `— 1.8.18：移入【暂不实施】+ 原因…`  ❌ 描述规则，不算假完成
 */
const FAKE_DONE_TITLE = /(?:暂不实施|未实施|部分完成|待后续|待确认|待实施)\s*[:：]|(?:^|[\s—\-（(])(?:未做|不做)\s*[:：]/

/**
 * 统计 objective 里"搁置"段落的条目数（【暂不实施】/【后续待办】等）。
 *
 * 2026-11-06 实测：模型为了满足"清单全勾才允许完成"，会把没做的条目**搬出【任务清单】**、
 * 放进【暂不实施】，于是面板显示"X/X 全完成"其实没做。这里单独数出来，面板要显式提示。
 */
export function countDeferred(objective) {
  let inSection = false
  let count = 0
  for (const line of String(objective ?? '').split(/\r?\n/)) {
    const heading = /^\s*【([^】]*)】\s*$/.exec(line)
    if (heading !== null) {
      inSection = DEFERRED_HEADING.test(heading[1])
      continue
    }
    if (!inSection) continue
    if (/^\s*[-*]\s*\S/.test(line)) count += 1
  }
  return count
}

/** 已勾选项里"标题却在说没做"的条目（疑似用 [x] 掩盖未完成）。 */
export function countFakeDone(tasks) {
  const items = tasks !== undefined && Array.isArray(tasks.items) ? tasks.items : []
  return items.filter((item) => item.done === true && FAKE_DONE_TITLE.test(String(item.title ?? ''))).length
}

/**
 * 解析 objective 里 `【需要你做什么】` 段落：**每条一个对象** `{ done, text }`。
 * 支持勾选态 —— 人处理完后写成 `- [x] 跑 SQL：…`（保留作记录），未完成的写 `- [ ] …` 或直接一行。
 * 约定：每条写清 **做什么 + 确切命令/文件路径 + 期望结果**，
 * 例如「跑 SQL：D:\sql\fix-report.sql（期望：report 表多出 3 行）」。
 */
export function parseNeedsYou(objective) {
  const out = []
  let inSection = false
  for (const line of String(objective ?? '').split(/\r?\n/)) {
    if (line.trim() === NEEDS_SECTION) {
      inSection = true
      continue
    }
    if (inSection && /^\s*【[^】]*】\s*$/.test(line)) {
      inSection = false
      continue
    }
    if (!inSection) continue
    // `- [x] 文本` / `- [ ] 文本` → 带勾选态
    const checked = /^\s*(?:[-*]\s*)?\[([ xX])\]\s*(.+?)\s*$/.exec(line)
    if (checked !== null) {
      out.push({ done: checked[1].toLowerCase() === 'x', text: checked[2] })
      continue
    }
    const text = line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim()
    if (text.length > 0) out.push({ done: false, text })
  }
  return out
}

/**
 * 会话格式 v4 的消息 `source.kind`。
 *
 * ⚠ 血的教训（2026-09-29 实测）：format v4 **明确拒绝 `kind: "plugin"`** ——
 * 那条注入的指令一落盘就抛
 * `SessionFormatError: format v4 message requires a producer-owned source kind`
 * （见 `dsh-session-format-v3-to-v4` 的准入函数 `source()`：
 * `... || value["kind"] === "plugin"` 就 throw）。v3 时代那种
 * `{kind:'plugin', plugin:'x'}` 在迁移时会被改写成"生产者自己的 kind"。
 * 官方 `dsh-time-context` 走的就是我们这条 pre-step 决策通道，现在用的是
 * `kind: name` + `form:"snapshot"` + `sections`，这里照抄它的形状。
 */
const PRODUCER_KIND = name

/** 决策日志保留条数。 */
const MAX_DECISIONS = 40
/** 一分钟的毫秒数 / 一天的分钟数。 */
const MINUTES_PER_DAY = 1440

// ── 时间工具 ────────────────────────────────────────────────────────────────

/**
 * 解析 `"HH:MM-HH:MM"` 为当日分钟区间。
 * @param text - 形如 `"18:00-09:00"` 的窗口文本。
 * @returns `{ start, end }` 当日分钟数；`end < start` 表示跨午夜。
 * @throws 当文本不是合法窗口时。
 */
function parseWindow(text) {
  const match = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(String(text).trim())
  if (match === null) throw new Error(`tariff-gate: valleyWindows 项 ${JSON.stringify(text)} 不是 "HH:MM-HH:MM"`)
  const start = Number(match[1]) * 60 + Number(match[2])
  const end = Number(match[3]) * 60 + Number(match[4])
  if (start > 1439 || end > 1439) throw new Error(`tariff-gate: valleyWindows 项 ${JSON.stringify(text)} 超出 00:00-23:59`)
  return { start, end }
}

/** 当前时刻的当日分钟数。 */
function minuteOfDay(now) {
  return now.getHours() * 60 + now.getMinutes()
}

/** 本地日期键 `YYYY-MM-DD`（用本机时区，和峰谷窗口同一套本地时间）。 */
export function dayKeyOf(now) {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * 解析 `"YYYY-MM-DD~YYYY-MM-DD"` 节假日区间（含首尾）。ISO 日期字符串可直接按字典序比较。
 * @throws 当格式不对或起始晚于结束时。
 */
function parseHolidayRange(text) {
  const matched = /^(\d{4}-\d{2}-\d{2})~(\d{4}-\d{2}-\d{2})$/.exec(String(text).trim())
  if (matched === null) throw new Error(`tariff-gate: holidayRanges 项 ${JSON.stringify(text)} 不是 "YYYY-MM-DD~YYYY-MM-DD"`)
  const start = matched[1]
  const end = matched[2]
  if (start > end) throw new Error(`tariff-gate: holidayRanges 项 ${JSON.stringify(text)} 起始日期晚于结束日期`)
  return { start, end }
}

/** 把数组或 Set 统一按 Set 查询。 */
function asSet(value) {
  if (value instanceof Set) return value
  return new Set((value ?? []).map((item) => String(item).trim()).filter((item) => item !== ''))
}

/**
 * 这一天是否"全天谷期"，以及原因。
 *
 * 规则（优先级从高到低）：
 * 1. `makeupWorkdays`（调休上班）→ 不算全天谷期，按正常 `valleyWindows` 判断；
 * 2. `holidayDates` / `holidayRanges`（法定节假日）→ 全天谷期；
 * 3. `weekendsAreValley` 且周六/周日 → 全天谷期；
 * 4. 其它 → 按窗口判断。
 *
 * @param now - 任意时刻（只用其本地日期）。
 * @param options - 配置项；`holidayDates`/`makeupWorkdays` 可以是数组或 Set。
 * @returns `''`（按窗口判断）、`'holiday'` 或 `'weekend'`。
 */
export function fullDayValleyReason(now, options = {}) {
  const day = dayKeyOf(now)
  if (asSet(options.makeupWorkdays).has(day)) return ''
  if (asSet(options.holidayDates).has(day)) return 'holiday'
  for (const range of options.holidayRanges ?? []) {
    const start = typeof range === 'string' ? range.split('~')[0] : range.start
    const end = typeof range === 'string' ? range.split('~')[1] : range.end
    if (day >= start && day <= end) return 'holiday'
  }
  const weekendsAreValley = options.weekendsAreValley ?? true
  const weekday = now.getDay()
  if (weekendsAreValley && (weekday === 0 || weekday === 6)) return 'weekend'
  return ''
}

/** 全天谷期的中文原因。 */
export function fullDayValleyLabel(reason) {
  if (reason === 'holiday') return '节假日'
  if (reason === 'weekend') return '周末'
  return ''
}

/**
 * 某一分钟处于谷期还是峰期。
 * @param minute - 当日分钟数。
 * @param windows - 已解析的谷期窗口。
 * @returns `'valley'` 或 `'peak'`。
 */
function phaseAt(minute, windows) {
  for (const window of windows) {
    if (window.start <= window.end) {
      if (minute >= window.start && minute < window.end) return 'valley'
    } else if (minute >= window.start || minute < window.end) {
      return 'valley'
    }
  }
  return 'peak'
}

/**
 * 下一个峰谷切换点。
 * @param minute - 当日分钟数。
 * @param windows - 已解析的谷期窗口。
 * @returns `{ minutes, label }`：距切换还有多少分钟，以及 `"今天/明天 HH:MM 转入X期"`。
 */
function nextBoundary(minute, windows) {
  let best = null
  for (const window of windows) {
    const points = [
      { at: window.start, to: 'valley' },
      { at: window.end, to: 'peak' },
    ]
    for (const point of points) {
      let delta = point.at - minute
      let tomorrow = false
      if (delta <= 0) {
        delta += MINUTES_PER_DAY
        tomorrow = true
      }
      if (best === null || delta < best.delta) best = { delta, at: point.at, tomorrow, to: point.to }
    }
  }
  if (best === null) return { minutes: 0, label: '未配置谷期窗口' }
  const hh = String(Math.floor(best.at / 60)).padStart(2, '0')
  const mm = String(best.at % 60).padStart(2, '0')
  const when = best.tomorrow ? '明天' : '今天'
  const phase = best.to === 'valley' ? '谷期' : '峰期'
  return { minutes: best.delta, label: `${when} ${hh}:${mm} 转入${phase}` }
}

/** 带前缀的宿主日志。 */
function log(message) {
  console.log(`[tariff-gate] ${message}`)
}

// ── 插件本体 ────────────────────────────────────────────────────────────────

/**
 * 注册峰谷闸门：峰谷轮询、目标自动暂停/继续、步骤闸门、`tariff_gate` 模型工具。
 * @param ctx - Cordis 上下文（宿主平面）。
 * @param config - {@link Config} 解析后的部署配置。
 */
export function apply(ctx, config) {
  const cfg = config ?? {}
  if (cfg.enabled !== undefined && cfg.enabled === false) {
    log('已通过 config.enabled=false 禁用')
    return
  }

  const windows = (cfg.valleyWindows ?? ['12:00-14:00', '18:00-09:00']).map(parseWindow)
  // 2026-12-05 用户反馈："周末和节假日是全天谷期的，这个没有生效" —— 这两类日子要整天放行。
  const fullDay = {
    weekendsAreValley: cfg.weekendsAreValley ?? true,
    holidays: new Set((cfg.holidayDates ?? []).map((text) => String(text).trim()).filter((text) => text !== '')),
    holidayRanges: (cfg.holidayRanges ?? []).map(parseHolidayRange),
    makeupWorkdays: new Set((cfg.makeupWorkdays ?? []).map((text) => String(text).trim()).filter((text) => text !== '')),
  }
  const pollMs = cfg.pollMs ?? 30000
  const askTimeoutMs = cfg.askTimeoutMs ?? 120000
  const startupGraceMs = cfg.startupGraceMs ?? 0
  const goalHandoff = cfg.goalHandoff ?? true
  const goalSetupMaxSteps = cfg.goalSetupMaxSteps ?? 3
  const statePath = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'tariff-gate-state.json')

  const startedAt = Date.now()
  /** 会话 → 本次峰期窗口内已选 A（梭哈），不再询问。 */
  const passes = new Set()
  /** 会话 → 被 B 压住的回合号（-1 表示手动持续观望）。 */
  const deferred = new Map()
  /**
   * 会话 → 选 E「晚上 8 点再开工」的唤醒时间戳（ms）。
   * 独立于 deferred：峰谷切换时 deferred 会被清空，而 E 必须一直等到 20:00
   * （即使 18:00 已经进入谷期，也要等到 20:00 才恢复本会话）。
   */
  const sleepUntil = new Map()
  /** 会话 → 选了 C 之后放行的回合号：该回合剩下的步骤不再询问，下一轮重新问。 */
  const cTurns = new Map()
  /** 方案 5：选了「加仓！激进加仓」的会话 —— 本轮**完整跑完**，之后只认"目标真正结束"才转 B。 */
  const aggressive = new Set()
  /** 会话 → 选 D 时的回合号：**本轮必须完整跑完**，转换只允许发生在下一轮。 */
  const aggressiveTurn = new Map()
  /** 会话 → 选 D 时是否**本来就有活跃目标**；没有的话不许把"无目标"当成"目标结束"。 */
  const aggressiveHadGoal = new Map()
  /** 会话 → 目标交接进行中的回合：{ turn, steps, text }。建好目标就阻塞。 */
  const goalSetup = new Map()
  /**
   * 会话 → 正在"把追加需求并入既有目标"的回合：
   * `{ turn, steps, text, goalId, baseRevision, baseObjective }`。
   * 用于"峰期已选 B、目标已被暂停，用户又发一句又选 B"的场景 —— 新内容必须并进目标而不是丢掉。
   */
  const goalMerge = new Map()
  /**
   * 会话 → "已提醒先规划"的标记（`<goalId>@<turn>`）。
   * 每个回合最多提醒一次；目标一旦有了【任务清单】就自然失效（不再进这个分支）。
   */
  const planNudged = new Map()
  /**
   * 会话 → 已经"持住但把消息落地"过的回合号。
   *
   * 峰期被 hold（deferred / aggressive 收尾 / rejectedSteps）时，用户新发的话**不能吞**：
   * 那个回合的第 1 步先放行一次，把文本写进会话日志并注入 {@link STRINGS.holdInstruction}
   * （只回一句话、别干活），随后这个回合的**后续步骤**立刻按 hold 拒绝，于是整轮到此为止、
   * 目标照旧停在峰期。这条 map 就是"本回合的第 1 步已经落地过了"的标记。
   */
  const holdSteps = new Map()
  /**
   * 会话 → { key, count }：**完成前先过清单**的节流记录。
   *
   * key = `${goalId}@${revision}`；同一个 revision 最多打回 2 次（防止模型反复不改、无限注入）。
   * 模型改过 objective（revision 变化）后又出现"完成但清单未勾"，会重新计数。
   */
  const checklistGuard = new Map()
  /**
   * 会话 → 已点了「拆解」、等下一个步骤落地执行。
   *
   * 面板上的「拆解」按钮发 `POST {PANEL_ROUTE_PREFIX}/decompose {session}` 到这里；
   * 下一次该会话有步骤要跑时（不论峰期被 hold 还是谷期正常跑），闸门先放行这一步并注入
   * {@link STRINGS.decomposeInstruction}（只允许 update_goal，不许干活），然后清掉标记。
   */
  const decomposePending = new Set()
  /** 已拒绝过的 会话:回合:步骤，防止同一位置反复询问。 */
  const rejectedSteps = new Set()
  /** 已询问过的 会话:回合:步骤。 */
  const askedSteps = new Set()
  /** 最近的决策流水。 */
  const decisions = []
  let lastPhase = (() => {
    const now = new Date()
    return fullDayValleyReason(now, fullDay) !== '' ? 'valley' : phaseAt(minuteOfDay(now), windows)
  })()
  let preStepSeen = 0
  let lastPreStep = null
  let lastTick = null
  let lastError = null

  /** 当前峰期状态；周末/法定节假日整天算谷期。 */
  const phaseNow = () => {
    const now = new Date()
    if (fullDayValleyReason(now, fullDay) !== '') return 'valley'
    return phaseAt(minuteOfDay(now), windows)
  }
  /** 下一个切换点的中文描述。 */
  const boundaryNow = () => {
    const now = new Date()
    const fullDayReason = fullDayValleyReason(now, fullDay)
    if (fullDayReason !== '') return `今天全天谷期（${fullDayValleyLabel(fullDayReason)}），无需等到点`
    return nextBoundary(minuteOfDay(now), windows).label
  }

  /** 记一条决策。 */
  function decide(event, detail) {
    decisions.push({ at: new Date().toISOString(), event, ...detail })
    if (decisions.length > MAX_DECISIONS) decisions.splice(0, decisions.length - MAX_DECISIONS)
  }

  /** 读出所有 live agent 上的目标状态（只取标量，不搬运 live 对象）。 */
  function goalRows() {
    const rows = []
    const agents = ctx.get('agents')
    if (agents === undefined) return rows
    let live = []
    try {
      live = agents.list()
    } catch (error) {
      lastError = String(error)
      return rows
    }
    for (const agent of live) {
      const view = goalOf(agent)
      if (view === undefined) continue
      const blocked = view.blockedReason
      const tasks = parseTaskChecklist(view.objective)
      // 2026-11-06 用户反馈："目标显示已完成，但清单 0/6" —— 模型把目标标记 complete 却没勾清单。
      // 这不是闸门能强行纠正的（完成状态由模型/人写），但必须让面板说出来，否则看起来"到底完成没完成"。
      const inconsistent = view.phase === 'complete' && tasks.remaining > 0
      // 更隐蔽的一种：把没做的条目搬进【暂不实施】/或直接标 [x] 写"暂不实施"，凑成"全完成"。
      const fakeDone = countFakeDone(tasks)
      const deferred = countDeferred(view.objective)
      rows.push({
        session: String(agent.id),
        phase: view.phase,
        activation: view.activation,
        roundsStarted: view.roundsStarted,
        maxGoalRounds: view.maxGoalRounds,
        objective: String(view.objective ?? '').slice(0, 120),
        // 面板用：解析 objective 里的【任务清单】（objective 字段本身只留前 120 字用于显示）。
        tasks,
        badge: view.phase === 'blocked'
          ? (isGateBlockedReason(blocked) ? '峰期已暂停（闸门）' : '已阻塞（需要人处理）')
          : view.phase === 'active' ? '谷期运行中' : String(view.phase ?? ''),
        /** 阻塞详情：谁停的、为什么。面板据此把阻塞显示得更醒目。 */
        blocked: blocked === undefined ? null : { code: String(blocked.code ?? ''), message: String(blocked.message ?? '') },
        /** 从 objective 的【需要你做什么】解析出的"要人做的事"，每条都该带确切命令/路径。 */
        needsYou: parseNeedsYou(view.objective),
        ownedByGate: view.phase === 'blocked' && isGateBlockedReason(blocked),
        /** 已完成但清单还有未勾项 —— 面板要提示"完成状态与清单不一致"。 */
        inconsistent,
        /** 已勾选但标题写着"暂不实施/未做" —— 疑似用 [x] 掩盖未完成。 */
        fakeDone,
        /** 被搬进【暂不实施】/【后续待办】的条目数（不计完成）。 */
        deferred,
      })
    }
    return rows
  }

  /** 把当前状态写到状态文件，供人（或 agent）查看；失败不影响闸门。 */
  function writeState() {
    try {
      const phase = phaseNow()
      const payload = {
        plugin: name,
        phase,
        phaseLabel: phase === 'valley' ? '谷期（便宜）' : '峰期（贵）',
        localTime: new Date().toString(),
        nextBoundary: boundaryNow(),
        valleyWindows: (cfg.valleyWindows ?? []).slice(),
        // 周末/节假日全天谷期（2026-12-05 用户反馈"没有生效"）
        fullDayValley: {
          today: fullDayValleyLabel(fullDayValleyReason(new Date(), fullDay)) || '',
          weekendsAreValley: fullDay.weekendsAreValley,
          holidays: Array.from(fullDay.holidays),
          holidayRanges: fullDay.holidayRanges.map((range) => `${range.start}~${range.end}`),
          makeupWorkdays: Array.from(fullDay.makeupWorkdays),
        },
        effective: { pollMs, askTimeoutMs, startupGraceMs },
        startedAt: new Date(startedAt).toISOString(),
        startupGraceRemainingSeconds: Math.max(0, Math.ceil((startupGraceMs - (Date.now() - startedAt)) / 1000)),
        passSessions: Array.from(passes),
        deferredSessions: Array.from(deferred.keys()),
        // 选了 C 的会话：该回合剩下的步骤放行，下一轮重新询问。
        cTurnSessions: Array.from(cTurns.entries()).map(([session, turn]) => ({ session, turn })),
        // 方案 5：选了「加仓！激进加仓」的会话（目标一结束就自动转 B）。
        aggressiveSessions: Array.from(aggressive),
        // 正在做目标交接的会话（选了 B 且当时没有目标模式）。
        goalSetupSessions: Array.from(goalSetup.entries()).map(([session, setup]) => ({ session, turn: setup.turn, steps: setup.steps })),
        // 正在把"追加需求"并入既有目标的会话（已有被暂停的目标时又选了 B）。
        goalMergeSessions: Array.from(goalMerge.entries()).map(([session, merge]) => ({ session, turn: merge.turn, steps: merge.steps, goalId: merge.goalId })),
        // 峰期被 hold、但本回合已把用户消息落地过一次的会话（只放行第 1 步，后续步骤照旧拦）。
        holdDeliverSessions: Array.from(holdSteps.entries()).map(([session, turn]) => ({ session, turn })),
        // 各会话手动策略（pass / defer / sleep；没列出的默认 ask）——面板单选组与状态自查都用它。
        sessionPolicies: policyMap(),
        // 选了 E「晚上 8 点再开工」的会话：等到该时间点自动恢复本会话。
        sleepUntilSessions: Array.from(sleepUntil.entries()).map(([session, until]) => ({ session, until: new Date(until).toISOString() })),
        // 已点「拆解」、等下一个步骤落地执行的会话。
        decomposePending: Array.from(decomposePending),
        preStepSeen,
        lastPreStep,
        lastTick,
        goals: goalRows(),
        decisions: decisions.slice(-MAX_DECISIONS),
        lastError,
      }
      mkdirSync(dirname(statePath), { recursive: true })
      writeFileSync(statePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    } catch (error) {
      console.error('[tariff-gate] 写状态文件失败:', String(error))
    }
  }

  // ── 目标读写 ──────────────────────────────────────────────────────────────

  /** 读某个 agent 的当前目标；任何失败都当"没有"。 */
  function goalOf(agent) {
    const goals = ctx.get('goals')
    if (goals === undefined) return undefined
    try {
      return goals.get(agent)
    } catch {
      return undefined
    }
  }

  /** 峰期暂停：block 成带归属标记的 blocked，谷期可恢复。 */
  function blockForPeak(agent, view, message = STRINGS.blockMessage) {
    const goals = ctx.get('goals')
    if (goals === undefined) return false
    try {
      goals.block(agent, { id: view.id, revision: view.revision }, { code: BLOCK_CODE, message })
      log(`峰期自动暂停 -> ${agent.id} | ${view.objective}`)
      decide('peak-block', { session: String(agent.id), objective: String(view.objective ?? '').slice(0, 120) })
      return true
    } catch (error) {
      lastError = String(error)
      console.error(`[tariff-gate] 峰期暂停失败 ${agent.id}:`, String(error))
      return false
    }
  }

  /** 谷期恢复：只恢复带我们归属标记的 blocked 目标。 */
  function resumeForValley(agent, view) {
    const goals = ctx.get('goals')
    if (goals === undefined) return false
    try {
      goals.resume(agent, { id: view.id, revision: view.revision })
      log(`谷期自动继续 -> ${agent.id} | ${view.objective}`)
      decide('valley-resume', { session: String(agent.id), objective: String(view.objective ?? '').slice(0, 120) })
      return true
    } catch (error) {
      lastError = String(error)
      console.error(`[tariff-gate] 谷期恢复失败 ${agent.id}:`, String(error))
      return false
    }
  }

  /** 遍历 live agent，失败只记账不抛。 */
  function forEachLiveAgent(fn) {
    const agents = ctx.get('agents')
    if (agents === undefined) return
    let live = []
    try {
      live = agents.list()
    } catch (error) {
      lastError = String(error)
      return
    }
    for (const agent of live) fn(agent)
  }

  /** 峰期：把所有"已激活且已武装"的目标停掉，停止自动续跑。 */
  function pauseArmed() {
    forEachLiveAgent((agent) => {
      if (passes.has(String(agent.id))) return
      if (isSleeping(String(agent.id))) return
      const view = goalOf(agent)
      if (view === undefined) return
      if (view.phase !== 'active') return
      if (view.activation !== 'armed') return
      blockForPeak(agent, view)
    })
  }

  /**
   * 谷期恢复：认领并恢复带归属标记的 blocked 目标（含上次进程留下的）。
   * @param onlySid - 只处理这个会话；省略表示所有会话（谷期到点的正常路径）。
   */
  function resumeAll(onlySid) {
    forEachLiveAgent((agent) => {
      if (onlySid !== undefined && String(agent.id) !== onlySid) return
      if (isSleeping(String(agent.id))) return
      const view = goalOf(agent)
      if (view === undefined) return
      if (view.phase !== 'blocked') return
      if (!isGateBlockedReason(view.blockedReason)) return
      resumeForValley(agent, view)
    })
  }

  /** 选 E「晚上 8 点再开工」的唤醒时间：今天 20:00（已过则次日 20:00），本地时间。 */
  function nextSleepWakeAt(now = new Date()) {
    const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 20, 0, 0, 0)
    if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1)
    return at.getTime()
  }

  /** 本会话是否正在「等到 20:00」的睡眠中（到点即视为醒来，不在这里删除记录）。 */
  function isSleeping(sid) {
    const until = sleepUntil.get(String(sid))
    return until !== undefined && Date.now() < until
  }

  /** 把到点的 E 会话唤醒：解除睡眠并恢复本会话目标（只处理指定会话，或全部）。 */
  function wakeDue(onlySid) {
    let woke = false
    const nowMs = Date.now()
    for (const [sid, until] of Array.from(sleepUntil.entries())) {
      if (onlySid !== undefined && sid !== onlySid) continue
      if (nowMs < until) continue
      sleepUntil.delete(sid)
      deferred.delete(sid)
      const phase = phaseNow()
      log(`等到晚上 20:00 到点：恢复本会话开工 -> ${sid}`)
      decide('sleep-wake', { session: sid, until: new Date(until).toISOString(), phase })
      if (phase === 'valley') {
        resumeAll(sid)
      } else {
        // 自定义窗口下 20:00 仍是峰期：按本会话本次峰期放行处理（类似 A 梭哈）。
        passes.add(sid)
        resumeAll(sid)
      }
      woke = true
    }
    return woke
  }

  // ── 目标交接：先把你发的话变成目标，再阻塞 ────────────────────────────────
  //
  // 旧行为：峰期选 B 直接 reject 这一步 —— 用户刚发的内容没人读，等于白扔。
  // 新行为：没有目标模式的会话，先放行一步并注入"只建目标、别干活"的指令，
  //        等目标真的建起来，再把它停到谷期；模型没建成功则由插件按原话兜底。

  /** 本会话是否已处于目标模式：有目标且未完成。 */
  function goalModeOf(agent) {
    const view = goalOf(agent)
    if (view === undefined) return undefined
    return view.phase === 'complete' ? undefined : view
  }

  /** 把目标停到谷期：active 才需要 block；已经是本闸门停的就算成功。 */
  function stopGoalForPeak(agent, message = STRINGS.blockMessage) {
    const view = goalOf(agent)
    if (view === undefined) return false
    if (view.phase === 'active') return blockForPeak(agent, view, message)
    return view.phase === 'blocked' && isGateBlockedReason(view.blockedReason)
  }

  /** 取一步入站消息里**人写的**文本；跳过插件自己注入的指令。 */
  function collectUserText(messages) {
    const parts = []
    for (const message of messages ?? []) {
      const source = message?.source
      if (source !== undefined && source !== null && source.kind === 'plugin') continue
      for (const block of message?.content ?? []) {
        if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text)
        }
      }
    }
    return parts.join('\n\n').trim()
  }

  /**
   * 本步是否属于"自动的目标轮"——整轮里只有 goal 来源的消息、没有人在说话。
   * 这种轮次在峰期应该静默停掉，而不是弹 A/B/C 去问一个不在场的人。
   */
  function isAutomaticGoalRound(messages) {
    let sawGoal = false
    for (const message of messages ?? []) {
      const kind = message?.source?.kind
      if (kind === 'user') return false
      if (kind === 'goal') sawGoal = true
    }
    return sawGoal
  }

  /**
   * 放行本步，同时注入"只建目标、别干活"的一次性指令（随本轮会话日志保留）。
   * 必须**先 `await next()`** 再往决策里追加消息：直接返回 `{kind:'enter'}` 会跳过
   * 下游的 pre-step 监听器（session-reference、time-context 等都挂在这条链上）。
   */
  async function enterWithGoalInstruction(next, text = STRINGS.goalSetupInstruction) {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    return {
      ...decision,
      messages: [
        ...decision.messages,
        createUserMessage({
          content: [{ type: 'text', text }],
          // v4 要求"生产者自己的 kind"；kind:'plugin' 会被格式校验拒绝（见 PRODUCER_KIND）。
          source: {
            kind: PRODUCER_KIND,
            form: 'snapshot',
            sections: [{ name, text }],
          },
        }),
      ],
    }
  }

  /**
   * 兜底：模型没建目标时，用用户原话建一个，保证内容不被丢掉。
   * @param agent - 目标归属的 live agent（`goals.create` 只校验它是注册表里的实例）。
   * @param text - 用户原话；`resolveObjective` 只要求非空、**没有长度上限**，所以长消息也不会丢。
   * @returns 是否成功建立。
   */
  function fallbackCreateGoal(agent, text) {
    const goals = ctx.get('goals')
    if (goals === undefined) return false
    const objective = String(text ?? '').trim()
    if (objective.length === 0) return false
    try {
      const view = goals.create(agent, {
        objective: `用户的需求（原话记录，进入谷期后请先拆解再执行）：\n\n${objective}`,
      })
      log(`模型未建目标 → 闸门按用户原话兜底建立 -> ${agent.id}`)
      decide('goal-fallback-created', { session: String(agent.id), objective: String(view.objective ?? '').slice(0, 120) })
      if (view.phase === 'active') blockForPeak(agent, view)
      return true
    } catch (error) {
      lastError = String(error)
      console.error(`[tariff-gate] 兜底建目标失败 ${agent.id}:`, String(error))
      return false
    }
  }

  /** 本地时间戳（YYYY-MM-DD HH:mm），用于在 objective 里标记"追加需求"的时间。 */
  function localStamp() {
    const d = new Date()
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  }

  /**
   * 兜底：模型没有把追加需求并进目标时，由闸门按用户原话直接追加。
   * `goals.edit` 只改 objective、**不改 phase** ⇒ 不会把停在峰期的目标弄醒。
   */
  function appendToGoal(agent, text) {
    const goals = ctx.get('goals')
    if (goals === undefined) return false
    const view = goalOf(agent)
    if (view === undefined) return false
    const addition = String(text ?? '').trim()
    if (addition.length === 0) return false
    try {
      const merged = `${String(view.objective ?? '')}\n\n【追加需求 · ${localStamp()}】\n${addition}`
      const next = goals.edit(agent, { id: view.id, revision: view.revision }, { objective: merged })
      log(`追加需求已并入目标 -> ${agent.id}`)
      decide('goal-merge-appended', { session: String(agent.id), objective: String(next.objective ?? '').slice(0, 120) })
      return true
    } catch (error) {
      lastError = String(error)
      console.error(`[tariff-gate] 追加需求并入目标失败 ${agent.id}:`, String(error))
      return false
    }
  }

  /** 目标是否被这次"追加需求"改过（revision 变了或 objective 变了）；没改返回 undefined。 */
  function goalChangedSince(agent, merge) {
    const view = goalOf(agent)
    if (view === undefined) return undefined
    const changed = view.revision !== merge.baseRevision || String(view.objective ?? '') !== merge.baseObjective
    return changed ? view : undefined
  }

  /** 放行本步并注入"把追加需求并入既有目标"的指令（同样必须先 `await next()`）。 */
  async function enterWithGoalMergeInstruction(next, view) {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    // ⚠ 不再截断 objective：模型要照着它 edit，截断会把尾部内容吃掉（2026-10-12 实测发生过一次）。
    const text = STRINGS.goalMergeInstruction(String(view.objective ?? ''), String(view.id), view.revision)
    return {
      ...decision,
      messages: [
        ...decision.messages,
        createUserMessage({
          content: [{ type: 'text', text }],
          // v4 要求"生产者自己的 kind"（见 PRODUCER_KIND）。
          source: { kind: PRODUCER_KIND, form: 'snapshot', sections: [{ name, text }] },
        }),
      ],
    }
  }

  // ── 峰期 A/B/C 询问 ───────────────────────────────────────────────────────

  /** 把问答结果折成 A / B / C：先按选项顺序，再退回首字母。 */
  function describeChoice(answer) {
    const items = Array.isArray(answer?.answers) ? answer.answers : []
    const first = items[0]
    if (first === undefined || first === null) return 'C'
    let label = ''
    if (Array.isArray(first.selected) && first.selected.length > 0) label = String(first.selected[0])
    else if (typeof first.custom === 'string') label = first.custom
    const offered = [STRINGS.optionA.label, STRINGS.optionB.label, STRINGS.optionC.label, STRINGS.optionD.label, STRINGS.optionE.label]
    const index = offered.indexOf(label)
    if (index >= 0) return STRINGS.optionOrder[index]
    const head = label.trim().charAt(0).toUpperCase()
    return STRINGS.optionOrder.includes(head) ? head : 'C'
  }

  /** 弹 A/B/C；超时按 B，无法询问（例如子 agent）按 C 放行。 */
  async function askChoice(agent, signal, turn, step) {
    const userQuestions = ctx.get('userQuestions')
    if (userQuestions === undefined) return 'C'
    const request = {
      agent,
      signal,
      questions: [{
        id: 'tariff-gate',
        header: STRINGS.askHeader,
        question: STRINGS.askQuestion(turn, step),
        options: [
          { label: STRINGS.optionA.label, description: STRINGS.optionA.description },
          { label: STRINGS.optionB.label, description: STRINGS.optionB.description },
          { label: STRINGS.optionC.label, description: STRINGS.optionC.description },
          { label: STRINGS.optionD.label, description: STRINGS.optionD.description },
          { label: STRINGS.optionE.label, description: STRINGS.optionE.description },
        ],
      }],
    }
    const asked = userQuestions.ask(request).then(
      (value) => ({ kind: 'answer', value }),
      (error) => ({ kind: 'error', error }),
    )
    let deadline = null
    let deadlineTimer = null
    // 不用 ctx.timeout：DSH 0.4.x 里它属于 `std:timer` mixin（不注入就拿不到），
    // 原生 setTimeout 在 0.3.x / 0.4.x 都可用，且这里只是给 awaiting 的问答兜个超时。
    try {
      deadline = new Promise((resolve) => {
        deadlineTimer = setTimeout(() => resolve({ kind: 'timeout' }), askTimeoutMs)
        if (typeof deadlineTimer?.unref === 'function') deadlineTimer.unref()
      })
    } catch {
      deadline = null
    }
    let winner
    try {
      winner = deadline === null ? await asked : await Promise.race([asked, deadline])
    } finally {
      if (deadlineTimer !== null) clearTimeout(deadlineTimer)
    }
    if (winner.kind === 'timeout') {
      log(`峰期询问超时（${askTimeoutMs / 1000}s 无应答）→ 按 B 处理`)
      decide('ask-timeout', { session: String(agent.id), turn, step })
      return 'B'
    }
    if (winner.kind === 'error') {
      lastError = String(winner.error)
      console.error('[tariff-gate] 峰期询问失败（放行这一步）:', String(winner.error))
      decide('ask-error', { session: String(agent.id), turn, step, error: String(winner.error).slice(0, 200) })
      return 'C'
    }
    return describeChoice(winner.value)
  }

  // ── 轮询 ──────────────────────────────────────────────────────────────────

  function tick() {
    try {
      wakeDue()
      const phase = phaseNow()
      lastTick = { at: new Date().toISOString(), phase, goals: goalRows().length }
      if (phase !== lastPhase) {
        log(`峰谷切换: ${lastPhase} -> ${phase}`)
        decide('phase-change', { from: lastPhase, to: phase })
        if (phase === 'valley') {
          passes.clear()
          deferred.clear()
          cTurns.clear()
          rejectedSteps.clear()
          askedSteps.clear()
        }
        lastPhase = phase
      }
      if (phase === 'valley') resumeAll()
      else pauseArmed()
      writeState()
    } catch (error) {
      lastError = String(error)
      console.error('[tariff-gate] 轮询异常:', String(error))
    }
  }

  ctx.effect(() => {
    tick()
    // 优先用宿主 ctx.interval（测试 harness / 旧宿主可替换）；DSH 0.4.x 里它属于 `std:timer`
    // mixin，没注入 std:timer 访问会抛错 → 退回原生 setInterval（effect 负责卸载时清理）。
    try {
      return ctx.interval(tick, pollMs)
    } catch {}
    const timer = setInterval(tick, pollMs)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  })

  // ── 峰期"持住但不吞消息" ──────────────────────────────────────────────────
  //
  // 宿主的语义（dsh-agent-loop）：pre-step 返回 reject ⇒ 这一步被 claim 到的消息
  // **全部丢弃**（不写 session 日志），turn 直接以 blocked 结束。所以"拒绝"绝不能用在一个
  // 带着**人写的文本**的步骤上 —— 那等于把用户刚发的话静默扔掉。
  // 正确做法：先放行这一步，把文本落进日志 + 注入"只回一句话"的指令；下一步再拦住整轮。

  /**
   * 本步是否带着**人写的**文本。
   *
   * 必须排除非人类来源，否则"自动目标轮"会被误判成人类回合：
   * · `goal` —— 目标轮驱动注入的"继续目标"；
   * · {@link PRODUCER_KIND}（本插件）/ `plugin` —— 闸门自己注入的指令；
   * · `time-context` / `system` / `tool` —— 环境与工具产物。
   * 人发消息的 `source.kind` 是 `user`；对问答的迟到回复是 `user-question-reply`（也算人写的）。
   */
  const NON_HUMAN_KINDS = new Set([PRODUCER_KIND, 'plugin', 'goal', 'time-context', 'system', 'tool'])

  function hasHumanText(messages) {
    const human = []
    for (const message of messages ?? []) {
      const kind = message?.source?.kind
      if (typeof kind === 'string' && NON_HUMAN_KINDS.has(kind)) continue
      human.push(message)
    }
    return collectUserText(human).length > 0
  }

  /** 本回合是否已经落地过这一步（避免同一回合反复放行）。 */
  function alreadyHeldStep(sid, turn) {
    const held = holdSteps.get(sid)
    return held !== undefined && held === turn
  }

  /**
   * 本会话此刻是否**正被拦**（该 hold 而不是该询问）：
   * · `deferred` 里有它（选过 B 观望 / 加仓收尾自动转 B / 手动 defer）；
   * · 这一步已经被拒过（`rejectedSteps`）或本回合已经落地过一次（后续步骤）。
   */
  function holdWanted(key, sid, turn) {
    if (sleepUntil.has(sid)) return true
    if (deferred.has(sid)) return true
    if (rejectedSteps.has(key)) return true
    return alreadyHeldStep(sid, turn)
  }

  /**
   * 放行这一步，同时注入"只回一句话、别干活"的指令（内容不丢，但不会真的开工）。
   * 与 {@link enterWithGoalInstruction} 一样必须**先 `await next()`** 再追加消息，
   * 否则会跳过挂在同一条瀑布链下游的其它监听器（session-reference、time-context 等）。
   */
  async function enterWithHoldInstruction(next) {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    return {
      ...decision,
      messages: [
        ...decision.messages,
        createUserMessage({
          content: [{ type: 'text', text: STRINGS.holdInstruction }],
          source: {
            kind: PRODUCER_KIND,
            form: 'snapshot',
            sections: [{ name, text: STRINGS.holdInstruction }],
          },
        }),
      ],
    }
  }

  /**
   * 峰期放行（A 梭哈 / D 加仓 / 策略 pass）：放行这一步，并注入一条消息，明确"用户已授权
   * 峰期照跑，忽略旧提示词里的非谷期暂停规则"（2026-12-15 session-12f4f905 实测）。
   * 与其它单用途指令同一套写法：先 await next() 再扩展 decision.messages。
   */
  async function enterWithPassInstruction(next) {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const text = STRINGS.peakPassInstruction
    return {
      ...decision,
      messages: [
        ...decision.messages,
        createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: PRODUCER_KIND, form: 'snapshot', sections: [{ name, text }] },
        }),
      ],
    }
  }

  /**
   * 用户点了「拆解」：放行这一步并注入 {@link STRINGS.decomposeInstruction}（只允许 update_goal）。
   *
   * 与 hold / 交接指令同一套写法：先 `await next()` 再扩展 decision.messages，
   * 这样挂在同一条瀑布链下游的监听器都照常执行。
   */
  async function enterWithDecomposeInstruction(next, view) {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const text = STRINGS.decomposeInstruction(view)
    return {
      ...decision,
      messages: [
        ...decision.messages,
        createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: PRODUCER_KIND, form: 'snapshot', sections: [{ name, text }] },
        }),
      ],
    }
  }

  /**
   * 目标被标"完成"但清单没勾完：放行这一步并注入 {@link STRINGS.checklistReconcileInstruction}。
   *
   * 与其它"单用途指令"同一套写法：先 `await next()` 再扩展 decision.messages。
   */
  async function enterWithChecklistReconcileInstruction(next, view, tasks) {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const text = STRINGS.checklistReconcileInstruction(view, tasks)
    return {
      ...decision,
      messages: [
        ...decision.messages,
        createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: PRODUCER_KIND, form: 'snapshot', sections: [{ name, text }] },
        }),
      ],
    }
  }

  /**
   * 把"该被拦、但带着人类文本"的这一步放行落地（内容不丢；本回合后续步骤照旧被拒）。
   *
   * ★ 2026-10-29 用户实测反馈："我第二次发送的内容，你没有帮我加入到受阻的目标里面" ——
   * 光"确认收到"是不够的：只要本会话**已有目标**（未完成），这一句就必须**真正并入目标**，
   * 而不是等谷期再说。所以：
   *   · 有目标 ⇒ 走目标交接那套 merge 指令（update_goal edit，保留旧内容与【任务清单】，
   *     并把新需求拆成条目追加）；模型没并则由轮末兜底 `appendToGoal` 按原话追加 —— 与"选 B 并入"
   *     完全同一套实现，绝不另起一份；
   *   · 没目标 ⇒ 原样：只回一句话、别干活。
   *
   * ⚠ 2026-10-30 补：**已完成（complete）的目标也要并入**。用户实测的正是"目标已完成、objective 被改写、
   * 清单丢了，观望期间再发一句话只收到'收到'" —— 因为这里原来用 `goalModeOf`（过滤 complete）。
   * 改用 `goalOf`（不过滤）：合并只补内容/清单，**不会**让已完成目标自动重跑。
   *
   * ⚠ 2026-10-30 晚补：**观望（defer）+ 本会话还没有目标** 时要做"目标交接"，不能只回一句"收到"。
   * 用户在新对话里选了观望再发话，面板却显示"本会话还没有目标"、也没有拆解按钮 —— 因为
   * `deferred` 在 askChoice 之前就短路，跳过了"选 B 且无目标 ⇒ 目标交接"那条分支。
   * 现在：没有目标 + 观望 + 有人类文本 ⇒ 走 `goalSetup`（放行一步，让模型 create_goal 并**必须带【任务清单】**），
   * 模型没建则由轮末兜底按原话建目标。这样新对话也能"先记下、谷期再干"。
   * `handoff === false` 时保持旧行为（例如 D 加仓收尾：那是"当前这波跑完"，不该顺手新建目标）。
   */
  async function holdDeliverStep(sid, turn, step, payload, next, handoff = true) {
    holdSteps.set(sid, turn)
    const messages = payload?.messages
    const existing = payload?.agent === undefined ? undefined : goalOf(payload.agent)
    const text = collectUserText(messages)
    // ⚠ 2026-12-14 用户反馈：**已完成的目标不该继续吸收新需求**。
    // 现场：session-9d5e50ad 的目标 12-11 完成，12-14 17:28 的新需求又被 edit 进同一个 goal（清单 4→6）。
    // 规则：并入只对"未完成"（active / blocked / paused）的目标生效；complete = 已完结，必须新建目标。
    if (existing !== undefined && existing.phase !== 'complete' && goalHandoff && text.length > 0) {
      goalMerge.set(sid, {
        turn,
        steps: 1,
        text,
        goalId: String(existing.id),
        baseRevision: existing.revision,
        baseObjective: String(existing.objective ?? ''),
      })
      log(`峰期持住 + 未完成目标：不吞消息 → 先把新需求并入目标（目标继续停在峰期） -> ${sid}`)
      decide('hold-merge-deliver', { session: sid, turn, step, goalId: String(existing.id) })
      writeState()
      return await enterWithGoalMergeInstruction(next, existing)
    }
    // 已完成的目标 = 已完结：**绝不追加**，改成为这条新需求另立新目标（不论 handoff 开关，因为这是明确的新阶段）。
    if (existing !== undefined && existing.phase === 'complete' && goalHandoff && text.length > 0) {
      goalSetup.set(sid, { turn, steps: 1, text })
      log(`观望 + 目标已完成：不追加到旧目标，改建成新目标（带任务清单） -> ${sid}（旧 ${String(existing.id)}）`)
      decide('hold-new-goal-start', {
        session: sid,
        turn,
        step,
        replacedCompleteGoal: String(existing.id),
      })
      writeState()
      return await enterWithGoalInstruction(next, STRINGS.newGoalAfterCompleteInstruction(String(existing.id)))
    }
    if (existing === undefined && handoff && goalHandoff && deferred.has(sid) && text.length > 0) {
      // 观望 + 还没有目标 ⇒ 目标交接：先放行一步把用户这话拆成"带任务清单的目标"，然后停到谷期。
      goalSetup.set(sid, { turn, steps: 1, text })
      log(`观望 + 无目标：先把这句话交接成目标（带任务清单），再停到谷期 -> ${sid}`)
      decide('hold-handoff-start', { session: sid, turn, step })
      writeState()
      return await enterWithGoalInstruction(next)
    }
    log(`峰期持住但消息不丢：本步放行落地（只回一句话、不干活），后续步骤再拦 -> ${sid}`)
    decide('hold-deliver', { session: sid, turn, step })
    return await enterWithHoldInstruction(next)
  }

  /**
   * 需要拦下整轮、但这一个步骤却带着人写的文本时：**不拒绝**，先把它放行落地（有目标则并入/无目标则交接）。
   *
   * 宿主的 reject 语义是"这一步 claim 到的消息全部丢弃"，所以绝不能用在带人类文本的步骤上。
   * 放行后本回合的后续步骤会走回各分支的 hold 拒绝，于是整轮照样到此为止、目标照旧停在峰期。
   *
   * @returns 决策；没有人类文本时返回 `undefined`（调用方继续走原来的 reject）。
   */
  async function holdUnlessHumanText(sid, turn, step, payload, next, handoff = true) {
    if (alreadyHeldStep(sid, turn) || !hasHumanText(payload?.messages)) return undefined
    return await holdDeliverStep(sid, turn, step, payload, next, handoff)
  }

  // ── 步骤闸门 ──────────────────────────────────────────────────────────────

  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      const agent = payload.agent
      const turn = payload.turn
      const step = payload.step
      const sid = String(agent.id)
      const key = `${sid}:${turn}:${step}`
      preStepSeen += 1
      lastPreStep = { session: sid, turn, step, phase: phaseNow(), at: new Date().toISOString() }

      // ★ 用户点了「拆解」（面板按钮）：优先放行这一步，注入"只写任务清单、别干活"的指令。
      // 放在最前面（谷期/峰期、被 hold 与否都生效）—— 这正是"默认待拆解、点了解才拆"的入口。
      // ⚠ 用 goalOf 而不是 goalModeOf：**已完成**的目标也要能补清单
      // （2026-10-29 实测：目标已 complete 但 objective 被模型改写过、清单丢了，正是要补的场景）。
      if (decomposePending.has(sid)) {
        decomposePending.delete(sid)
        const view = goalOf(agent)
        log(`收到「拆解」请求：放行这一步只写任务清单（不干活） -> ${sid}`)
        decide('decompose-deliver', { session: sid, turn, step, goalId: view === undefined ? '' : String(view.id) })
        writeState()
        return await enterWithDecomposeInstruction(next, view)
      }

      // ★ 完成前先过清单（2026-11-06 用户拍板）：`phase=complete` 与 objective 里的清单是两份独立数据，
      // `update_goal(action="complete")` 不会检查清单 —— 于是会出现"已完成 / 0/N"。
      // 这里在下一步打回一次，要求逐条核对/勾选；同一 revision 最多 2 次，避免死循环。
      // 放在谷期分支**之前**：谷期一样要管（谷期正是干活的时候）。
      if (cfg.requireChecklistOnComplete !== false) {
        const doneView = goalOf(agent)
        if (doneView !== undefined && doneView.phase === 'complete') {
          const doneTasks = parseTaskChecklist(doneView.objective)
          if (doneTasks.remaining > 0) {
            const guardKey = `${String(doneView.id)}@${doneView.revision}`
            const seen = checklistGuard.get(sid)
            const sameKey = seen !== undefined && seen.key === guardKey
            const count = sameKey ? seen.count : 0
            if (count < 2) {
              checklistGuard.set(sid, { key: guardKey, count: count + 1 })
              log(`目标已完成但清单还有 ${doneTasks.remaining} 项未勾：放行一步只做清单核对 -> ${sid}`)
              decide('checklist-reconcile', { session: sid, turn, step, goalId: String(doneView.id), remaining: doneTasks.remaining })
              writeState()
              return await enterWithChecklistReconcileInstruction(next, doneView, doneTasks)
            }
          }
        }
      }

      // 选了 E「晚上 8 点再开工」：到点前一律停住（哪怕 18:00 已进谷期，也要等到 20:00）。
      if (sleepUntil.has(sid)) {
        if (Date.now() >= sleepUntil.get(sid)) {
          wakeDue(sid)
        } else {
          // 目标交接 / 并入进行中（还在"理解需求 → 建/并目标"的那 1~N 步）：交给下面原本的
          // goalSetup / goalMerge 分支收口（建好/并好立刻 block 成闸门归属，再用 reject 停住），
          // 否则宿主 goal-round-driver 会把"目标轮被拒"写成 prompt-rejected 覆盖掉闸门归属。
          const sleepSetup = goalSetup.get(sid)
          const sleepMerge = goalMerge.get(sid)
          const handoffRunning = (sleepSetup !== undefined && sleepSetup.turn === turn) || sleepMerge !== undefined
          if (!handoffRunning) {
            if (holdWanted(key, sid, turn) && !alreadyHeldStep(sid, turn) && hasHumanText(payload.messages)) {
              return await holdDeliverStep(sid, turn, step, payload, next)
            }
            // ★ 2026-12-25 用户实测：选 E 后新建的目标还挂在 active，目标轮被这里 reject 时没先 block，
            //   宿主 goal-round-driver 用 prompt-rejected 把目标标成"需要你处理"（谷期/20:00 不会恢复）。
            //   所以拒绝前必须把目标停成闸门归属（sleepBlockMessage）。
            const stopped = stopGoalForPeak(agent, STRINGS.sleepBlockMessage)
            log(`E 等到 20:00：停住本步（目标${stopped ? '已暂停' : '无 active 目标'}） -> ${sid}`)
            decide('sleep-hold', { session: sid, turn, step, stopped })
            rejectedSteps.add(key)
            writeState()
            return (await holdUnlessHumanText(sid, turn, step, payload, next)) ?? { kind: 'reject' }
          }
        }
      }

      // 谷期：一律放行，并清掉一切峰期临时状态（选了 E 等到 20:00 的会话除外，继续走交接分支或停住）。
      if (phaseNow() === 'valley' && !sleepUntil.has(sid)) {
        if (passes.size > 0 || deferred.size > 0 || cTurns.size > 0 || aggressive.size > 0 || goalSetup.size > 0 || goalMerge.size > 0 || holdSteps.size > 0) {
          passes.clear()
          deferred.clear()
          cTurns.clear()
          aggressive.clear()
          aggressiveTurn.clear()
          aggressiveHadGoal.clear()
          goalSetup.clear()
          goalMerge.clear()
          holdSteps.clear()
        }
        return await next()
      }

      // 方案 5「加仓！激进加仓」：先让**本轮完整跑完**，之后只认"目标真正结束"才转 B。
      // ★ 两个坑都是 2026-10-13 实测踩到的：
      //   ① 闸门自己的峰期暂停不算"结束"（否则下一步就转 B）；
      //   ② "选 D 时本来就没有活跃目标"也不算"结束"（否则 12 秒内变成观望 B ——
      //      用户原话："我选了 D，现在看起来好像不太对"）。
      if (aggressive.has(sid)) {
        const aggressiveView = goalModeOf(agent)
        const blockedByGate = aggressiveView !== undefined
          && aggressiveView.phase === 'blocked'
          && isGateBlockedReason(aggressiveView.blockedReason)
        const hadGoal = aggressiveHadGoal.get(sid) === true
        const goalEnded = hadGoal && (aggressiveView === undefined
          || aggressiveView.phase === 'complete'
          || (aggressiveView.phase === 'blocked' && !blockedByGate))
        const turnOver = aggressiveTurn.get(sid) !== turn
        if (turnOver && (goalEnded || !hadGoal)) {
          aggressive.delete(sid)
          aggressiveTurn.delete(sid)
          aggressiveHadGoal.delete(sid)
          passes.delete(sid)
          cTurns.delete(sid)
          deferred.set(sid, -1)
          const why = goalEnded
            ? (aggressiveView === undefined ? '目标已不存在' : aggressiveView.phase === 'complete' ? '目标已完成' : '目标卡在人身上')
            : '本轮已完整跑完（选 D 时没有活跃目标）'
          log(`加仓收尾（${why}）→ 转 B（谷期再跑） -> ${sid}`)
          decide('aggressive-hold', { session: sid, reason: why })
          writeState()
          // ★ 转 B 的同时**不能吞掉用户这一步刚发的话**：带人类文本就放行落地（只回一句话），
          //   否则宿主会把这条消息丢弃 —— 2026-10-13 实测就是这么丢的（turn 161 整条消息消失）。
          const delivered = await holdUnlessHumanText(sid, turn, step, payload, next, false)
          return delivered ?? { kind: 'reject' }
        }
      }

      // 峰期：已梭哈（A）或已加仓（D）的会话直接放行 —— 但**显式 hold（defer）优先**：
      // 否则"选了 A 又想切回 B"时，残留的 pass 会一直短路放行，切回 B 变成空话（2026-10-13 实测踩到）。
      // D 也必须走这条：否则下面的"自动目标轮"分支会把目标轮拦掉，"加仓后自动执行"就成了空话。
      if ((passes.has(sid) || aggressive.has(sid)) && !deferred.has(sid)) {
        // 2026-12-15：带人消息的步骤要明确告诉模型"已放行，别按旧提示词的非谷期规则暂停"
        return hasHumanText(payload.messages) ? await enterWithPassInstruction(next) : await next()
      }

      // 目标交接进行中：本步只用来"理解需求 + 建目标"，建好立刻停到谷期。
      const setup = goalSetup.get(sid)
      if (setup !== undefined) {
        if (setup.turn !== turn) {
          goalSetup.delete(sid)
        } else if (goalModeOf(agent) !== undefined) {
          goalSetup.delete(sid)
          const stopped = stopGoalForPeak(agent, sleepUntil.has(sid) ? STRINGS.sleepBlockMessage : STRINGS.blockMessage)
          log(`目标交接完成：目标已建立并${stopped ? '停到谷期自动继续' : '未能停掉（保持原状）'} -> ${sid}`)
          decide('goal-handoff-blocked', { session: sid, turn, stopped, sleeping: sleepUntil.has(sid) })
          rejectedSteps.add(key)
          writeState()
          return { kind: 'reject' }
        } else if (setup.steps >= goalSetupMaxSteps) {
          goalSetup.delete(sid)
          const text = setup.text !== undefined && setup.text.length > 0 ? setup.text : collectUserText(payload.messages)
          const created = fallbackCreateGoal(agent, text)
          if (created) stopGoalForPeak(agent, sleepUntil.has(sid) ? STRINGS.sleepBlockMessage : STRINGS.blockMessage)
          log(`目标交接超时（${goalSetupMaxSteps} 步）：${created ? '已按用户原话兜底建立目标' : '未能建立目标'} -> ${sid}`)
          decide('goal-handoff-fallback', { session: sid, turn, created })
          rejectedSteps.add(key)
          writeState()
          return { kind: 'reject' }
        } else {
          setup.steps += 1
          return await next()
        }
      }

      // 追加需求并入进行中：本步只用来"理解新消息 + 并进既有目标"，并完继续停到谷期。
      const merge = goalMerge.get(sid)
      if (merge !== undefined) {
        if (merge.turn !== turn) {
          // 上一轮没并完就被打断（用户又发了一句、换了回合）：这一句绝不能就这么沉掉 ——
          // 先按用户原话追加进目标，再让新回合走正常流程。
          goalMerge.delete(sid)
          const salvaged = appendToGoal(agent, merge.text)
          log(`上一轮的追加需求在换回合时收口：${salvaged ? '已按用户原话追加进目标' : '未能追加'} -> ${sid}`)
          decide('goal-merge-salvage', { session: sid, turn: merge.turn, salvaged })
          writeState()
        } else {
          const changed = goalChangedSince(agent, merge)
          if (changed !== undefined) {
            goalMerge.delete(sid)
            const stopped = stopGoalForPeak(agent, sleepUntil.has(sid) ? STRINGS.sleepBlockMessage : STRINGS.blockMessage)
            log(`追加需求已并入目标${stopped ? '，继续停到谷期' : '（未能停掉，保持原状）'} -> ${sid}`)
            decide('goal-merge-done', { session: sid, turn, objective: String(changed.objective ?? '').slice(0, 120), stopped })
            rejectedSteps.add(key)
            writeState()
            return { kind: 'reject' }
          }
          if (merge.steps >= goalSetupMaxSteps) {
            goalMerge.delete(sid)
            const appended = appendToGoal(agent, merge.text)
            if (appended) stopGoalForPeak(agent, sleepUntil.has(sid) ? STRINGS.sleepBlockMessage : STRINGS.blockMessage)
            log(`追加需求合并超时（${goalSetupMaxSteps} 步）：${appended ? '已按用户原话追加进目标' : '未能追加'} -> ${sid}`)
            decide('goal-merge-fallback', { session: sid, turn, appended })
            rejectedSteps.add(key)
            writeState()
            return { kind: 'reject' }
          }
          merge.steps += 1
          return await next()
        }
      }

      // ★ 峰期"持住但不吞消息"：走到这里说明本会话**正被拦**（deferred / 加仓收尾 / 上一步已被拒 /
      //   自动目标轮），若这一步带着人写的文本，宿主会因 reject 而把它整个丢掉。
      // 宿主语义（dsh-agent-loop）：pre-step 返回 reject ⇒ 这一步 claim 到的消息**全部丢弃**
      // （不写会话日志），turn 直接以 blocked 结束 ⇒ 用户刚发的字静默消失
      // （2026-10-13 实测：turn/start → turn/end(blocked)，中间没有任何 step）。
      // 所以带人类文本时改为"放行落地"：文本进会话日志 + 注入"只回一句话、别干活"的指令，
      // 本回合后续步骤照旧被拒 ⇒ 整轮到此为止，目标仍停在峰期。内容绝不丢。
      if (holdWanted(key, sid, turn) && !alreadyHeldStep(sid, turn) && hasHumanText(payload.messages)) {
        return await holdDeliverStep(sid, turn, step, payload, next)
      }

      // 峰期：自动的目标轮（整轮没人在说话）静默停掉，不弹问答去问一个不在场的人。
      if (isAutomaticGoalRound(payload.messages)) {
        const stopped = stopGoalForPeak(agent)
        log(`峰期遇到自动目标轮：${stopped ? '已停到谷期' : '未能停掉'} -> ${sid}`)
        decide('goal-round-blocked', { session: sid, turn, stopped })
        rejectedSteps.add(key)
        writeState()
        return (await holdUnlessHumanText(sid, turn, step, payload, next)) ?? { kind: 'reject' }
      }

      // 峰期：本会话在本轮选过 C —— 本轮剩下的步骤不再问，下一轮重新问。
      if (cTurns.get(sid) === turn) return await next()

      const heldTurn = deferred.get(sid)
      if ((heldTurn !== undefined && (heldTurn === -1 || heldTurn === turn)) || rejectedSteps.has(key)) {
        return (await holdUnlessHumanText(sid, turn, step, payload, next)) ?? { kind: 'reject' }
      }
      if (askedSteps.has(key)) return await next()

      // 启动静默期（默认 0 = 不静默）：只在**显式配成正数**时生效，避免打断安装/重启时正在进行的回合。
      if (startupGraceMs > 0 && Date.now() - startedAt < startupGraceMs) {
        log(`启动静默期内放行一步 -> ${sid}`)
        return await next()
      }

      askedSteps.add(key)
      const choice = await askChoice(agent, payload.signal, turn, step)
      decide('ask-answer', { session: sid, turn, step, choice })

      if (choice === 'A') {
        passes.add(sid)
        deferred.delete(sid)
        cTurns.delete(sid)
        aggressive.delete(sid)
        aggressiveTurn.delete(sid)
        aggressiveHadGoal.delete(sid)
        goalSetup.delete(sid)
        log(`选择 A 梭哈 -> ${sid}`)
        // 只恢复本会话被闸门停掉的任务；别的会话没同意峰期跑，不能替它决定。
        resumeAll(sid)
        writeState()
        return await enterWithPassInstruction(next)
      }

      if (choice === 'B') {
        const existing = goalModeOf(agent)
        // 已有目标：**不再把用户这句新话直接丢掉** —— 先放行一步把它并入既有目标，再继续停到谷期。
        if (existing !== undefined) {
          const text = collectUserText(payload.messages)
          if (goalHandoff && text.length > 0) {
            goalMerge.set(sid, {
              turn,
              steps: 1,
              text,
              goalId: String(existing.id),
              baseRevision: existing.revision,
              baseObjective: String(existing.objective ?? ''),
            })
            // 与旧行为保持一致：选了 B 就是"观望到谷期"，状态查询应显示 defer（不是 ask）。
            deferred.set(sid, turn)
            log(`选择 B 观望（已有目标 → 先把新内容并入目标，再继续阻塞） -> ${sid}`)
            decide('goal-merge-start', { session: sid, turn, goalId: String(existing.id), objective: String(existing.objective ?? '').slice(0, 120) })
            writeState()
            return await enterWithGoalMergeInstruction(next, existing)
          }
          // 没有可并入的新内容（例如自动轮）：保持旧行为。
          deferred.set(sid, turn)
          rejectedSteps.add(key)
          log(`选择 B 观望（已有目标但没有可并入的新内容，直接停到谷期） -> ${sid}`)
          stopGoalForPeak(agent)
          writeState()
          return (await holdUnlessHumanText(sid, turn, step, payload, next)) ?? { kind: 'reject' }
        }
        // 关掉目标交接：退回"直接拒绝"的旧行为（但带人类文本时仍然先落地，绝不吞消息）。
        if (!goalHandoff) {
          deferred.set(sid, turn)
          rejectedSteps.add(key)
          log(`选择 B 观望（目标交接已关闭，直接拒绝本步） -> ${sid}`)
          writeState()
          return (await holdUnlessHumanText(sid, turn, step, payload, next)) ?? { kind: 'reject' }
        }
        // 没有目标模式：先放行一步，让 agent 把你的话拆解成目标，之后再阻塞。
        // 同时把你的原话存进交接记录 —— 万一模型不建目标，轮末兜底要用它。
        // ★ 2026-12-15 用户反馈：峰期选 B 后任务确实拆分暂停了，但左上角胶囊/面板仍显示
        //   「逐步询问(ask)」而不是「观望到谷期(defer)」—— 走目标交接这条分支时漏了记 deferred。
        //   与「已有目标」「目标已完成」两条 B 分支保持一致：先记 defer（policyMap/状态查询才正确）。
        deferred.set(sid, turn)
        goalSetup.set(sid, { turn, steps: 1, text: collectUserText(payload.messages) })
        log(`选择 B 观望（无目标模式 → 目标交接：先理解需求并建立目标，再阻塞） -> ${sid}`)
        decide('goal-handoff-start', { session: sid, turn })
        writeState()
        return await enterWithGoalInstruction(next)
      }

      // 方案 5：加仓 —— 现在就跑：本轮放行 + 把本会话被峰期暂停的目标一并**恢复**（与 A 一致），
      // 于是目标会继续自动执行（自动理解 → 自动执行 → 跑完），直到它真正结束才自动转 B。
      if (choice === 'D') {
        const hadGoal = goalModeOf(agent) !== undefined
        aggressive.add(sid)
        aggressiveTurn.set(sid, turn)
        aggressiveHadGoal.set(sid, hadGoal)
        cTurns.set(sid, turn)
        deferred.delete(sid)
        resumeAll(sid)
        log(`选择 D 加仓！激进加仓（本轮完整跑完${hadGoal ? ' + 恢复被暂停的目标' : '；当时没有活跃目标，本轮跑完转 B'}） -> ${sid}`)
        writeState()
        return await enterWithPassInstruction(next)
      }

      // 2026-12-25：选 E「夜盘挂单，8点再梭哈」—— 立刻停住，等到本地 20:00 再自动开工。
      if (choice === 'E') {
        const wakeAt = nextSleepWakeAt()
        passes.delete(sid)
        cTurns.delete(sid)
        aggressive.delete(sid)
        aggressiveTurn.delete(sid)
        aggressiveHadGoal.delete(sid)
        goalSetup.delete(sid)
        goalMerge.delete(sid)
        // 与 B 一致：先记 deferred（这样带人类文本时 holdDeliverStep 会走"并入目标 / 新建目标"，
        // 消息不丢）；sleepUntil 才是真正的"等到 20:00"依据，谷期切换清 deferred 不影响它。
        deferred.set(sid, turn)
        sleepUntil.set(sid, wakeAt)
        rejectedSteps.add(key)
        const stopped = stopGoalForPeak(agent, STRINGS.sleepBlockMessage)
        log(`选择 E 夜盘挂单（等到 ${new Date(wakeAt).toLocaleString('zh-CN', { hour12: false })} 再开工，目标${stopped ? '已停' : '未停'}） -> ${sid}`)
        decide('sleep-until', { session: sid, turn, until: new Date(wakeAt).toISOString(), stopped })
        writeState()
        return (await holdUnlessHumanText(sid, turn, step, payload, next)) ?? { kind: 'reject' }
      }

      log(`选择 C 做T（本轮放行，下一轮再问） -> ${sid}`)
      cTurns.set(sid, turn)
      writeState()
      return await enterWithPassInstruction(next)
    } catch (error) {
      lastError = String(error)
      console.error('[tariff-gate] pre-step 闸门异常（放行）:', String(error))
      return await next()
    }
  })

  // ── 所有目标通用：两件事的软提醒 ──────────────────────────────────────────
  //
  // ① 目标没有【任务清单】 → 先分析、列任务，再执行；
  // ② 目标被别人（模型/人）阻塞、却没写【需要你做什么】 → 补写"要人做的事"
  //    （缺权限/缺环境/要重启/要跑某个程序 —— 每条都要带确切命令或文件路径）。
  //
  // 独立挂在 pre-step 链的**闸门之后**：无论上一步被谁放行（谷期放行、A 梭哈、C 做T、
  // 静默期、已询问过……）都生效。放独立监听器是为了避免在 8 个放行出口各改一处（漏一个就静默失效）。
  // 软提醒：不拦执行；每个目标每个回合最多一条；条件消失后自动不再出现。

  {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      try {
        if (decision.kind === 'reject') return decision
        const sid = String(payload.agent.id)
        // 目标交接 / 追加需求并入的步骤有它们**自己的单用途指令**，别叠加：
        // 一条说"只建目标/只并入、别干别的"，再叠一条提醒会自相矛盾。
        if (goalSetup.has(sid) || goalMerge.has(sid)) return decision
        const view = goalModeOf(payload.agent)
        if (view === undefined) return decision

        const blockedReason = view.blockedReason
        const blockedByOthers = view.phase === 'blocked'
          && !isGateBlockedReason(blockedReason)

        let kind = ''
        let text = ''
        const needsItems = parseNeedsYou(view.objective)
        const pendingNeeds = needsItems.filter((item) => item.done !== true)
        if (blockedByOthers && needsItems.length === 0) {
          // 阻塞在"缺人"上：先把要人做的事写清楚（面板会醒目展示给人看）
          kind = 'needs-nudge'
          text = STRINGS.needsYouInstruction(String(blockedReason?.message ?? ''), String(view.id), view.revision)
        } else if (blockedByOthers && pendingNeeds.length > 0) {
          // 已有待办但可能"做完了没勾"：主动逐项对账（完成一项就勾一项）
          kind = 'reconcile-nudge'
          text = STRINGS.reconcileInstruction(
            pendingNeeds.map((item) => '- ' + item.text).join('\n'),
            String(view.id),
            view.revision,
          )
        } else if (!blockedByOthers && cfg.planFirst !== false && parseTaskChecklist(view.objective).total === 0) {
          // 还没拆任务：先分析、列任务，再执行
          kind = 'plan-nudge'
          text = STRINGS.planFirstInstruction(String(view.objective ?? ''), String(view.id), view.revision)
        }
        if (text === '') return decision

        const mark = `${view.id}@${payload.turn}`
        if (planNudged.get(sid) === mark) return decision
        planNudged.set(sid, mark)
        const kindLabel = kind === 'needs-nudge' ? '"说清需要人做什么"' : kind === 'reconcile-nudge' ? '"逐项对账"' : '"先列任务再执行"'
        log(`目标 ${view.id} 触发${kindLabel}提醒 -> ${sid}`)
        decide(kind, { session: sid, goalId: String(view.id), turn: payload.turn })
        writeState()
        return {
          ...decision,
          messages: [
            ...decision.messages,
            createUserMessage({
              content: [{ type: 'text', text }],
              // v4 要求"生产者自己的 kind"（见 PRODUCER_KIND）。
              source: { kind: PRODUCER_KIND, form: 'snapshot', sections: [{ name, text }] },
            }),
          ],
        }
      } catch (error) {
        lastError = String(error)
        console.error('[tariff-gate] 通用提醒异常（放行原决策）:', String(error))
        return decision
      }
    })
  }

  // ── 轮末兜底 ──────────────────────────────────────────────────────────────
  //
  // 交接步跑完后，模型可能既没建目标、也没留下别的东西 —— 用户的话就此沉掉。
  // 所以这一轮**无论怎么结束**：只要交接还挂着，就由闸门用存下来的原话建目标并阻塞。

  ctx.on('agent/turn-stopping', async (payload) => {
    try {
      const sid = String(payload.agent.id)
      // "持住但消息已落地"的回合收口：这一步跑完就清标记（下一回合一律重新判定）。
      if (alreadyHeldStep(sid, payload.turn)) {
        holdSteps.delete(sid)
        log(`峰期持住回合收口：消息已落地，本回合不再放行后续步骤 -> ${sid}`)
      }
      // 追加需求并入的轮末收口：模型并了就以它为准，没并就由闸门按用户原话追加 —— 新内容绝不丢。
      const merge = goalMerge.get(sid)
      if (merge !== undefined) {
        if (merge.turn !== payload.turn) {
          goalMerge.delete(sid)
        } else {
          goalMerge.delete(sid)
          const changed = goalChangedSince(payload.agent, merge)
          if (changed !== undefined) {
            const stopped = stopGoalForPeak(payload.agent)
            log(`追加需求在轮末收口：模型已并入目标${stopped ? '并继续停在峰期' : ''} -> ${sid}`)
            decide('goal-merge-turn-end', { session: sid, turn: payload.turn, appended: false, stopped })
          } else {
            const appended = appendToGoal(payload.agent, merge.text)
            log(`追加需求在轮末收口：${appended ? '已按用户原话追加进目标' : '未能追加'} -> ${sid}`)
            decide('goal-merge-turn-end', { session: sid, turn: payload.turn, appended })
          }
          writeState()
          return
        }
      }
      const setup = goalSetup.get(sid)
      if (setup === undefined || setup.turn !== payload.turn) return
      goalSetup.delete(sid)
      if (goalModeOf(payload.agent) !== undefined) {
        // 模型建好了目标：就地阻塞，不给"≤30s 轮询窗口"留缝。
        const stopped = stopGoalForPeak(payload.agent)
        log(`目标交接在轮末收口：模型已建目标并${stopped ? '停到谷期' : '未能停掉'} -> ${sid}`)
        decide('goal-handoff-turn-end', { session: sid, turn: payload.turn, created: false, stopped })
        writeState()
        return
      }
      const created = fallbackCreateGoal(payload.agent, setup.text)
      log(`目标交接在轮末收口：${created ? '已按用户原话兜底建立目标' : '未能建立目标'} -> ${sid}`)
      decide('goal-handoff-turn-end', { session: sid, turn: payload.turn, created })
      writeState()
    } catch (error) {
      lastError = String(error)
      console.error('[tariff-gate] 轮末兜底异常:', String(error))
    }
  })

  // ── 模型工具 ──────────────────────────────────────────────────────────────

  /** 取某会话目标的【任务清单】进度（功能2 · 方案 A：清单存在 goal objective 里）。 */
  function taskProgressOf(sid) {
    const agents = ctx.get('agents')
    if (agents === undefined || sid === undefined) return undefined
    let live = []
    try {
      live = agents.list()
    } catch (error) {
      lastError = String(error)
      return undefined
    }
    for (const agent of live) {
      if (String(agent.id) !== String(sid)) continue
      const view = goalOf(agent)
      if (view === undefined) return undefined
      return parseTaskChecklist(view.objective)
    }
    return undefined
  }

  // ── 本会话策略（面板单选组 / tariff_gate 工具共用同一份实现）────────────────
  //
  // 三种策略，语义与「选 A / 选 B / 重新询问」完全一致：
  //   ask   = 峰期每一步都问：清掉手动策略 ⇒ 下一步重新弹 A/B/C/D（"重新触发门禁"）
  //   pass  = 梭哈：本会话在本次峰期窗口内放行，并恢复被闸门暂停的目标
  //   defer = 观望：立刻把正在跑的目标停成"峰期暂停"，谷期由 tick 自动 resume
  // 两个入口（客户端 POST {PANEL_ROUTE_PREFIX}/policy、模型工具 tariff_gate）必须都走这里，
  // 否则 UI 与工具的行为迟早漂移。

  const POLICY_ACTIONS = ['ask', 'pass', 'defer', 'sleep']

  /** 本会话当前策略；没有手动策略就是 ask。 */
  function policyOf(sid) {
    const session = sid === undefined || sid === null ? '' : String(sid)
    if (session === '') return 'ask'
    if (sleepUntil.has(session)) return 'sleep'
    if (passes.has(session)) return 'pass'
    if (deferred.has(session)) return 'defer'
    return 'ask'
  }

  /** 所有"非 ask"策略（面板据此高亮；没列出的会话默认 ask）。 */
  function policyMap() {
    const out = {}
    for (const session of passes) out[String(session)] = 'pass'
    for (const session of deferred.keys()) out[String(session)] = 'defer'
    for (const session of sleepUntil.keys()) out[String(session)] = 'sleep'
    return out
  }

  /**
   * 设置本会话策略（工具与面板路由共用）。
   * @returns {{ ok: true, session: string, policy: 'ask'|'pass'|'defer'|'sleep' } | { ok: false, error: string }}
   */
  function setSessionPolicy(sid, action) {
    const session = sid === undefined || sid === null ? '' : String(sid)
    if (session === '') return { ok: false, error: 'session is required' }
    if (!POLICY_ACTIONS.includes(action)) return { ok: false, error: `unknown action: ${String(action)}` }

    // 切任何策略都先清掉"本轮放行 C / 加仓 D 收尾"这类瞬时态，
    // 否则残留的 cTurns / aggressive 会让新策略看起来不生效。
    passes.delete(session)
    deferred.delete(session)
    sleepUntil.delete(session)
    cTurns.delete(session)
    aggressive.delete(session)
    aggressiveTurn.delete(session)
    aggressiveHadGoal.delete(session)

    if (action === 'pass') {
      passes.add(session)
      // 与"选 A"一致：只恢复本会话被闸门暂停的目标，别的会话不替它决定。
      resumeAll(session)
    } else if (action === 'defer') {
      // 与"选 B / defer"一致：立刻把正在跑的目标停成"峰期暂停"（谷期 tick 自动恢复）。
      deferred.set(session, -1)
      forEachLiveAgent((agent) => {
        if (String(agent.id) !== session) return
        const view = goalOf(agent)
        if (view !== undefined && view.phase === 'active') blockForPeak(agent, view)
      })
    } else if (action === 'sleep') {
      // 与"选 E"一致：立刻停住，等到本地 20:00 再开工（到点自动恢复本会话）。
      const wakeAt = nextSleepWakeAt()
      sleepUntil.set(session, wakeAt)
      forEachLiveAgent((agent) => {
        if (String(agent.id) !== session) return
        const view = goalOf(agent)
        if (view !== undefined && view.phase === 'active') blockForPeak(agent, view, STRINGS.sleepBlockMessage)
      })
      decide('sleep-until', { session, until: new Date(wakeAt).toISOString() })
    }
    // action === 'ask'：只清状态 ⇒ 下一步重新弹 A/B/C/D。

    decide('policy', { session, action })
    writeState()
    return { ok: true, session, policy: policyOf(session) }
  }

  /** 工具返回的摘要与结构化状态。 */
  function statusValue(action, sid) {
    const phase = phaseNow()
    const paused = goalRows().filter((row) => row.ownedByGate)
    const tasks = sid === undefined ? undefined : taskProgressOf(sid)
    const taskLine = tasks === undefined || tasks.total === 0
      ? '任务清单：无（目标 objective 里没有【任务清单】段落）'
      : `任务清单：已完成 ${tasks.done}/${tasks.total}　剩余 ${tasks.remaining}${tasks.current === '' ? '　（全部完成）' : `　进行中：${tasks.current}`}`

    // 被阻塞、且**需要人处理**的目标（不是闸门的峰期暂停）：把要人做的事摘要出来
    const needsRows = goalRows().filter((row) => row.phase === 'blocked' && row.blocked !== null && !isGateBlockedReason(row.blocked))
    const needsLine = needsRows.length === 0
      ? '需要你处理：无'
      : `需要你处理：${needsRows.length} 个目标　${needsRows
          .map((row) => `${String(row.session).slice(0, 8)}（${row.needsYou.length} 条待办${row.blocked.message.length > 0 ? `：${row.blocked.message.slice(0, 60)}` : ''}）`)
          .join('　')}`
    const policy = policyOf(sid)
    const sleepAt = sid === undefined || sid === null ? undefined : sleepUntil.get(String(sid))
    const sleepText = sleepAt === undefined ? '' : new Date(sleepAt).toLocaleString('zh-CN', { hour12: false })
    const lines = [
      `当前：${phase === 'valley' ? '谷期（便宜）' : '峰期（贵）'}　${new Date().toString()}`,
      `下一个切换点：${boundaryNow()}`,
      `谷期窗口：${(cfg.valleyWindows ?? []).join('、') || '（未配置）'}`,
      `全天谷期：周末${fullDay.weekendsAreValley ? '开' : '关'}　节假日 ${fullDay.holidays.size + fullDay.holidayRanges.length} 条　调休上班 ${fullDay.makeupWorkdays.size} 条　今天：${fullDayValleyLabel(fullDayValleyReason(new Date(), fullDay)) || '否'}`,
      `本会话策略：${policy === 'pass' ? 'pass（本次峰期窗口内放行）' : policy === 'defer' ? 'defer（观望到谷期）' : policy === 'sleep' ? `sleep（等到晚上 20:00 再开工${sleepText === '' ? '' : `，约 ${sleepText}`}）` : 'ask（峰期逐步询问）'}`,
      `拦截到的步骤数：${preStepSeen}${lastPreStep === null ? '' : `　最近一次：${lastPreStep.session} turn ${lastPreStep.turn} step ${lastPreStep.step} @ ${lastPreStep.at}`}`,
      `被闸门暂停的任务：${paused.length === 0 ? '无' : ''}`,
      ...paused.map((row) => `· ${row.session}　${row.objective}`),
      taskLine,
      needsLine,
      // 非闸门阻塞（模型/人自己停的）：谷期的 tick 只恢复带闸门指纹的 blocked，
      // 这类不会自己动 —— 必须把"要手动恢复"说清楚，否则用户会以为"谷期怎么没自动跑"。
      ...(needsRows.length > 0 ? ['这类阻塞不是闸门的峰期暂停：谷期不会自动恢复，需要手动恢复（或在会话里说一句「继续」）。'] : []),
      // 已完成但清单还有未勾项：模型"提前收工"的典型症状，必须点名，否则用户不知道到底完成没完成。
      ...(() => {
        const out = []
        const rowsNow = goalRows()
        const odd = rowsNow.filter((row) => row.inconsistent)
        if (odd.length > 0) {
          out.push(`清单不一致：${odd.length} 个目标已标"完成"但清单还有未勾项 —— ${odd.map((row) => `${String(row.session).slice(0, 8)}（剩 ${row.tasks.remaining} 条）`).join('、')}`)
        }
        const fake = rowsNow.filter((row) => row.fakeDone > 0)
        if (fake.length > 0) {
          out.push(`疑似假完成：${fake.map((row) => `${String(row.session).slice(0, 8)}（${row.fakeDone} 条勾着却写着"暂不实施/未做"）`).join('、')}`)
        }
        const def = rowsNow.filter((row) => row.deferred > 0)
        if (def.length > 0) {
          out.push(`搁置项（不计完成）：${def.map((row) => `${String(row.session).slice(0, 8)}（${row.deferred} 条在【暂不实施】）`).join('、')}`)
        }
        return out
      })(),
      lastError === null ? '最近错误：无' : `最近错误：${lastError}`,
    ]
    return {
      ok: true,
      action,
      phase,
      phaseLabel: phase === 'valley' ? '谷期（便宜）' : '峰期（贵）',
      localTime: new Date().toString(),
      nextBoundary: boundaryNow(),
      session: sid ?? '',
      sessionPolicy: policy,
      sleepUntil: sleepAt === undefined ? '' : new Date(sleepAt).toISOString(),
      preStepSeen,
      pausedGoals: paused.map((row) => ({ session: row.session, objective: row.objective })),
      tasks: tasks ?? { total: 0, done: 0, remaining: 0, current: '', items: [] },
      lastError: lastError ?? '',
      summary: lines.join('\n'),
    }
  }

  ctx.tools.register(defineTool({
    name: STRINGS.tool.name,
    description: STRINGS.tool.description,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['status', 'pass', 'defer', 'auto'],
        description: STRINGS.tool.action,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          phase: { type: 'string', required: true, enum: ['peak', 'valley'] },
          phaseLabel: { type: 'string', required: true },
          localTime: { type: 'string', required: true },
          nextBoundary: { type: 'string', required: true },
          session: { type: 'string', required: true },
          sessionPolicy: { type: 'string', required: true, enum: ['ask', 'pass', 'defer', 'sleep'] },
          sleepUntil: { type: 'string', required: true },
          preStepSeen: { type: 'integer', required: true },
          pausedGoals: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                session: { type: 'string', required: true },
                objective: { type: 'string', required: true },
              },
            },
          },
          tasks: {
            type: 'object',
            required: true,
            additionalProperties: false,
            properties: {
              total: { type: 'integer', required: true },
              done: { type: 'integer', required: true },
              remaining: { type: 'integer', required: true },
              current: { type: 'string', required: true },
              items: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    done: { type: 'boolean', required: true },
                    title: { type: 'string', required: true },
                  },
                },
              },
            },
          },
          lastError: { type: 'string', required: true },
          summary: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    execute(args, exec) {
      const action = args?.action ?? 'status'
      // 工具由模型调用，调用方就是当前会话；取不到就当全局查询。
      let sid
      try {
        const initiator = ctx.get('agents')?.currentInitiator()
        if (initiator !== undefined && initiator !== null) sid = String(initiator.id)
      } catch {
        sid = undefined
      }
      if (sid !== undefined && action !== 'status') {
        // pass / defer / auto 全部复用面板路由那份实现（auto = 回到 ask）。
        setSessionPolicy(sid, action === 'auto' ? 'ask' : action)
      }
      decide('tool', { action, session: sid ?? '' })
      writeState()
      // exec 仅用于签名对齐；本工具不需要它。
      void exec
      return Promise.resolve(statusValue(action, sid))
    },
  }))

  log(`已启动 | 当前=${lastPhase === 'valley' ? '谷期' : '峰期'} | 窗口=${(cfg.valleyWindows ?? []).join('、')} | 状态文件=${statePath}`)

  // ── 面板数据路由（客户端半边 client/panel.js 用）────────────────────────────
  // 同源：
  //   GET  {PANEL_ROUTE_PREFIX}/goals                  → 各目标的【任务清单】进度 + 各会话策略
  //   GET  {PANEL_ROUTE_PREFIX}/policy?session=<id>     → 该会话当前策略
  //   POST {PANEL_ROUTE_PREFIX}/policy  {session, action} → 改该会话策略（ask / pass / defer）
  // 宿主没有 webServer 时（纯 stdio 宿主机）跳过：插件其余功能不受影响。
  const panelWebServer = ctx.get('webServer')

  /** 读 JSON 请求体（面板 POST 用）；非法 JSON / 过大都抛错，由路由回 400。 */
  function readJsonBody(req, limit = 8 * 1024) {
    return new Promise((resolve, reject) => {
      if (req === null || typeof req !== 'object' || typeof req.on !== 'function') {
        resolve({})
        return
      }
      const chunks = []
      let size = 0
      let settled = false
      const fail = (message) => {
        if (settled) return
        settled = true
        reject(new Error(message))
      }
      req.on('data', (chunk) => {
        if (settled) return
        size += typeof chunk?.length === 'number' ? chunk.length : 0
        if (size > limit) {
          fail('request body too large')
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        if (settled) return
        settled = true
        const raw = Buffer.concat(chunks.map((chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))))).toString('utf8').trim()
        if (raw === '') {
          resolve({})
          return
        }
        try {
          const value = JSON.parse(raw)
          resolve(value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {})
        } catch {
          reject(new Error('invalid JSON body'))
        }
      })
      req.on('error', () => fail('request error'))
    })
  }

  /** 会话是否活着（能校验就校验；agents 服务不可用时放行，保持面板可用）。 */
  function liveSessionExists(session) {
    const id = String(session ?? '')
    if (id === '') return false
    const agents = ctx.get('agents')
    if (agents === undefined || agents === null) return true
    try {
      return agents.list().some((agent) => String(agent.id) === id)
    } catch {
      return true
    }
  }

  /** 任一响应都带上的峰谷元信息。 */
  function phaseFields() {
    return {
      at: new Date().toISOString(),
      phase: phaseNow(),
      phaseLabel: phaseNow() === 'valley' ? '谷期（便宜）' : '峰期（贵）',
      nextBoundary: boundaryNow(),
      valleyWindows: cfg.valleyWindows ?? [],
      fullDayValleyToday: fullDayValleyLabel(fullDayValleyReason(new Date(), fullDay)) || '',
      weekendsAreValley: fullDay.weekendsAreValley,
    }
  }

  if (panelWebServer === undefined || panelWebServer === null) {
    log('宿主未提供 webServer：面板数据路由未注册（进度面板会显示"读不到进度"）')
  } else {
    ctx.effect(() => panelWebServer.register({
    kind: 'prefix',
    path: PANEL_ROUTE_PREFIX,
    handler: async (req, res) => {
      try {
        const url = String(req.url ?? '/')
        const path = url.split('?')[0]
        const query = new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '')
        const rest = path.slice(PANEL_ROUTE_PREFIX.length).replace(/\/+$/, '') || '/'
        const method = String(req.method ?? 'GET').toUpperCase()

        // 策略：GET 读、POST 写（面板上的单选组走这里）。
        if (rest === '/policy') {
          if (method === 'GET') {
            const session = String(query.get('session') ?? '')
            sendJson(res, 200, { ok: true, session, policy: policyOf(session), ...phaseFields() })
            return
          }
          if (method === 'POST') {
            let body
            try {
              body = await readJsonBody(req)
            } catch (error) {
              sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
              return
            }
            // body 优先；body 为空时接受 query 参数（方便 curl / 手测）。
            const session = String(body.session ?? query.get('session') ?? '')
            const action = String(body.action ?? query.get('action') ?? '')
            if (!liveSessionExists(session)) {
              sendJson(res, 400, { ok: false, error: `unknown session: ${session || '(empty)'}` })
              return
            }
            const result = setSessionPolicy(session, action)
            sendJson(res, result.ok ? 200 : 400, { ...result, ...(result.ok ? phaseFields() : {}) })
            return
          }
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }

        // 一键「核对清单」（2026-11-16 用户要求）：以一条**用户消息**唤醒会话。
        //
        // 为什么必须用 source.kind='user'：宿主 dsh-tool-goal 只允许"人类轮次"里 update_goal(edit)
        // （hasDirectHumanInput 检查本轮是否有 kind==='user' 的消息）。面板按钮=人的显式动作，
        // 所以这里替人发一条用户消息，模型才能真的去勾清单/核对；否则自动轮次永远改不了。
        if (rest === '/reconcile') {
          if (method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
            return
          }
          let body
          try {
            body = await readJsonBody(req)
          } catch (error) {
            sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
            return
          }
          const session = String(body.session ?? query.get('session') ?? '')
          const agents = ctx.get('agents')
          const agent = agents === undefined ? undefined : agents.list().find((item) => String(item.id) === session)
          if (agent === undefined) {
            sendJson(res, 400, { ok: false, error: `unknown session: ${session || '(empty)'}` })
            return
          }
          if (typeof agent.followup !== 'function') {
            sendJson(res, 409, { ok: false, error: 'this session cannot be woken by the gate (no followup)' })
            return
          }
          const view = goalOf(agent)
          const tasks = view === undefined ? undefined : parseTaskChecklist(view.objective)
          const text = STRINGS.reconcileRequestText(
            view === undefined ? '' : String(view.id),
            tasks === undefined ? 0 : tasks.remaining,
          )
          agent.followup(
            createUserMessage({
              content: [{ type: 'text', text }],
              source: { kind: 'user' },
            }),
          )
          decide('reconcile-request', {
            session,
            goalId: view === undefined ? '' : String(view.id),
            remaining: tasks === undefined ? 0 : tasks.remaining,
          })
          writeState()
          sendJson(res, 200, {
            ok: true,
            session,
            queued: true,
            remaining: tasks === undefined ? 0 : tasks.remaining,
            note: '已以「用户消息」形式请模型核对清单（因此允许 update_goal edit），下一步就会执行',
            ...phaseFields(),
          })
          return
        }

        // 诊断：一次性把峰谷/目标/最近决策摆出来（回答"为什么目标不更新了"用）。
        if (rest === '/diag') {
          if (method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
            return
          }
          sendJson(res, 200, {
            ok: true,
            ...phaseFields(),
            effective: { pollMs, askTimeoutMs, startupGraceMs },
            sessions: {
              pass: Array.from(passes),
              defer: Array.from(deferred.keys()),
              sleepUntil: Array.from(sleepUntil.entries()).map(([session, until]) => ({ session, until: new Date(until).toISOString() })),
              cTurn: Array.from(cTurns.keys()),
              aggressive: Array.from(aggressive),
              holdDeliver: Array.from(holdSteps.entries()).map(([session, turn]) => ({ session, turn })),
              decomposePending: Array.from(decomposePending),
            },
            goals: goalRows(),
            preStepSeen,
            lastPreStep,
            lastTick,
            decisions: decisions.slice(-20),
            lastError: lastError === null ? '' : lastError,
          })
          return
        }

        // 拆解：用户点面板按钮 → 记一个 pending，下个步骤只放行"写任务清单"那一步。
        // GET 返回是否已排队；POST 排队（body 或 query 均可）。
        if (rest === '/decompose') {
          if (method === 'GET') {
            const session = String(query.get('session') ?? '')
            sendJson(res, 200, { ok: true, session, pending: decomposePending.has(session), ...phaseFields() })
            return
          }
          if (method === 'POST') {
            let body
            try {
              body = await readJsonBody(req)
            } catch (error) {
              sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
              return
            }
            const session = String(body.session ?? query.get('session') ?? '')
            if (!liveSessionExists(session)) {
              sendJson(res, 400, { ok: false, error: `unknown session: ${session || '(empty)'}` })
              return
            }
            decomposePending.add(session)
            decide('decompose-request', { session })
            writeState()
            sendJson(res, 200, {
              ok: true,
              session,
              pending: true,
              note: '已排队：该会话下一个步骤会执行"按 objective 写任务清单"，不干实际工作',
              ...phaseFields(),
            })
            return
          }
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }

        if (method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        if (rest !== '/' && rest !== '/goals') {
          sendJson(res, 404, { error: 'not found' })
          return
        }
        sendJson(res, 200, {
          ...phaseFields(),
          goals: goalRows(),
          // 各会话策略（pass / defer；没列出的默认 ask）——面板据此高亮单选组
          policies: policyMap(),
          // 已点「拆解」、还没落地的会话（面板据此把按钮显示为"已排队"）
          decomposePending: Array.from(decomposePending),
        })
      } catch (error) {
        lastError = String(error)
        sendJson(res, 500, { error: String(error) })
      }
    },
    }), 'tariff-gate: 面板数据路由')
    log(`面板数据路由已注册：${PANEL_ROUTE_PREFIX}/goals、${PANEL_ROUTE_PREFIX}/policy`)
  }

  // 只读 / 受控设置服务：供其它宿主插件（如 lneoi-moss）实时读取峰谷状态，
  // 并为托管的 Worker 会话设置 ask / pass / defer 策略。不改变本插件原有行为。
  if (typeof ctx.provide === 'function') {
    try {
      ctx.provide('tariffGate', {
        phase: () => phaseNow(),
        paused: () => phaseNow() === 'peak',
        sessionPolicy: (sessionId) => policyOf(String(sessionId ?? '')),
        setSessionPolicy: (sessionId, action) => setSessionPolicy(String(sessionId ?? ''), String(action ?? '')),
      })
    } catch (error) {
      log(`provide tariffGate service 失败（不影响原功能）: ${String(error)}`)
    }
  }

  writeState()
}
