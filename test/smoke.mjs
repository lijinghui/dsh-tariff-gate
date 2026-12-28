/**
 * 冒烟测试：用假 ctx 驱动插件本体，验证
 *   1. 依赖可解析、模块可 import、`Config` 默认值可用；
 *   2. `tariff_gate` 工具定义能被真实的 `defineTool` 接受，且参数/输出 schema 合规；
 *   3. 峰期自动 block（带归属 code）、谷期自动 resume；
 *   4. pre-step 闸门：A 放行并记住、B 拒绝并停任务、谷期一律放行。
 *
 * 不需要 dsh 进程：`node test/smoke.mjs`。
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, Config, countDeferred, countFakeDone, fullDayValleyLabel, fullDayValleyReason, inject, name, parseNeedsYou, parseTaskChecklist } from '../lib/index.js'

const BLOCK_CODE = 'tariff-gate-peak'

// 状态文件写到临时目录，绝不覆盖真实运行的 ~/.dsh/tariff-gate-state.json。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'tariff-gate-test-'))

/**
 * 测试用 apply：默认**关掉**"周末/节假日全天谷期"。
 *
 * 否则周末（或节假日）跑测试时，所有"现在应是峰期"的断言都会失败 —— 那是真实行为，
 * 但测试需要可重复的峰期环境。组 43 单独验证该特性（用纯函数与 Config 默认值）。
 */
const applyGate = (ctx, config = {}) => apply(ctx, { weekendsAreValley: false, holidayRanges: [], makeupWorkdays: [], ...config })

/** 当日分钟数 → "HH:MM"。 */
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`

/** 造一个"现在一定在谷期"的窗口：从此刻起持续 minutes 分钟。 */
function windowAroundNow(minutes) {
  const now = new Date()
  const start = now.getHours() * 60 + now.getMinutes()
  return [`${hhmm(start)}-${hhmm((start + minutes) % 1440)}`]
}

/** 造一个"现在一定在峰期"的窗口：谷期窗口放在 12 小时之后。 */
function windowOppositeNow() {
  const now = new Date()
  const start = (now.getHours() * 60 + now.getMinutes() + 720) % 1440
  return [`${hhmm(start)}-${hhmm((start + 30) % 1440)}`]
}

/** 假的 agent / goal / userQuestions / tool 注册表。目标状态按会话分别保存。 */
function makeHarness({ goal, answer, extraAgents = [] }) {
  const ids = ['session-test', ...extraAgents]
  const agents = ids.map((id) => ({ id }))
  const goalStates = {}
  for (const id of ids) goalStates[id] = goal === null ? null : { ...goal }
  const calls = []
  const goals = {
    calls,
    get(agent) {
      const state = goalStates[String(agent.id)]
      return state === null || state === undefined ? undefined : { ...state }
    },
    block(agent, ref, reason) {
      const state = goalStates[String(agent.id)]
      if (state === null || state === undefined) throw new Error('no goal to block')
      calls.push({ op: 'block', session: String(agent.id), ref, reason })
      state.phase = 'blocked'
      state.activation = 'disarmed'
      state.revision = ref.revision + 1
      state.blockedReason = reason
      return { ...state }
    },
    resume(agent, ref) {
      const state = goalStates[String(agent.id)]
      if (state === null || state === undefined) throw new Error('no goal to resume')
      calls.push({ op: 'resume', session: String(agent.id), ref })
      state.phase = 'active'
      state.activation = 'armed'
      state.revision = ref.revision + 1
      delete state.blockedReason
      return { ...state }
    },
    create(agent, request) {
      const key = String(agent.id)
      calls.push({ op: 'create', session: key, objective: request.objective })
      goalStates[key] = {
        id: 'g-created',
        revision: 1,
        phase: 'active',
        activation: 'armed',
        roundsStarted: 0,
        objective: request.objective,
      }
      return { ...goalStates[key] }
    },
    /** 复刻真实 goals.edit：只改 objective/上限，**不改 phase**（这是"并入后仍停在峰期"的关键）。 */
    edit(agent, ref, request) {
      const key = String(agent.id)
      const state = goalStates[key]
      if (state === null || state === undefined) throw new Error('no goal to edit')
      if (ref.id !== state.id || ref.revision !== state.revision) throw new Error('stale goal ref')
      calls.push({ op: 'edit', session: key, ref, objective: request.objective })
      state.objective = request.objective
      state.revision = ref.revision + 1
      return { ...state }
    },
  }
  const userQuestions = {
    asked: 0,
    requests: [],
    async ask(request) {
      this.asked += 1
      this.requests.push(request)
      return { answers: [{ id: 'tariff-gate', selected: [answer] }] }
    },
  }
  const handlers = {}
  const handlerLists = {}
  const intervalCallbacks = []
  const tools = []
  const webServerRoutes = []
  const webServer = {
    register(definition) {
      webServerRoutes.push(definition)
      return () => {}
    },
  }
  const ctx = {
    get(service) {
      if (service === 'agents') {
        return {
          list: () => agents,
          get: (id) => agents.find((agent) => String(agent.id) === id),
          currentInitiator: () => agents[0],
        }
      }
      if (service === 'goals') return goals
      if (service === 'userQuestions') return userQuestions
      if (service === 'webServer') return webServer
      return undefined
    },
    on(event, handler) {
      const list = (handlerLists[event] ||= [])
      list.push(handler)
      if (event === 'agent/pre-step') {
        // pre-step 是**瀑布链**：把注册进来的多个监听器合成一个（按注册顺序依次 next），
        // 这样测试里 `h.handlers['agent/pre-step']` 的既有用法完全不用改。
        handlers[event] = async (payload, next) => {
          const chain = list.slice()
          let index = 0
          const step = async () => {
            if (index >= chain.length) return await next()
            const fn = chain[index]
            index += 1
            return await fn(payload, step)
          }
          return await step()
        }
      } else {
        handlers[event] = handler
      }
      return () => {}
    },
    effect(callback) {
      callback()
      return () => {}
    },
    interval: (callback) => {
      intervalCallbacks.push(callback)
      return () => {}
    },
    // 永不 resolve：模拟"用户在超时之前就回答了"，让 race 走回答分支（确定性）。
    timeout: () => new Promise(() => {}),
    tools: {
      register(definition) {
        tools.push(definition)
        return () => {}
      },
    },
    webServer,
  }
  return { ctx, handlers, tools, goals, userQuestions, goalStates, webServerRoutes, intervals: intervalCallbacks }
}

const armedGoal = { id: 'g1', revision: 3, phase: 'active', activation: 'armed', roundsStarted: 1, objective: 'demo task' }

// ── 1. 包元数据与 Config 默认值 ─────────────────────────────────────────────

assert.equal(name, 'tariff-gate')
// 2026-12-28：DSH 0.4.0-rc.1 起 timer 服务改名为 `std:timer`，不再在 inject 里写 `timer`
// （否则 0.4.x 上 fiber 永远 pending → 插件整体不生效）；ctx.interval/ctx.timeout 是宿主 mixin。
assert.deepEqual(inject, ['tools', 'webServer'])
assert.ok(!inject.includes('timer'), '不能注入已改名的 timer 服务（DSH 0.4.x 为 std:timer）')
const resolved = Config({})
assert.equal(resolved.enabled, true)
assert.deepEqual(resolved.valleyWindows, ['12:00-14:00', '18:00-09:00'])
assert.equal(resolved.pollMs, 30000)
assert.equal(resolved.askTimeoutMs, 120000)
assert.equal(resolved.startupGraceMs, 0)
assert.equal(resolved.goalHandoff, true)
assert.equal(resolved.goalSetupMaxSteps, 3)
console.log('ok 1  模块可 import，依赖可解析，Config 默认值正确')

// ── 2. 工具定义被真实 defineTool 接受 ───────────────────────────────────────

{
  const h = makeHarness({ goal: armedGoal, answer: 'A' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  assert.equal(h.tools.length, 1, '应注册 1 个模型工具')
  const tool = h.tools[0]
  assert.equal(tool.name, 'tariff_gate')
  // defineTool 把参数 DSL 规范化成标准 JSON Schema：{ type, properties, required }
  assert.equal(tool.parameters.type, 'object')
  assert.deepEqual(tool.parameters.required, ['action'])
  assert.equal(tool.parameters.properties.action.type, 'string')
  assert.deepEqual(tool.parameters.properties.action.enum, ['status', 'pass', 'defer', 'auto'])
  assert.equal(tool.output.schema.type, 'object')
  assert.equal(tool.output.schema.additionalProperties, false)
  const value = await tool.execute({ action: 'status' }, {})
  assert.equal(value.ok, true)
  assert.equal(value.action, 'status')
  assert.ok(['peak', 'valley'].includes(value.phase))
  assert.equal(typeof value.summary, 'string')
  assert.equal(value.lastError, '')
  const rendered = tool.output.render({ action: 'status' }, value)
  assert.equal(rendered[0].type, 'text')
  assert.ok(rendered[0].text.includes('当前：'))
  console.log('ok 2  tariff_gate 工具定义通过 defineTool 校验，输出可渲染')
}

// ── 3. 峰期自动 block / 谷期自动 resume ─────────────────────────────────────

{
  const h = makeHarness({ goal: armedGoal, answer: 'A' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const blocks = h.goals.calls.filter((call) => call.op === 'block')
  assert.equal(blocks.length, 1, '峰期应自动 block 一次')
  assert.equal(blocks[0].reason.code, BLOCK_CODE)
  assert.equal(h.goalStates['session-test'].phase, 'blocked')
  console.log('ok 3a 峰期把 armed+active 的目标 block 成带归属 code 的 blocked')
}

{
  const h = makeHarness({
    goal: { ...armedGoal, phase: 'blocked', activation: 'disarmed', blockedReason: { code: BLOCK_CODE, message: 'x' } },
    answer: 'A',
  })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowAroundNow(30) })
  const resumes = h.goals.calls.filter((call) => call.op === 'resume')
  assert.equal(resumes.length, 1, '谷期应自动 resume 一次')
  assert.equal(h.goalStates['session-test'].phase, 'active')
  console.log('ok 3b 谷期认领并恢复带自己 code 的 blocked 目标')
}

{
  const h = makeHarness({
    goal: { ...armedGoal, phase: 'blocked', activation: 'disarmed', blockedReason: { code: 'someone-else', message: 'x' } },
    answer: 'A',
  })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowAroundNow(30) })
  assert.equal(h.goals.calls.length, 0, '不是自己停的目标，绝不碰')
  console.log('ok 3c 人类/他人 block 的目标不被误恢复')
}

// ── 4. pre-step 闸门 ───────────────────────────────────────────────────────

/** 跑一次 pre-step，返回决策与 next 是否被调用。末尾的 next 忠实模拟真实语义：保留入站消息。 */
async function runPreStep(handler, payload = {}) {
  let nextCalled = false
  const entering = { agent: { id: 'session-test' }, turn: 1, step: 1, signal: undefined, ...payload }
  const decision = await handler(entering, async () => {
    nextCalled = true
    return { kind: 'enter', messages: [...(entering.messages ?? [])] }
  })
  return { decision, nextCalled }
}

/**
 * 调面板路由（GET / POST）。`body` 给了就当作 JSON 请求体：
 * 先让 handler 同步跑到 `readJsonBody` 注册好监听，再 emit data/end。
 */
async function callRoute(handler, request = {}) {
  const req = new EventEmitter()
  req.url = request.url ?? '/'
  req.method = request.method ?? 'GET'
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(name, value) { this.headers[name] = value },
    end(body) { this.body = body },
  }
  const done = handler(req, res)
  if (request.body !== undefined) req.emit('data', Buffer.from(JSON.stringify(request.body)))
  req.emit('end')
  await done
  return { res, json: res.body === undefined ? null : JSON.parse(res.body) }
}

{
  const h = makeHarness({ goal: armedGoal, answer: 'A：梭哈梭哈全部梭哈' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const { decision, nextCalled } = await runPreStep(h.handlers['agent/pre-step'])
  assert.equal(nextCalled, true, 'A 应放行')
  assert.equal(decision.kind, 'enter')
  assert.equal(h.userQuestions.asked, 1)
  // 已梭哈：下一步不再问
  await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 2 })
  assert.equal(h.userQuestions.asked, 1, 'A 之后同一峰期窗口内不再询问')
  console.log('ok 4a 峰期选 A：放行并记住，后续步骤不再询问')
}

{
  const h = makeHarness({ goal: armedGoal, answer: 'B：观望一下，没有那种世俗的愿望' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const { decision, nextCalled } = await runPreStep(h.handlers['agent/pre-step'])
  assert.equal(nextCalled, false, 'B 不应放行')
  assert.deepEqual(decision, { kind: 'reject' })
  assert.ok(h.goals.calls.some((call) => call.op === 'block'), 'B 应同时暂停任务')
  console.log('ok 4b 峰期选 B：拒绝该步并暂停任务')
}

{
  const h = makeHarness({ goal: armedGoal, answer: 'A' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowAroundNow(30) })
  const { decision, nextCalled } = await runPreStep(h.handlers['agent/pre-step'])
  assert.equal(nextCalled, true, '谷期一律放行')
  assert.equal(decision.kind, 'enter')
  assert.equal(h.userQuestions.asked, 0, '谷期不应弹问答')
  console.log('ok 4c 谷期一律放行，不弹问答')
}

{
  const h = makeHarness({ goal: armedGoal, answer: 'A' })
  applyGate(h.ctx, { startupGraceMs: 60000, valleyWindows: windowOppositeNow() })
  const { nextCalled } = await runPreStep(h.handlers['agent/pre-step'])
  assert.equal(nextCalled, true, '启动静默期内应放行')
  assert.equal(h.userQuestions.asked, 0, '启动静默期内不应弹问答')
  console.log('ok 4d 显式把 startupGraceMs 配成正数时：静默期内放行且不弹问答')
}

{
  const h = makeHarness({ goal: armedGoal, answer: 'A：梭哈梭哈全部梭哈', extraAgents: ['session-other'] })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  assert.equal(h.goals.calls.filter((call) => call.op === 'block').length, 2, '峰期两个会话都该被暂停')
  const { nextCalled } = await runPreStep(h.handlers['agent/pre-step'], { agent: { id: 'session-other' } })
  assert.equal(nextCalled, true)
  assert.equal(h.goalStates['session-other'].phase, 'active', '选 A 的会话应被恢复')
  assert.equal(h.goalStates['session-test'].phase, 'blocked', '没选 A 的会话不能被替它恢复')
  console.log('ok 4e 梭哈只作用于本会话，不越权恢复别的会话的任务')
}

{
  const h = makeHarness({ goal: armedGoal, answer: 'C：做T啦，死鬼' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  // 第 1 轮第 1 步：问 → C → 放行本轮
  const first = await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 1 })
  assert.equal(first.nextCalled, true)
  assert.equal(h.userQuestions.asked, 1)
  // 同一轮的第 2、3 步：不再问
  await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 2 })
  await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 3 })
  assert.equal(h.userQuestions.asked, 1, 'C 之后同一轮的后续步骤不应再问')
  // 第 2 轮：重新问
  const second = await runPreStep(h.handlers['agent/pre-step'], { turn: 2, step: 1 })
  assert.equal(second.nextCalled, true)
  assert.equal(h.userQuestions.asked, 2, '下一轮应重新询问')
  console.log('ok 4f 选 C：本轮后续步骤不再问，下一轮重新询问')
}

// ── 5. 目标交接（选 B 且没有目标模式时，内容不能被丢掉） ───────────────────

/** 一条"人发的"消息，用来验证目标交接不会把它丢掉。 */
const humanMessage = {
  id: 'm-human',
  role: 'user',
  content: [{ type: 'text', text: '帮我把报表线上化：先出需求文档，再出开发计划，最后实现并自测' }],
  source: { kind: 'user' },
}

{
  const h = makeHarness({ goal: null, answer: 'B：观望一下，没有那种世俗的愿望' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const { decision, nextCalled } = await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 1, messages: [humanMessage] })
  assert.equal(nextCalled, true, '无目标模式选 B：应放行一步做目标交接，而不是直接拒掉')
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages.length, 2, '原始用户消息必须保留，另加一条指令')
  assert.equal(decision.messages[0], humanMessage, '原始用户消息必须原样保留（这正是原来的 bug）')
  const instruction = decision.messages[1]
  // 会话格式 v4 回归守卫：source.kind 绝不能是 'plugin'。
  // 实测（用真校验器 dsh-session-format-v3-to-v4 的 assertV4RowAdmission 跑过）：
  //   kind:'plugin' + plugin  → 被拒："format v4 message requires a producer-owned source kind"
  //   kind:'tariff-gate'      → 通过
  assert.notEqual(instruction.source.kind, 'plugin', "format v4 拒绝 kind:'plugin'")
  assert.deepEqual(instruction.source, {
    kind: 'tariff-gate',
    form: 'snapshot',
    sections: [{ name: 'tariff-gate', text: instruction.content[0].text }],
  })
  assert.ok(instruction.content[0].text.includes('create_goal'), '指令必须要求建立目标')
  assert.ok(instruction.content[0].text.includes('【任务清单】'), '建目标指令必须要求写出任务清单（功能2 方案A）')
  assert.equal(h.userQuestions.asked, 1)
  // 2026-12-15 回归：选 B 走"无目标交接"时也必须立刻记为 defer，
  // 否则面板仍高亮「逐步询问」、胶囊不显示「观望到谷期」（用户实测）。
  const state5a = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'tariff-gate-state.json'), 'utf8'))
  assert.ok(state5a.deferredSessions.includes('session-test'), '无目标选 B：应立刻记为 deferred')
  assert.equal(state5a.sessionPolicies['session-test'], 'defer', '无目标选 B：sessionPolicies 应为 defer（面板据此显示观望到谷期）')
  console.log('ok 5a 无目标模式选 B：原始内容原样保留 + 追加"只建目标"指令')
}

{
  const h = makeHarness({ goal: null, answer: 'B：观望一下，没有那种世俗的愿望' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 1, messages: [humanMessage] })
  // 模拟 agent 在交接步里成功建了目标
  h.goals.create({ id: 'session-test' }, { objective: '拆解后的目标：需求文档 → 开发计划 → 实现与自测' })
  const { decision, nextCalled } = await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 2, messages: [humanMessage] })
  assert.equal(nextCalled, false, '目标建好后必须立刻阻塞')
  assert.deepEqual(decision, { kind: 'reject' })
  const blocks = h.goals.calls.filter((call) => call.op === 'block')
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].reason.code, BLOCK_CODE, '阻塞要带归属 code，谷期才能自动认领恢复')
  assert.equal(h.goalStates['session-test'].phase, 'blocked')
  const state5b = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'tariff-gate-state.json'), 'utf8'))
  assert.equal(state5b.sessionPolicies['session-test'], 'defer', '目标已建并暂停后：策略仍应是 defer（面板显示观望到谷期，不是逐步询问）')
  console.log('ok 5b 目标交接：目标一建立就停到谷期并结束本轮')
}

{
  const h = makeHarness({ goal: null, answer: 'B：观望一下，没有那种世俗的愿望' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow(), goalSetupMaxSteps: 1 })
  await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 1, messages: [humanMessage] })
  const { decision, nextCalled } = await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 2, messages: [humanMessage] })
  assert.equal(nextCalled, false)
  assert.deepEqual(decision, { kind: 'reject' })
  const creates = h.goals.calls.filter((call) => call.op === 'create')
  assert.equal(creates.length, 1, '模型没建目标时，闸门应兜底建一个')
  assert.ok(creates[0].objective.includes('报表线上化'), '兜底目标要带上用户原话')
  assert.equal(h.goalStates['session-test'].phase, 'blocked')
  console.log('ok 5c 模型没建目标：闸门按用户原话兜底建立并阻塞，内容仍然不丢')
}

// ── 功能1（2026-10-10 用户提出）：暂停期间的"二次消息"不能丢，要并入已暂停的目标 ──

/** 已被本闸门停在峰期的目标（blockedReason.code = tariff-gate-peak）。 */
const ourBlockedGoal = {
  ...armedGoal,
  phase: 'blocked',
  activation: 'disarmed',
  blockedReason: { code: 'tariff-gate-peak', message: '峰期自动暂停' },
}

{
  const h = makeHarness({ goal: { ...ourBlockedGoal }, answer: 'B：观望一下，没有那种世俗的愿望' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const followUp = {
    id: 'm-follow-up',
    role: 'user',
    content: [{ type: 'text', text: '再补一条：报表还要支持按仓库筛选' }],
    source: { kind: 'user' },
  }
  const { decision, nextCalled } = await runPreStep(h.handlers['agent/pre-step'], { turn: 5, step: 1, messages: [followUp] })
  assert.equal(nextCalled, true, '已有被暂停目标时选 B：应放行一步做"并入"，而不是直接拒掉')
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages[0], followUp, '用户这句新话必须原样保留（这正是要修的 bug）')
  const instr = decision.messages[1]
  const text = instr.content[0].text
  assert.ok(text.includes('update_goal'), '指令要求用 update_goal 并入既有目标')
  assert.ok(text.includes(String(ourBlockedGoal.id)), '指令要带上目标 id（模型不必再查）')
  assert.ok(text.includes('demo task'), '指令要带上既有 objective 供合并')
  assert.ok(text.includes('不要删掉旧内容'), '指令要强调保留旧内容')
  assert.ok(text.includes('【任务清单】'), '并入指令要要求把新需求追加进任务清单（功能2 方案A）')
  assert.equal(h.goals.calls.filter((c) => c.op === 'create').length, 0, '不应新建目标')
  // 选 B 就是"观望到谷期"：状态文件里应能看到本会话处于 deferred（status 会显示 defer 而非 ask）
  const state = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'tariff-gate-state.json'), 'utf8'))
  assert.ok(JSON.stringify(state.deferredSessions).includes('session-test'), '选 B 后本会话应记为 deferred')
  console.log('ok 5d1 已有被暂停目标时选 B：放行一步并注入"并入目标"指令（新内容不再丢）')
}

{
  const h = makeHarness({ goal: { ...ourBlockedGoal }, answer: 'B：观望一下，没有那种世俗的愿望' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  await runPreStep(h.handlers['agent/pre-step'], { turn: 5, step: 1, messages: [humanMessage] })
  // 模拟模型照做：update_goal action="edit" 把新需求并进 objective
  h.goals.edit({ id: 'session-test' }, { id: 'g1', revision: 3 }, {
    objective: 'demo task\n\n【追加需求】报表还要支持按仓库筛选',
  })
  const { decision, nextCalled } = await runPreStep(h.handlers['agent/pre-step'], { turn: 5, step: 2, messages: [humanMessage] })
  assert.equal(nextCalled, false, '并入完成后必须结束本轮')
  assert.deepEqual(decision, { kind: 'reject' })
  assert.equal(h.goalStates['session-test'].phase, 'blocked', '并入后目标仍停在峰期，不能弄醒')
  assert.ok(String(h.goalStates['session-test'].objective).includes('按仓库筛选'), '新需求已在 objective 里')
  assert.ok(String(h.goalStates['session-test'].objective).includes('demo task'), '旧内容也在')
  console.log('ok 5d2 模型用 update_goal 并入后：结束本轮，且目标仍停在峰期')
}

{
  const h = makeHarness({ goal: { ...ourBlockedGoal }, answer: 'B：观望一下，没有那种世俗的愿望' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow(), goalSetupMaxSteps: 1 })
  await runPreStep(h.handlers['agent/pre-step'], { turn: 5, step: 1, messages: [humanMessage] })
  const { decision, nextCalled } = await runPreStep(h.handlers['agent/pre-step'], { turn: 5, step: 2, messages: [humanMessage] })
  assert.equal(nextCalled, false)
  assert.deepEqual(decision, { kind: 'reject' })
  const edits = h.goals.calls.filter((c) => c.op === 'edit')
  assert.equal(edits.length, 1, '模型没并时闸门要兜底追加')
  assert.ok(edits[0].objective.includes('demo task'), '兜底追加也要保留旧内容')
  assert.ok(edits[0].objective.includes('报表线上化'), '兜底追加要带上用户原话')
  assert.equal(h.goalStates['session-test'].phase, 'blocked', '追加后目标仍停在峰期')
  console.log('ok 5d3 模型没并：闸门按用户原话追加进既有目标（旧+新都在，目标仍 blocked）')
}

{
  const h = makeHarness({ goal: { ...ourBlockedGoal }, answer: 'B：观望一下，没有那种世俗的愿望' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  await runPreStep(h.handlers['agent/pre-step'], { turn: 5, step: 1, messages: [humanMessage] })
  // 这一轮直接结束（模型什么都没做，也没有下一步）
  await h.handlers['agent/turn-stopping']({ agent: { id: 'session-test' }, turn: 5, signal: undefined })
  const appended = h.goals.calls.filter((c) => c.op === 'edit')
  assert.equal(appended.length, 1, '轮末也要收口：模型没并就按原话追加')
  assert.ok(appended[0].objective.includes('报表线上化'))
  assert.equal(h.goalStates['session-test'].phase, 'blocked')
  console.log('ok 5d4 轮末收口：这一轮直接结束也不会丢 —— 已追加进既有目标')
}

{
  const h = makeHarness({ goal: armedGoal, answer: 'A：梭哈梭哈全部梭哈' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const goalMessage = {
    id: 'm-goal',
    role: 'user',
    content: [{ type: 'text', text: '继续目标' }],
    source: { kind: 'goal', goalId: 'g1', revision: 3, round: 1 },
  }
  const { decision, nextCalled } = await runPreStep(h.handlers['agent/pre-step'], { turn: 9, step: 1, messages: [goalMessage] })
  assert.equal(nextCalled, false, '自动目标轮在峰期应静默停掉')
  assert.deepEqual(decision, { kind: 'reject' })
  assert.equal(h.userQuestions.asked, 0, '自动目标轮不该弹问答去问一个不在场的人')
  assert.ok(h.goals.calls.some((call) => call.op === 'block'))
  console.log('ok 5e 峰期遇到自动目标轮：静默停到谷期，不弹问答')
}

{
  const h = makeHarness({ goal: null, answer: 'B：观望一下，没有那种世俗的愿望' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 1, messages: [humanMessage] })
  // 模型在这一步里建好了目标，然后这一轮就结束了（没有下一步）
  h.goals.create({ id: 'session-test' }, { objective: '拆解后的目标' })
  await h.handlers['agent/turn-stopping']({ agent: { id: 'session-test' }, turn: 1, signal: undefined })
  assert.equal(h.goalStates['session-test'].phase, 'blocked', '轮末收口要就地阻塞，不留 ≤30s 的轮询缝')
  assert.equal(h.goals.calls.filter((call) => call.op === 'create').length, 1, '模型已建目标，闸门不该再建')
  console.log('ok 5f 轮末收口：模型建好目标却直接结束这一轮 → 就地阻塞，不重复建')
}

{
  const h = makeHarness({ goal: null, answer: 'B：观望一下，没有那种世俗的愿望' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 1, messages: [humanMessage] })
  // 模型什么都没建，这一轮就结束了 —— 这正是"内容被丢掉"的那个场景
  await h.handlers['agent/turn-stopping']({ agent: { id: 'session-test' }, turn: 1, signal: undefined })
  const creates = h.goals.calls.filter((call) => call.op === 'create')
  assert.equal(creates.length, 1, '轮末必须兜底建目标，否则用户的话就沉了')
  assert.ok(creates[0].objective.includes('报表线上化'), '兜底目标要带上用户原话')
  assert.equal(h.goalStates['session-test'].phase, 'blocked')
  // 别的轮次不该被误触发
  const before = h.goals.calls.length
  await h.handlers['agent/turn-stopping']({ agent: { id: 'session-test' }, turn: 99, signal: undefined })
  assert.equal(h.goals.calls.length, before, '不是交接轮的轮末不该动任何东西')
  console.log('ok 5g 轮末兜底：模型没建目标就结束这一轮，闸门仍按用户原话建目标并阻塞')
}

// ── 6. 功能2（方案 A）：任务清单写进 goal objective，进度可见 ────────────────

{
  const none = parseTaskChecklist('这个目标没有清单段落')
  assert.equal(none.total, 0, '没有【任务清单】段落时 total=0')
  assert.equal(none.current, '', '没有未完成项时 current 为空串')

  const parsed = parseTaskChecklist([
    '把报表线上化',
    '',
    '【任务清单】',
    '- [x] 1. 出需求文档 — 验收：评审通过',
    '- [ ] 2. 出开发计划 — 验收：含里程碑',
    '- [X] 3. 实现并自测 — 验收：smoke 全绿',
    '',
    '【其它约束】',
    '- [ ] 这条在别的段落里，不该被算进清单',
  ].join('\n'))
  assert.equal(parsed.total, 3, '只数【任务清单】段落内的条目')
  assert.equal(parsed.done, 2, '[x] 与 [X] 都算已完成')
  assert.equal(parsed.remaining, 1)
  assert.equal(parsed.current, '2. 出开发计划 — 验收：含里程碑', '进行中 = 第一条未完成项')
  console.log('ok 6a 清单解析：只认【任务清单】段落、[x]/[X] 都算完成、能指出进行中那条')
}

{
  const h = makeHarness({ goal: { ...armedGoal } })
  h.goalStates['session-test'].objective = [
    '把报表线上化',
    '',
    '【任务清单】',
    '- [x] 1. 出需求文档 — 验收：评审通过',
    '- [x] 2. 出开发计划 — 验收：含里程碑',
    '- [ ] 3. 实现并自测 — 验收：smoke 全绿',
    '- [ ] 4. 上线 — 验收：线上验证通过',
  ].join('\n')
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const value = await h.tools[0].execute({ action: 'status' }, undefined)
  assert.equal(value.tasks.total, 4)
  assert.equal(value.tasks.done, 2)
  assert.equal(value.tasks.remaining, 2)
  assert.equal(value.tasks.current, '3. 实现并自测 — 验收：smoke 全绿')
  assert.ok(value.summary.includes('任务清单：已完成 2/4'), 'summary 里要能看到进度')
  assert.ok(value.summary.includes('剩余 2'))
  assert.ok(value.summary.includes('进行中：3. 实现并自测'), 'summary 要指出进行中那条')
  console.log('ok 6b tariff_gate status 能报进度：已完成 2/4、剩余 2、进行中第 3 条')
}

// ── 7. 功能1 补充：交接被"换回合"打断时，上一句也必须落地 ──────────────────

{
  // 打断：上一轮还没并完，用户又发了一句、回合变了 —— 那一句也必须落地，不能沉掉
  const h = makeHarness({ goal: { ...ourBlockedGoal }, answer: 'B：观望一下，没有那种世俗的愿望' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  await runPreStep(h.handlers['agent/pre-step'], { turn: 5, step: 1, messages: [humanMessage] })
  await runPreStep(h.handlers['agent/pre-step'], { turn: 6, step: 1, messages: [humanMessage] })
  const edits = h.goals.calls.filter((c) => c.op === 'edit')
  assert.equal(edits.length, 1, '换回合时也要把上一轮那句追加进目标')
  assert.ok(edits[0].objective.includes('报表线上化'), '追加的是用户原话')
  assert.equal(h.goalStates['session-test'].phase, 'blocked', '追加后目标仍停在峰期')
  const state = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'tariff-gate-state.json'), 'utf8'))
  assert.ok(JSON.stringify(state.decisions).includes('goal-merge-salvage'), '应记录 salvage 决策')
  console.log('ok 7  被换回合打断：上一轮的追加需求仍被兜底写进目标，不丢')
}

// ── 8. 功能1 补充：目标处于 active / 被别人 block 时的并入路径 ───────────────

{
  // 峰期刚到时目标可能还是 active（这一步先于 30s 轮询到达）：选 B 也要先并入，再把它停到峰期
  const h = makeHarness({ goal: { ...armedGoal }, answer: 'B：观望一下，没有那种世俗的愿望' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  // apply 时会先做一次峰期扫描，把 armed+active 的目标停掉；这里手工改回 active，
  // 专门复刻"峰期刚开始、这一步抢在轮询之前"的时序。
  const goalState = h.goalStates['session-test']
  goalState.phase = 'active'
  goalState.activation = 'armed'
  delete goalState.blockedReason
  assert.equal(h.goalStates['session-test'].phase, 'active', '前置：目标此刻是 active（轮询还没轮到它）')
  const { decision, nextCalled } = await runPreStep(h.handlers['agent/pre-step'], { turn: 9, step: 1, messages: [humanMessage] })
  assert.equal(nextCalled, true, 'active 目标 + 选 B：也要先放行一步并入，而不是直接拒掉')
  assert.equal(decision.kind, 'enter')
  assert.ok(decision.messages[1].content[0].text.includes('update_goal'), '同样注入并入指令')
  // 模型照做后收口（active → block 到峰期）
  h.goals.edit({ id: 'session-test' }, { id: 'g1', revision: goalState.revision }, { objective: 'demo task\n\n【追加需求】再加一条' })
  const step2 = await runPreStep(h.handlers['agent/pre-step'], { turn: 9, step: 2, messages: [humanMessage] })
  assert.deepEqual(step2.decision, { kind: 'reject' })
  assert.equal(h.goalStates['session-test'].phase, 'blocked', '并入后停到峰期')
  assert.equal(h.goalStates['session-test'].blockedReason.code, BLOCK_CODE, '归属标记是闸门的')
  console.log('ok 8a active 目标 + 选 B：先并入再停到峰期（峰期刚到时也不会丢话）')
}

{
  // 目标是被"别人"（人/其它插件）block 的：只并入新需求，不碰它的 phase / blockedReason
  const otherBlocked = {
    ...armedGoal,
    phase: 'blocked',
    activation: 'disarmed',
    blockedReason: { code: 'human-pause', message: '用户手动停的' },
  }
  const h = makeHarness({ goal: otherBlocked, answer: 'B：观望一下，没有那种世俗的愿望' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  await runPreStep(h.handlers['agent/pre-step'], { turn: 9, step: 1, messages: [humanMessage] })
  h.goals.edit({ id: 'session-test' }, { id: 'g1', revision: 3 }, { objective: 'demo task\n\n【追加需求】再加一条' })
  const step2 = await runPreStep(h.handlers['agent/pre-step'], { turn: 9, step: 2, messages: [humanMessage] })
  assert.deepEqual(step2.decision, { kind: 'reject' })
  assert.equal(h.goals.calls.filter((c) => c.op === 'block').length, 0, '不能把人手动停的目标改写成闸门归属')
  assert.equal(h.goals.calls.filter((c) => c.op === 'resume').length, 0, '也不该把它恢复')
  assert.equal(h.goalStates['session-test'].blockedReason.code, 'human-pause', '别人给的 blockedReason 保持不变')
  assert.ok(String(h.goalStates['session-test'].objective).includes('再加一条'), '但新需求要并进去')
  console.log('ok 8b 目标被别人 block 时：只并入新需求，phase 与 blockedReason 都不动')
}

// ── 9. 面板数据路由（客户端进度面板的数据源）────────────────────────────────

{
  const h = makeHarness({ goal: { ...armedGoal } })
  h.goalStates['session-test'].objective = [
    '把报表线上化',
    '',
    '【任务清单】',
    '- [x] 1. 出需求文档 — 验收：评审通过',
    '- [ ] 2. 实现并自测 — 验收：smoke 全绿',
  ].join('\n')
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  assert.equal(h.webServerRoutes.length, 1, '应注册 1 条面板数据路由')
  const route = h.webServerRoutes[0]
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, '/tariff-gate-tasks')

  const res = {
    statusCode: 0,
    headers: {},
    setHeader(name, value) { this.headers[name] = value },
    end(body) { this.body = body },
  }
  await route.handler({ url: '/tariff-gate-tasks/goals', method: 'GET' }, res)
  assert.equal(res.statusCode, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.phase, 'peak', 'windowOppositeNow ⇒ 当前是峰期')
  assert.equal(payload.goals.length, 1)
  assert.equal(payload.goals[0].tasks.total, 2, '【任务清单】应被解析出来')
  assert.equal(payload.goals[0].tasks.done, 1)
  assert.ok(String(payload.goals[0].badge).length > 0, '应带状态标签（峰期已暂停/谷期运行中）')
  assert.ok(payload.nextBoundary.length > 0)

  const res404 = { statusCode: 0, headers: {}, setHeader() {}, end(body) { this.body = body } }
  await route.handler({ url: '/tariff-gate-tasks/nope', method: 'GET' }, res404)
  assert.equal(res404.statusCode, 404, '未知子路径应 404')
  console.log('ok 9  面板数据路由：/goals 返回带【任务清单】进度的 JSON，未知子路径 404')
}

// ── 10. 客户端半边契约（静态检查：槽位名 / 注册写法 / 与宿主一致的路由）──────

{
  const client = readFileSync(new URL('../client/panel.js', import.meta.url), 'utf8')
  assert.ok(client.includes('window.__ModuleLoader__.load'), '必须是 ModuleLoader 注册的客户端半边')
  assert.ok(client.includes('ctx.slots.inject'), '注册必须包在 slots.inject 里（等槽位声明）')
  for (const slot of ['sidebar.panellist', 'main', 'conversation.session.header.actions']) {
    assert.ok(client.includes(`'${slot}'`), `应注册到槽位 ${slot}`)
  }
  // 面板路由在两边各硬编码一次（宿主注册、客户端 fetch）——最容易悄悄漂移的地方
  assert.ok(client.includes('/tariff-gate-tasks/goals'), '客户端轮询的路由必须与宿主注册的一致')
  assert.ok(client.includes('/tariff-gate-tasks/policy'), '策略单选组的路由必须与宿主注册的 /policy 一致')
  assert.ok(client.includes('function PolicySwitch'), '客户端要有本会话策略单选组（ask / pass / defer）')
  assert.ok(client.includes("'ask'") && client.includes("'pass'") && client.includes("'defer'"), '三态策略都要在前端出现')
  assert.ok(client.includes('尚未拆解'), '没有清单的目标也要展示（"所有目标都这样展示"）')
  assert.ok(
    !client.includes('useComposerWidth') && !client.includes("querySelector('textarea')"),
    '不再在运行时量输入框宽度（进度已改为会话头部的内联胶囊，宽度由行内布局决定）',
  )
  assert.ok(
    !client.includes("id: 'goal'"),
    '绝不能复用官方 goal 格子 —— 会让官方 dsh-client-ui-goal 激活失败、web boot 起不来（2026-10-10 实测）',
  )
  assert.ok(client.includes("id: 'tariff-gate-progress'"), '进度胶囊挂在会话头部（智能团队/创造模式右边）')
  assert.ok(client.includes('aria-expanded'), '点头部胶囊是**下拉**展开，不是跳转')
  assert.ok(client.includes("position: 'fixed'"), '下拉用 fixed 定位（避免被头部容器 overflow 裁掉）')
  assert.ok(client.includes('dropdownRef'), '下拉要有 ref —— 才能区分"框内滚动/框外滚动"')
  assert.ok(!client.includes('closeOnScroll'), '不能一滚动就关闭下拉（那样看不到下面的内容）')
  assert.ok(client.includes('width: anchor.width'), '下拉宽度按视口自适应（最宽 680），窄窗口不越界')
  assert.ok(client.includes('function splitItem'), '任务要拆成"标题 + 明细"两行')
  assert.ok(client.includes("borderTop: index === 0 ? 'none'"), '任务/待办之间要有分割线')
  assert.ok(client.includes("item.done ? '✓'"), '完成任务在前面打勾（而不是文字打横线）')
  assert.ok(!client.includes("name: 'conversation.input.dock'"), '不再往输入框上方塞任务条（宽度问题从根上消掉）')
  assert.ok(client.includes('class Guard'), '客户端要有渲染错误隔离（entry 失败会让应用禁用所有用户 bundle）')
  assert.ok(client.includes('getDerivedStateFromError'), 'Guard 要是真正的 React 错误边界')
  assert.ok((client.match(/isolate\(/g) || []).length >= 3, '每个注册的组件都要套 isolate()')
  assert.ok(client.includes('function needsSummary'), '进度卡里要有"🙋 人工 n/m"摘要')
  assert.ok(!client.includes('/probe'), '几何探针已清理（宽度问题改用会话头部的内联胶囊解决）')
  assert.ok(
    !client.includes('publishActiveSession') && !client.includes('useActiveSession'),
    '会话发布/订阅通道已随卡片一起清理',
  )
  assert.ok(
    !client.includes("id: 'tariff-gate-needs'"),
    '右下角待处理卡片已按用户要求移除（阻塞信息集中在头部胶囊的下拉里）',
  )
  assert.ok(!client.includes('NeedsCard') && !client.includes('OverlayChip'), '死组件已删除（NeedsCard / OverlayChip）')
  assert.ok(!client.includes('line-through'), '完成项不再打横线')
  assert.ok(client.includes('需要你处理'), '阻塞要显著展示"需要你处理"')
  const host = readFileSync(new URL('../lib/gate.js', import.meta.url), 'utf8')
  assert.ok(host.includes("'/tariff-gate-tasks'"), '宿主路由前缀必须仍是 /tariff-gate-tasks')
  assert.ok(host.includes("'/goals'"), '宿主必须仍提供 /goals')
  assert.ok(host.includes("'/policy'"), '宿主必须提供 /policy（面板单选组写入策略）')
  assert.ok(!host.includes("'/probe'"), '宿主侧 /probe 探针路由已清理')
  console.log('ok 10 客户端半边契约：ModuleLoader + 四个槽位 + 与宿主一致的路由前缀')
}

// ── 11. 所有目标通用：没有【任务清单】时先提醒"分析→列任务→再执行" ──────────

{
  const h = makeHarness({ goal: { ...armedGoal }, answer: 'A：梭哈梭哈全部梭哈' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const first = await runPreStep(h.handlers['agent/pre-step'], { turn: 3, step: 1, messages: [humanMessage] })
  assert.equal(first.decision.kind, 'enter')
  const injected = first.decision.messages.filter((m) => String(m.content[0].text).includes('先列任务再执行'))
  assert.equal(injected.length, 1, '目标没有清单：放行时要追加"先列任务再执行"提醒')
  assert.ok(String(injected[0].content[0].text).includes('【任务清单】'), '提醒里要写清清单格式')
  assert.equal(injected[0].source.kind, 'tariff-gate', 'v4 生产者 kind 不能是 plugin')
  assert.equal(first.decision.messages[0], humanMessage, '用户原话仍原样保留')
  const second = await runPreStep(h.handlers['agent/pre-step'], { turn: 3, step: 2, messages: [humanMessage] })
  assert.equal(
    second.decision.messages.filter((m) => String(m.content[0].text).includes('先列任务再执行')).length,
    0,
    '同一回合只提醒一次',
  )
  console.log('ok 11a 目标没有清单：放行时提醒"先分析→列任务→再执行"（同回合只一次）')
}

{
  const h = makeHarness({
    goal: {
      ...armedGoal,
      objective: 'demo task\n\n【任务清单】\n- [ ] 1. 甲 — 验收：甲做好',
    },
    answer: 'A：梭哈梭哈全部梭哈',
  })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const { decision } = await runPreStep(h.handlers['agent/pre-step'], { turn: 3, step: 1, messages: [humanMessage] })
  const reminders = decision.messages.filter((m) => String(m.content[0].text).includes('先列任务再执行'))
  assert.equal(reminders.length, 0, '已有【任务清单】就不再插话（只保留用户原话 + 峰期放行指令）')
  assert.ok(decision.messages.some((m) => String(m.content[0].text).includes('峰期放行')), '选 A 仍应带峰期放行指令')
  console.log('ok 11b 目标已有【任务清单】：不再提醒（不打扰）')
}

{
  const h = makeHarness({ goal: { ...armedGoal }, answer: 'A：梭哈梭哈全部梭哈' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow(), planFirst: false })
  const { decision } = await runPreStep(h.handlers['agent/pre-step'], { turn: 3, step: 1, messages: [humanMessage] })
  const reminders = decision.messages.filter((m) => String(m.content[0].text).includes('先列任务再执行'))
  assert.equal(reminders.length, 0, 'planFirst=false 时完全不注入该提醒')
  console.log('ok 11c planFirst=false：完全关闭该提醒')
}

// ── 12. 阻塞要显眼：把"需要人做什么"（含确切命令/路径）解析并展示 ──────────────

{
  assert.equal(parseNeedsYou('没有这一段').length, 0)
  const parsed = parseNeedsYou([
    '目标正文',
    '',
    '【需要你做什么】',
    '- [x] 跑 SQL：D:/sql/fix-report.sql（期望：report 表多出 3 行）',
    '2. 重启桌面版（期望：新代码生效）',
    '执行 node scripts/migrate.mjs',
    '',
    '【任务清单】',
    '- [ ] 1. 甲',
  ].join('\n'))
  assert.equal(parsed.length, 3, '三条都要解析出来')
  assert.equal(parsed[0].done, true, '`- [x]` 解析成已完成（完成后保留作记录）')
  assert.ok(parsed[0].text.includes('D:/sql/fix-report.sql'), 'SQL 文件路径要原样保留')
  assert.equal(parsed[1].done, false, '普通行默认未完成')
  assert.equal(parsed[2].text, '执行 node scripts/migrate.mjs', '列表符号要被去掉')
  console.log('ok 12a 解析【需要你做什么】：路径/命令原样保留，遇到下一个段落停止')
}

{
  const h = makeHarness({
    goal: {
      ...armedGoal,
      phase: 'blocked',
      activation: 'disarmed',
      blockedReason: { code: 'needs-human', message: '缺数据库写权限' },
      objective: '目标正文\n\n【需要你做什么】\n- 跑 SQL：D:/sql/fix.sql\n- 重启桌面版',
    },
  })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const res = { statusCode: 0, headers: {}, setHeader() {}, end(body) { this.body = body } }
  await h.webServerRoutes[0].handler({ url: '/tariff-gate-tasks/goals', method: 'GET' }, res)
  const payload = JSON.parse(res.body)
  assert.equal(payload.goals[0].blocked.code, 'needs-human')
  assert.equal(payload.goals[0].blocked.message, '缺数据库写权限')
  assert.equal(payload.goals[0].needsYou.length, 2, 'needsYou 要进面板数据')
  assert.ok(payload.goals[0].badge.includes('需要人处理'), '阻塞标签要区别于闸门的峰期暂停')
  console.log('ok 12b 面板数据带 blocked + needsYou，标签区分"峰期暂停"与"需要人处理"')
}

{
  const h = makeHarness({
    goal: { ...armedGoal, phase: 'blocked', activation: 'disarmed', blockedReason: { code: 'needs-human', message: '缺权限' } },
    answer: 'A：梭哈梭哈全部梭哈',
  })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const { decision } = await runPreStep(h.handlers['agent/pre-step'], { turn: 4, step: 1, messages: [humanMessage] })
  const injected = decision.messages.filter((m) => String(m.content[0].text).includes('说清需要人做什么'))
  assert.equal(injected.length, 1, '阻塞且没写清 → 提醒补写【需要你做什么】')
  assert.ok(String(injected[0].content[0].text).includes('确切命令或文件路径'), '提醒要强调"确切命令/文件路径"')
  console.log('ok 12c 被阻塞且没写清：提醒补写【需要你做什么】（含确切命令/路径）')
}

{
  const h = makeHarness({
    goal: { ...armedGoal, phase: 'blocked', activation: 'disarmed', blockedReason: { code: BLOCK_CODE, message: '峰期自动暂停' } },
    answer: 'A：梭哈梭哈全部梭哈',
  })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const { decision } = await runPreStep(h.handlers['agent/pre-step'], { turn: 4, step: 1, messages: [humanMessage] })
  assert.equal(
    decision.messages.filter((m) => String(m.content[0].text).includes('说清需要人做什么')).length,
    0,
    '闸门的峰期暂停不需要人操作，不该提醒',
  )
  console.log('ok 12d 闸门自己的峰期暂停：不提醒"需要你做什么"（等谷期即可）')
}

// ── 13. 阻塞点"完成一个就更新一个"：已有待办但可能做完没勾 → 逐项对账 ──────────

{
  const h = makeHarness({
    goal: {
      ...armedGoal,
      phase: 'blocked',
      activation: 'disarmed',
      blockedReason: { code: 'needs-human', message: '缺权限' },
      objective: '目标正文\n\n【需要你做什么】\n- [ ] 跑 SQL：D:/sql/fix.sql\n- [x] 重启桌面版\n- [ ] 执行 node scripts/x.mjs',
    },
    answer: 'A：梭哈梭哈全部梭哈',
  })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const { decision } = await runPreStep(h.handlers['agent/pre-step'], { turn: 7, step: 1, messages: [humanMessage] })
  const injected = decision.messages.filter((m) => String(m.content[0].text).includes('逐项对账'))
  assert.equal(injected.length, 1, '有未勾选的人工项 → 注入"逐项对账"')
  const text = String(injected[0].content[0].text)
  assert.ok(text.includes('只改那一行'), '要写明"只改那一行"')
  assert.ok(text.includes('完成一项就更新一项'), '要写明"逐项、别等全部完成"')
  assert.ok(text.includes('跑 SQL：D:/sql/fix.sql'), '未完成项要列出来')
  assert.ok(!text.includes('重启桌面版'), '已勾选的项不该出现在待办清单里')
  console.log('ok 13a 阻塞且有未勾选项：注入"逐项对账"（只列未完成 + 逐项更新）')
}

{
  const h = makeHarness({
    goal: {
      ...armedGoal,
      phase: 'blocked',
      activation: 'disarmed',
      blockedReason: { code: 'needs-human', message: '缺权限' },
      objective: '目标正文\n\n【需要你做什么】\n- [x] 跑 SQL：D:/sql/fix.sql\n- [x] 重启桌面版',
    },
    answer: 'A：梭哈梭哈全部梭哈',
  })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const { decision } = await runPreStep(h.handlers['agent/pre-step'], { turn: 7, step: 1, messages: [humanMessage] })
  const extra = decision.messages.filter((m) => /对账|说清需要人做什么|先列任务/.test(String(m.content[0].text)))
  assert.equal(extra.length, 0, '人工项全部勾完就不再提醒（等模型解除阻塞即可）')
  console.log('ok 13b 人工项全部勾完：不再提醒（逐项更新到 0 就停）')
}

// ── 14. 并入指令不得截断 objective（截断会让模型照它 edit 时吃掉尾部）────────

{
  const tail = '尾部标记：这段必须原样出现在并入指令里（它位于 1500 字之后）'
  const longGoal = {
    ...armedGoal,
    phase: 'blocked',
    activation: 'disarmed',
    blockedReason: { code: BLOCK_CODE, message: '峰期自动暂停' },
    objective: '目标开头\n\n' + '填充内容。'.repeat(300) + '\n\n' + tail,
  }
  const h = makeHarness({ goal: longGoal, answer: 'B：观望一下，没有那种世俗的愿望' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const { decision } = await runPreStep(h.handlers['agent/pre-step'], { turn: 8, step: 1, messages: [humanMessage] })
  const merged = decision.messages.map((m) => String(m.content[0].text)).join('\n')
  assert.ok(merged.includes('并入'), '应该是"追加需求并入目标"的指令')
  assert.ok(merged.includes(tail), '并入指令必须带完整 objective（含 1500 字之后的尾部标记）')
  console.log('ok 14 并入指令不截断 objective：1500 字之后的尾部内容也在指令里（防内容被吃掉）')
}

// ── 12e. 闸门自己的峰期暂停：即使有未勾选人工项，也不触发"逐项对账"（那是等谷期的事）──

{
  const h = makeHarness({
    goal: {
      ...armedGoal,
      phase: 'blocked',
      activation: 'disarmed',
      blockedReason: { code: BLOCK_CODE, message: '峰期自动暂停' },
      objective: '目标\n\n【需要你做什么】\n- [ ] 跑 SQL：D:/sql/x.sql\n\n【任务清单】\n- [ ] 1. 甲 — 验收：乙',
    },
    answer: 'A：梭哈梭哈全部梭哈',
  })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const { decision } = await runPreStep(h.handlers['agent/pre-step'], { turn: 9, step: 1, messages: [humanMessage] })
  assert.equal(
    decision.messages.filter((m) => String(m.content[0].text).includes('逐项对账')).length,
    0,
    '闸门的峰期暂停不该触发"逐项对账"',
  )
  console.log('ok 12e 闸门峰期暂停 + 有未勾选人工项：不触发逐项对账（等谷期即可）')
}

// ── 15. 客户端半边"能否被加载并注册"（脚本化清理后最容易出的就是结构性损坏）──────

{
  const src = readFileSync(new URL('../client/panel.js', import.meta.url), 'utf8')
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: null }),
    Component: class {
      constructor(props) {
        this.props = props || {}
      }
      setState() {}
    },
  }
  const fakeRequire = (name) => {
    if (name === 'react') return fakeReact
    throw new Error('unexpected require: ' + name)
  }
  let mod = null
  const win = { __ModuleLoader__: { load: (m) => { mod = m } } }
  const run = new Function('window', 'require', 'document', 'fetch', 'getComputedStyle', src)
  run(
    win,
    fakeRequire,
    { addEventListener() {}, removeEventListener() {} },
    () => Promise.resolve({ json: () => Promise.resolve({}) }),
    () => ({ maxWidth: '', paddingLeft: '' }),
  )
  assert.ok(mod !== null, '客户端文件必须调用 window.__ModuleLoader__.load')
  assert.equal(mod.id, 'dsh-tariff-gate', '模块 id 必须与包名一致')
  const api = mod.factory(fakeRequire)
  assert.equal(typeof api.apply, 'function', 'factory 必须返回 apply')
  assert.equal(api.name, 'tariff-gate-panel', '模块名要稳定')

  const collected = []
  const ctx = {
    slots: {
      register: (opts, Component) => ({ opts, Component }),
      inject: (key, gen) => {
        const it = gen()
        let step = it.next()
        while (step.done !== true) {
          collected.push({ key, opts: step.value.opts, Component: step.value.Component })
          step = it.next()
        }
      },
    },
    get: () => null,
    effect: () => {},
    on: () => {},
  }
  api.apply(ctx)
  assert.equal(collected.length, 3, '必须注册三处（头部胶囊 / 左栏图标 / 主面板）')
  const names = collected.map((r) => r.opts.name + ':' + (r.opts.id !== undefined ? r.opts.id : r.opts.key)).sort()
  assert.deepEqual(
    names,
    ['conversation.session.header.actions:tariff-gate-progress', 'main:tariff-gate', 'sidebar.panellist:tariff-gate'],
    '槽位与 id 必须与约定完全一致',
  )
  collected.forEach((r) => assert.equal(typeof r.Component, 'function', '每个槽位都要接到组件'))
  console.log('ok 15 客户端半边可加载并注册：ModuleLoader + 三处槽位（脚本化清理后的结构完整性）')
}

// ── 16. 默认不再静默：不传 startupGraceMs（Config 默认 0）时，刚启动的峰期人类回合照样弹窗 ──

{
  const h = makeHarness({ goal: armedGoal, answer: 'A' })
  // 故意不传 startupGraceMs ⇒ 走 Config 默认值（0）
  applyGate(h.ctx, { valleyWindows: windowOppositeNow() })
  const { nextCalled } = await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 1, messages: [humanMessage] })
  assert.equal(nextCalled, true)
  assert.equal(h.userQuestions.asked, 1, '默认 startupGraceMs=0：启动后立刻就该弹 A/B/C')
  console.log('ok 16 默认不再静默（startupGraceMs=0）：重启后立刻发消息也弹窗')
}

// ── 17. "A 梭哈中途切回 B"的公共前置：defer 必须**立刻**阻塞正在跑的目标，并拦掉后续步骤 ──

{
  const h = makeHarness({ goal: armedGoal, answer: 'A' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const first = await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 1, messages: [humanMessage] })
  assert.equal(first.nextCalled, true, '选 A 后本步应放行')
  assert.equal(h.goalStates['session-test'].phase, 'active', '选 A 应恢复本会话目标')

  const value = await h.tools[0].execute({ action: 'defer' }, undefined)
  assert.equal(value.sessionPolicy, 'defer', 'defer 之后本会话策略必须是 defer（不能被残留的 pass 盖过）')
  assert.ok(String(value.summary).includes('观望到谷期'), '状态摘要应显示 defer')
  assert.equal(h.goalStates['session-test'].phase, 'blocked', 'defer 必须立刻阻塞正在跑的目标')
  assert.equal(h.goalStates['session-test'].blockedReason.code, BLOCK_CODE, '阻塞码应是闸门的峰期暂停')

  const blocked = await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 2, messages: [humanMessage] })
  // ★ 2026-10-13 修复：带人类文本的步骤**不能 reject**（宿主会丢弃整条消息）；
  // ★ 2026-10-29 加强：本会话已有目标时，不能只"确认收到"，必须**真正把新需求并入目标**。
  assert.equal(blocked.decision.kind, 'enter', 'defer 之后带人类文本的那一步必须先落地（否则消息被吞）')
  const mergeText = String(blocked.decision.messages.at(-1)?.content?.[0]?.text ?? '')
  assert.ok(mergeText.includes('追加需求并入'), '已有目标时要注入"并入目标"指令（不是只回一句"收到"）')
  assert.ok(mergeText.includes('update_goal'), '并入指令要明确让模型用 update_goal edit')
  assert.ok(mergeText.includes('保留'), '并入指令要要求保留旧内容/清单')

  // 模型没并 ⇒ 目标保持原样（轮末兜底由 5d4 组覆盖）；这里先把"模型真的并了"这条主路径走完：
  // 让模型 edit objective（模拟 update_goal），下一步应被拒、整轮结束。
  const state = h.goalStates['session-test']
  await h.goals.edit(
    { id: 'session-test' },
    { id: state.id, revision: state.revision },
    { objective: state.objective + '\n\n【追加需求 · 2026-10-29 12:00】\n帮我把报表线上化：先出需求文档，再出开发计划' },
  )
  const blocked2 = await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 3, messages: [humanMessage] })
  assert.equal(blocked2.decision.kind, 'reject', '并入完成后，同一回合的后续步骤必须被拦（整轮到此为止）')
  assert.equal(h.goalStates['session-test'].phase, 'blocked', '并入之后目标仍停在峰期（不被弄醒）')
  assert.ok(
    String(h.goalStates['session-test'].objective).includes('追加需求'),
    '并入的内容要真的进了 objective',
  )
  console.log('ok 17 A 中途切回 B（defer）：阻塞目标；带话那步先落地并**并入目标**（不是只确认），后续步骤被拦')
}

// ── 18. 方案 5：询问里的第四选项「加仓！激进加仓」= 本轮放行 ──

{
  const h = makeHarness({ goal: { ...armedGoal, activation: 'disarmed' }, answer: 'D' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const { nextCalled } = await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 1, messages: [humanMessage] })
  assert.equal(h.userQuestions.asked, 1, '峰期人类回合应弹询问')
  const options = h.userQuestions.requests[0].questions[0].options
  assert.equal(options.length, 5, '应该给出五个选项（A/B/C/D/E）')
  assert.equal(options[3].label, 'D：加仓！激进加仓', '第四项文案是用户指定的「加仓！激进加仓」')
  assert.ok(String(options[3].description).includes('自动转 B'), '第四项要说明"目标一结束自动转 B"')
  assert.equal(options[4].label, 'E：夜盘挂单，8点再梭哈', '第五项是「晚上 8 点再开工」的 E 选项')
  assert.ok(String(options[4].description).includes('20:00'), '第五项要说明"等到晚上 20:00 再开工"')
  assert.equal(nextCalled, true, '选 D 后本轮放行')
  console.log('ok 18 方案 5：第四选项「加仓！激进加仓」存在、描述写明自动转 B、选中后本轮放行')
}

// ── 19. 方案 5：目标一结束（完成 / 阻塞）就自动转 B（谷期再跑）──

{
  const h = makeHarness({ goal: { ...armedGoal, activation: 'disarmed' }, answer: 'D' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 1, messages: [humanMessage] })
  h.goalStates['session-test'].phase = 'complete' // 目标做完了
  const after = await runPreStep(h.handlers['agent/pre-step'], { turn: 2, step: 1, messages: [humanMessage] })
  // ★ 2026-10-13 修复：自动转 B 的同时，这一步带的人类文本必须先落地（否则被宿主丢弃）。
  // ★ 2026-12-14 修正：**已完成的目标不再并入**（已完结），应另立新目标。
  assert.equal(after.decision.kind, 'enter', '目标结束后自动转 B，但带话的那一步要先落地（不吞消息）')
  const afterText = String(after.decision.messages.at(-1)?.content?.[0]?.text ?? '')
  assert.ok(afterText.includes('另立目标'), '已完成目标：新需求要新建目标（不再并入旧目标）')
  assert.ok(afterText.includes('create_goal'), '要明确让模型 create_goal')
  assert.ok(!afterText.includes('追加需求并入'), '不能再给"并入"指令')
  // 模拟模型真建了新目标：下一步应被拒（交接收口、把新目标停到谷期）
  h.goals.create({ id: 'session-test' }, { objective: '新需求目标\n\n【任务清单】\n- [ ] 1. 做新需求 — 验收：ok' })
  assert.equal(
    (await runPreStep(h.handlers['agent/pre-step'], { turn: 2, step: 2, messages: [humanMessage] })).decision.kind,
    'reject',
    '新目标建立后同一回合的后续步骤仍被 hold',
  )
  const status = await h.tools[0].execute({ action: 'status' }, undefined)
  assert.equal(status.sessionPolicy, 'defer', '该会话策略应自动变成 defer（谷期再跑）')
  console.log('ok 19 方案 5：目标一结束就自动转 B（策略变 defer、消息仍落地、后续步骤被 hold）')
}

// ── 20. 方案 5 修正：D 会**恢复**被峰期暂停的目标；闸门自己的暂停不算"目标结束" ──

{
  const h = makeHarness({ goal: { ...armedGoal }, answer: 'D' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  assert.equal(h.goalStates['session-test'].phase, 'blocked', '峰期开局：目标应被闸门暂停')
  const first = await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 1, messages: [humanMessage] })
  assert.equal(first.nextCalled, true, '选 D 后本步放行')
  assert.equal(h.goalStates['session-test'].phase, 'active', 'D 必须把被暂停的目标恢复（与 A 一致）')
  const second = await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 2, messages: [humanMessage] })
  assert.equal(second.nextCalled, true, '目标还在跑 ⇒ 下一步不能被误判成"目标结束"而转 B')
  const autoRound = await runPreStep(h.handlers['agent/pre-step'], {
    turn: 1,
    step: 3,
    messages: [{ id: 'm-goal', role: 'user', content: [{ type: 'text', text: '继续目标' }], source: { kind: 'goal', goalId: 'g1', revision: 3, round: 1 } }],
  })
  assert.notEqual(autoRound.decision.kind, 'reject', 'D 期间"自动目标轮"也必须放行，否则自动执行是空话')
  h.goalStates['session-test'].phase = 'complete'
  const third = await runPreStep(h.handlers['agent/pre-step'], { turn: 2, step: 1, messages: [humanMessage] })
  assert.equal(third.decision.kind, 'enter', '目标真正做完后才转 B；带话的那一步先落地（不吞消息）')
  const thirdText = String(third.decision.messages.at(-1)?.content?.[0]?.text ?? '')
  assert.ok(thirdText.includes('另立目标'), '已完成目标：新需求要新建目标（不再并入旧目标）')
  assert.ok(!thirdText.includes('追加需求并入'), '不能再给"并入"指令')
  h.goals.create({ id: 'session-test' }, { objective: '新需求目标\n\n【任务清单】\n- [ ] 1. 做新需求 — 验收：ok' })
  assert.equal(
    (await runPreStep(h.handlers['agent/pre-step'], { turn: 2, step: 2, messages: [humanMessage] })).decision.kind,
    'reject',
    '新目标建立后同一回合的后续步骤仍被 hold',
  )
  const status = await h.tools[0].execute({ action: 'status' }, undefined)
  assert.equal(status.sessionPolicy, 'defer', '策略应变为 defer')
  console.log('ok 20 方案 5 修正：D 恢复被暂停的目标并继续跑；只有目标真正结束才转 B（且不吞消息）')
}

// ── 21. 方案 5 修正②：选 D 时"没有活跃目标" ⇒ 本轮必须**完整跑完**，下一轮才转 B ──
// （用户 2026-10-13 实际踩到：另一个对话目标已 complete ⇒ 选 D 后 12 秒就变成观望 B）

{
  const h = makeHarness({ goal: null, answer: 'D' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const s1 = await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 1, messages: [humanMessage] })
  assert.equal(s1.nextCalled, true, '选 D 后本步放行')
  const s2 = await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 2, messages: [humanMessage] })
  assert.equal(s2.nextCalled, true, '同一轮后续步骤也必须放行（不能跑一步就转 B）')
  const s3 = await runPreStep(h.handlers['agent/pre-step'], { turn: 2, step: 1, messages: [humanMessage] })
  assert.equal(s3.decision.kind, 'enter', '本轮完整跑完后才转 B；带话的那一步先落地（不吞消息）')
  assert.ok(
    String(s3.decision.messages.at(-1)?.content?.[0]?.text ?? '').includes('正在持住'),
    '落地时要注入"只回一句话、别干活"的指令',
  )
  const status = await h.tools[0].execute({ action: 'status' }, undefined)
  assert.equal(status.sessionPolicy, 'defer', '策略应变成 defer')
  console.log('ok 21 方案 5 修正②：选 D 时没有活跃目标 ⇒ 本轮完整跑完、下一轮转 B 且不吞消息')
}

// ── 22. ★ 2026-10-13 用户实测 bug：「峰期选 D/观望后，新打的一大段字发送瞬间就丢」 ──
// 复现的真实日志（session-9ddd4a8f turn 161/162）：
//   agent/inbox/spliced(inserted=用户消息) → turn/start → agent/inbox/spliced(removedCount=1)
//   → turn/end(reason=blocked)   ← 中间**没有 step/start**，消息被宿主丢弃。
// 根因：闸门对"被 hold 的会话"直接 `{kind:'reject'}`，而宿主的 reject 语义是丢弃这一步
// claim 到的全部消息（dsh-agent-loop: `if (decision.kind === 'reject') { turnEnds = {kind:'blocked'}; return false }`）。
// 修复：带人类文本的步骤先放行落地（注入"只回一句话、别干活"），后续步骤再拦。

{
  // 场景 A：选 D 且当时**没有活跃目标**（用户原文："我选了D打了一大段文字，已发送瞬间就丢失了"）
  const h = makeHarness({ goal: null, answer: 'D' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 1, messages: [humanMessage] })
  // 下一轮：用户又打了一大段字
  const longText = '这是一大段新需求：把 summary 页的「待核对」挪到单独页签，还要白底、四个表同框，另外再加导出按钮。'
  const drifted = await runPreStep(h.handlers['agent/pre-step'], {
    turn: 2,
    step: 1,
    messages: [{ id: 'm-long', role: 'user', content: [{ type: 'text', text: longText }], source: { kind: 'user' } }],
  })
  assert.equal(drifted.decision.kind, 'enter', '被 hold 的会话里，带人类文本的步骤绝不能被 reject（否则整条消息被吞）')
  assert.equal(drifted.decision.messages[0].content[0].text, longText, '用户原话必须原样保留进会话日志')
  const inject = String(drifted.decision.messages.at(-1)?.content?.[0]?.text ?? '')
  assert.ok(inject.includes('正在持住'), '要注入"正在持住"的一次性指令')
  assert.ok(inject.includes('不要调用任何工具'), '指令必须明确"别干活"（否则等于偷偷开工）')
  assert.equal(
    (await runPreStep(h.handlers['agent/pre-step'], { turn: 2, step: 2, messages: [humanMessage] })).decision.kind,
    'reject',
    '落地只放行这一步：同一回合的后续步骤照旧被拦',
  )
  console.log('ok 22a 峰期被 hold 后新发的一大段字：先落地（原话保留 + 别干活指令），后续步骤仍被拦')
}

{
  // 场景 B：目标处于"闸门暂停"状态、用户又发消息 —— 走同一个守卫，同样不吞
  const h = makeHarness({ goal: { ...ourBlockedGoal, phase: 'complete', activation: 'disarmed' }, answer: 'A' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  // 先用工具把会话设为 defer（等价于"选过 B 观望"）
  const value = await h.tools[0].execute({ action: 'defer' }, undefined)
  assert.equal(value.sessionPolicy, 'defer', '前置：会话策略应为 defer')
  const again = await runPreStep(h.handlers['agent/pre-step'], { turn: 2, step: 1, messages: [humanMessage] })
  assert.equal(again.decision.kind, 'enter', '观望(defer) 期间再发消息也不能被吞')
  assert.equal(again.decision.messages[0], humanMessage, '用户原话必须原样保留')
  const againText = String(again.decision.messages.at(-1)?.content?.[0]?.text ?? '')
  assert.ok(againText.includes('另立目标'), '观望(defer) + 已完成目标：新需求要新建目标')
  assert.ok(!againText.includes('追加需求并入'), '已完成目标不再并入')
  h.goals.create({ id: 'session-test' }, { objective: '新需求目标\n\n【任务清单】\n- [ ] 1. 做新需求 — 验收：ok' })
  assert.equal(
    (await runPreStep(h.handlers['agent/pre-step'], { turn: 2, step: 2, messages: [humanMessage] })).decision.kind,
    'reject',
    '新目标建立后同一回合的后续步骤仍被拦',
  )
  console.log('ok 22b 观望(defer) 期间再发消息：已完成目标 ⇒ 另立新目标，不吞不追加')
}

{
  // 场景 C：自动目标轮 + 刚被拒绝的步骤**不带**人类文本 ⇒ 行为不变（仍然静默 reject）
  const h = makeHarness({ goal: armedGoal, answer: 'A' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const goalMessage = {
    id: 'm-goal-2',
    role: 'user',
    content: [{ type: 'text', text: '继续目标' }],
    source: { kind: 'goal', goalId: 'g1', revision: 3, round: 1 },
  }
  const r = await runPreStep(h.handlers['agent/pre-step'], { turn: 3, step: 1, messages: [goalMessage] })
  assert.equal(r.decision.kind, 'reject', '目标轮的文本不算人类文本 ⇒ 仍然静默拦下（不会误当人话放行）')
  console.log('ok 22c 目标轮（goal 来源）不算人类文本：仍然静默拦下，行为不变')
}

// ── 23. 本会话策略：面板单选组 + /policy 路由（ask / pass / defer）────────────
// 用户需求（2026-10-27）：峰期先选 A 跑着，中途想把剩下的活留到谷期 —— 要一个按钮/单选组
// 能"重新触发门禁"。这里验证宿主侧三种策略的全部语义（面板 UI 走同一份 setSessionPolicy）。

{
  const h = makeHarness({ goal: { ...armedGoal }, answer: 'A' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const route = h.webServerRoutes[0]
  assert.ok(route, '面板路由应已注册')

  // 初始：/goals 带 policies（空对象 = 全部 ask）
  let got = await callRoute(route.handler, { url: '/tariff-gate-tasks/goals' })
  assert.equal(got.res.statusCode, 200)
  assert.deepEqual(got.json.policies, {}, '没有手动策略时 policies 为空（默认 ask）')

  // GET /policy 读当前策略
  got = await callRoute(route.handler, { url: '/tariff-gate-tasks/policy?session=session-test' })
  assert.equal(got.json.ok, true)
  assert.equal(got.json.policy, 'ask', '默认策略是 ask')

  // defer：立刻把正在跑的目标停成"峰期暂停"
  got = await callRoute(route.handler, {
    url: '/tariff-gate-tasks/policy',
    method: 'POST',
    body: { session: 'session-test', action: 'defer' },
  })
  assert.equal(got.res.statusCode, 200)
  assert.equal(got.json.policy, 'defer')
  assert.equal(h.goalStates['session-test'].phase, 'blocked', 'defer 必须立刻把目标停成峰期暂停')
  got = await callRoute(route.handler, { url: '/tariff-gate-tasks/goals' })
  assert.deepEqual(got.json.policies, { 'session-test': 'defer' }, '/goals 要带上会话策略')

  // defer 期间新消息带人类文本：仍然先落地（不吞）—— 与 22 组的保护一致
  const held = await runPreStep(h.handlers['agent/pre-step'], { turn: 2, step: 1, messages: [humanMessage] })
  assert.equal(held.decision.kind, 'enter', 'defer 后带话的那一步先落地，不能被吞')

  // pass：恢复目标 + 本会话不再询问
  got = await callRoute(route.handler, {
    url: '/tariff-gate-tasks/policy',
    method: 'POST',
    body: { session: 'session-test', action: 'pass' },
  })
  assert.equal(got.json.policy, 'pass')
  assert.equal(h.goalStates['session-test'].phase, 'active', 'pass 必须恢复被闸门暂停的目标')
  const passedStep = await runPreStep(h.handlers['agent/pre-step'], { turn: 3, step: 1, messages: [humanMessage] })
  assert.equal(passedStep.decision.kind, 'enter')
  assert.equal(h.userQuestions.asked, 0, 'pass 之后不再弹窗')

  // ask：重新触发门禁 ⇒ 下一步重新弹 A/B/C/D
  got = await callRoute(route.handler, {
    url: '/tariff-gate-tasks/policy',
    method: 'POST',
    body: { session: 'session-test', action: 'ask' },
  })
  assert.equal(got.json.policy, 'ask')
  const rearmed = await runPreStep(h.handlers['agent/pre-step'], { turn: 4, step: 1, messages: [humanMessage] })
  assert.equal(h.userQuestions.asked, 1, 'ask 之后下一步重新弹 A/B/C/D（这就是"重新触发门禁"）')
  assert.equal(rearmed.decision.kind, 'enter')

  // 非法 action / 未知会话 / 不支持的方法
  got = await callRoute(route.handler, {
    url: '/tariff-gate-tasks/policy',
    method: 'POST',
    body: { session: 'session-test', action: 'nope' },
  })
  assert.equal(got.res.statusCode, 400, '未知 action 应 400')
  got = await callRoute(route.handler, {
    url: '/tariff-gate-tasks/policy',
    method: 'POST',
    body: { session: 'session-ghost', action: 'defer' },
  })
  assert.equal(got.res.statusCode, 400, '未知会话应 400')
  got = await callRoute(route.handler, { url: '/tariff-gate-tasks/policy', method: 'PUT' })
  assert.equal(got.res.statusCode, 405, '不支持的 HTTP 方法应 405')
  console.log('ok 23 会话策略：/policy 支持 ask·pass·defer；defer 立刻停、pass 恢复、ask 重新弹窗')
}

// ── 24. 「尚未拆解」根治：标题变体也要能解析；已完成但没清单要说清；非闸门阻塞要提示 ──
// 用户 2026-10-28 报："为什么没有帮我拆解目标呢？" —— 实测根因：用户让模型"把已完成的标记完成"，
// 模型 update_goal 重写 objective 时把标题从 `【任务清单】` 改成了 `【已完成的清单项（据产物核对）】`，
// 旧解析器只认精确标题 ⇒ 解析成 0 条 ⇒ 面板显示"尚未拆解"；且目标已 complete、闸门不再提醒。

{
  const renamed = [
    '在 gecko/app 启动「Shopify 账单下载」项目',
    '',
    '【已完成的清单项（据产物/代码核对）】',
    '- [x] 1. 盘点入口 — 验收：有结论',
    '- [ ] 2. 补充测试 — 验收：测试全绿',
    '',
    '【原始需求拆解】',
    '- 这一段只是说明，不应当成清单',
  ].join('\n')
  const parsed = parseTaskChecklist(renamed)
  assert.equal(parsed.total, 2, '标题含「清单」的段落也必须被识别（模型改写标题后不再显示"尚未拆解"）')
  assert.equal(parsed.done, 1)
  assert.equal(parsed.current, '2. 补充测试 — 验收：测试全绿')

  const canonical = parseTaskChecklist('【任务清单】\n- [ ] 1. 甲 — 验收：甲')
  assert.equal(canonical.total, 1, '标准标题仍然可用')

  const mixed = parseTaskChecklist([
    '【任务清单】',
    '- [x] 1. 甲 — 验收：甲',
    '',
    '【需要你做什么】',
    '- [ ] 跑 SQL：D:\\x.sql（期望：多 3 行）',
  ].join('\n'))
  assert.equal(mixed.total, 1, '别的段落里的勾选项不能算进任务清单')
  console.log('ok 24a 清单解析容忍标题变体（含「清单」即可），且不会把"需要你做什么"混进来')
}

{
  const h = makeHarness({
    goal: { ...armedGoal, phase: 'blocked', activation: 'disarmed', blockedReason: { code: 'someone-else', message: '缺少权限' } },
    answer: 'A',
  })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowAroundNow(30) })
  const value = await h.tools[0].execute({ action: 'status' }, undefined)
  assert.ok(
    String(value.summary).includes('谷期不会自动恢复'),
    '非闸门阻塞（人/模型自己停的）必须在 status 里说清：谷期不会自动恢复，需要手动恢复',
  )
  console.log('ok 24b 非闸门阻塞：status 明确提示"谷期不会自动恢复"（回答"为什么谷期没自动跑"）')
}

{
  const client = readFileSync(new URL('../client/panel.js', import.meta.url), 'utf8')
  assert.ok(
    client.includes('已完成（没有留下任务清单）'),
    '目标已完成但没清单时要显示准确文案（不能再说"下一步会先分析并列出任务"）',
  )
  assert.ok(client.includes('谷期不会自动恢复'), '面板对非闸门阻塞要提示：谷期不会自动恢复，需手动恢复')
  console.log('ok 24c 面板文案：已完成无清单 / 非闸门阻塞 都有准确提示')
}

// ── 25. 防回归：插件文件绝不能带 UTF-8 BOM ─────────────────────────────────
// 2026-10-29 实测事故：用 Windows PowerShell 5.1 的 `Set-Content -Encoding utf8` 改文件会写成
// **UTF-8 with BOM**；插件管理器读 package.json 时 `JSON.parse` 不吞 BOM ⇒
//   error.diagnostic: "Unexpected token '﻿', \"﻿{\n  \"name\"... is not valid JSON"
// ⇒ bundle 被判 availability=missing、rows=[] ⇒ 宿主不加载、界面显示"未安装"。
// 所以这里把"所有文本文件无 BOM + package.json 可解析"钉成断言。

{
  const root = fileURLToPath(new URL('..', import.meta.url))
  const files = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue
      const full = join(dir, entry)
      const stat = statSync(full)
      if (stat.isDirectory()) walk(full)
      else if (/\.(js|mjs|json|md|yml|yaml)$/.test(entry)) files.push(full)
    }
  }
  walk(root)
  assert.ok(files.length >= 8, `应扫到插件的文本文件（实际 ${files.length}）`)
  const bomFiles = files.filter((file) => {
    const head = readFileSync(file)
    return head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf
  })
  assert.deepEqual(
    bomFiles,
    [],
    '任何文件都不能带 UTF-8 BOM —— 否则插件管理器 JSON.parse(package.json) 失败、bundle 被判 missing、界面显示"未安装"',
  )
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dsh-tariff-gate')
  assert.ok(typeof pkg.version === 'string' && pkg.version.length > 0, 'package.json 必须有 version')
  assert.equal(pkg.main, 'lib/index.js', 'package.json 的入口指向还得对')
  console.log(`ok 25 防回归：${files.length} 个插件文件均无 BOM，package.json 可被 JSON.parse`)
}

// ── 26. 「拆解」按钮：默认待拆解，点了才拆（只写清单、不干实际工作）────────────────
// 用户 2026-10-29 要求：不要自动假装拆解，做成按钮 —— 默认"待拆解"，主动点才按 objective 生成清单。

{
  const h = makeHarness({ goal: { ...armedGoal }, answer: 'A' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const route = h.webServerRoutes[0]

  // 排队：POST /decompose
  let got = await callRoute(route.handler, {
    url: '/tariff-gate-tasks/decompose',
    method: 'POST',
    body: { session: 'session-test' },
  })
  assert.equal(got.res.statusCode, 200)
  assert.equal(got.json.ok, true)
  assert.equal(got.json.pending, true, '拆解请求应排进 pending')

  got = await callRoute(route.handler, { url: '/tariff-gate-tasks/goals' })
  assert.ok(got.json.decomposePending.includes('session-test'), '/goals 要告诉面板"已排队"')

  got = await callRoute(route.handler, { url: '/tariff-gate-tasks/decompose?session=session-test' })
  assert.equal(got.json.pending, true, 'GET /decompose 能读排队状态')

  // 下一个步骤：放行并注入"只写清单"的指令（这一步即使峰期被 hold 也要能落地）
  const step = await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 1, messages: [] })
  assert.equal(step.decision.kind, 'enter', '点了拆解后要放行一步')
  const text = String(step.decision.messages.at(-1)?.content?.[0]?.text ?? '')
  assert.ok(text.includes('拆解目标'), '注入"拆解目标"指令')
  assert.ok(text.includes('【任务清单】'), '指令要说明清单格式')
  assert.ok(text.includes('g1'), '指令里要带目标 id，模型不必再查')

  got = await callRoute(route.handler, { url: '/tariff-gate-tasks/decompose?session=session-test' })
  assert.equal(got.json.pending, false, '落地一次后 pending 必须清掉（不会每步都放行）')

  // 非法会话 / 方法
  got = await callRoute(route.handler, {
    url: '/tariff-gate-tasks/decompose',
    method: 'POST',
    body: { session: 'ghost' },
  })
  assert.equal(got.res.statusCode, 400, '未知会话应 400')
  got = await callRoute(route.handler, { url: '/tariff-gate-tasks/decompose', method: 'PUT' })
  assert.equal(got.res.statusCode, 405, '不支持的方法应 405')
  console.log('ok 26a 拆解按钮：POST 排队 → 下一步只放行"写清单"一步 → pending 清掉；400/405 正确')
}

{
  // 被 hold（观望）时点拆解，也要能落地（否则用户永远拆不了）
  const h = makeHarness({ goal: { ...armedGoal }, answer: 'A' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  await h.tools[0].execute({ action: 'defer' }, undefined)
  await callRoute(h.webServerRoutes[0].handler, {
    url: '/tariff-gate-tasks/decompose',
    method: 'POST',
    body: { session: 'session-test' },
  })
  const step = await runPreStep(h.handlers['agent/pre-step'], { turn: 2, step: 1, messages: [humanMessage] })
  assert.equal(step.decision.kind, 'enter', '观望状态下点拆解也要放行一步')
  assert.ok(
    String(step.decision.messages.at(-1)?.content?.[0]?.text ?? '').includes('拆解目标'),
    '注入的应是拆解指令（不是"只确认收到"）',
  )
  console.log('ok 26b 观望/被 hold 状态下点拆解：仍然放行"只写清单"这一步')
}

// 已完成的目标也要能补拆解（2026-10-29 用户截图：目标已 complete、清单丢了、按钮却没显示）
{
  const h = makeHarness({ goal: { ...armedGoal, phase: 'complete', activation: 'disarmed' }, answer: 'A' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  await callRoute(h.webServerRoutes[0].handler, {
    url: '/tariff-gate-tasks/decompose',
    method: 'POST',
    body: { session: 'session-test' },
  })
  const step = await runPreStep(h.handlers['agent/pre-step'], { turn: 3, step: 1, messages: [humanMessage] })
  assert.equal(step.decision.kind, 'enter', '已完成目标点拆解也要放行一步')
  const text = String(step.decision.messages.at(-1)?.content?.[0]?.text ?? '')
  assert.ok(text.includes('拆解目标'), '注入拆解指令')
  assert.ok(text.includes('g1'), '已完成目标也要带 goal id（用 goalOf 而不是 goalModeOf）')
  console.log('ok 26d 已完成的目标也能补拆解：放行一步 + 指令带 goal id')
}

{
  const client = readFileSync(new URL('../client/panel.js', import.meta.url), 'utf8')
  assert.ok(client.includes("'/tariff-gate-tasks/decompose'"), '客户端必须调 /decompose')
  assert.ok(client.includes('function DecomposeButton'), '客户端要有「拆解」按钮组件')
  assert.ok(client.includes('拆解目标'), '按钮文案要有“拆解目标”')
  assert.ok(client.includes('默认'), '要提示“默认待拆解”的语义')
  assert.ok(!client.includes("goal.phase !== 'complete' && tasks.total === 0"), '已完成目标也要显示拆解按钮')
  console.log('ok 26c 面板：拆解按钮 + 默认待拆解提示 + 已完成也能补拆 + 与宿主一致的路由')
}

// ── 27. 已完成（complete）的目标 + 观望期间新消息：**另立新目标**，不追加 ──────────
// 2026-10-30 曾要求"已完成目标也并入"；2026-12-14 用户纠正：
// "已经完成的目标既然完结了，就应该是新加目标了，追加只在没完成的目标底下追加。"
{
  const h = makeHarness({ goal: { ...armedGoal, phase: 'complete', activation: 'disarmed' }, answer: 'A' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  await h.tools[0].execute({ action: 'defer' }, undefined)
  const step = await runPreStep(h.handlers['agent/pre-step'], { turn: 2, step: 1, messages: [humanMessage] })
  assert.equal(step.decision.kind, 'enter')
  const text = String(step.decision.messages.at(-1)?.content?.[0]?.text ?? '')
  assert.ok(text.includes('另立目标'), '已完成目标：新需求要新建目标（不追加）')
  assert.ok(text.includes('create_goal'), '要明确让模型 create_goal')
  assert.ok(text.includes('【任务清单】'), '新目标必须带任务清单')
  assert.ok(text.includes('g1'), '指令要指出旧目标 id（别往它里面追加）')
  assert.ok(!text.includes('追加需求并入'), '不能再给"并入"指令')

  // 模型没建 → 轮末兜底按原话**新建**目标（内容不丢），并立刻停到谷期
  await h.handlers['agent/turn-stopping']({ agent: { id: 'session-test' }, turn: 2, signal: undefined })
  const created = h.goalStates['session-test']
  assert.ok(String(created.objective).includes('帮我把报表线上化'), '轮末兜底必须把用户原话放进**新目标**')
  assert.notEqual(created.id, 'g1', '不能复用旧目标 id（应该是新目标）')
  assert.equal(created.phase, 'blocked', '新目标建立后立刻停到谷期')
  console.log('ok 27 已完成目标 + 观望期间新消息：另立新目标（不追加、不吞、停到谷期）')
}

// ── 28. 谷期提示：策略在谷期不生效（观望不会停），必须说清楚 ──────────────────
// 2026-10-30 用户实测：谷期点了「观望」以为会停，结果模型直接把活干完了 ——
// 谷期 pre-step 直接放行并清空 deferred，所以策略只在峰期生效。
{
  const client = readFileSync(new URL('../client/panel.js', import.meta.url), 'utf8')
  assert.ok(client.includes('谷期本来就继续跑'), '谷期时面板必须说明：闸门不拦，观望不会停下')
  assert.ok(client.includes('策略从下一峰期起才生效'), '谷期要点明策略的生效时机')
  assert.ok(client.includes('phase: snapshot.data ? snapshot.data.phase'), 'PolicySwitch 要拿到当前峰谷状态')
  console.log('ok 28 面板：谷期明确提示"观望不生效、策略峰期才生效"')
}

// ── 29. 观望 + 新对话（还没有目标）：要"目标交接"，不能只回"收到"────────────────
// 2026-10-30 用户实测：新对话里选了观望，面板显示"本会话还没有目标"、也没有拆解按钮，
// 发话后只收到"收到" —— 因为 deferred 在 askChoice 之前短路，跳过了"选 B 且无目标 ⇒ 交接"分支。
{
  const h = makeHarness({ goal: null, answer: 'A' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  await h.tools[0].execute({ action: 'defer' }, undefined)
  const step = await runPreStep(h.handlers['agent/pre-step'], { turn: 5, step: 1, messages: [humanMessage] })
  assert.equal(step.decision.kind, 'enter', '观望 + 无目标：要放行一步做目标交接（不能只确认）')
  const text = String(step.decision.messages.at(-1)?.content?.[0]?.text ?? '')
  assert.ok(text.includes('目标交接'), '注入的应是"目标交接"指令')
  assert.ok(text.includes('create_goal'), '要求模型建目标')
  assert.ok(text.includes('【任务清单】'), '建目标时必须带任务清单')

  // 模型没建 → 轮末兜底按原话建目标（内容不丢）
  await h.handlers['agent/turn-stopping']({ agent: { id: 'session-test' }, turn: 5, signal: undefined })
  const creates = h.goals.calls.filter((call) => call.op === 'create')
  assert.equal(creates.length, 1, '轮末兜底应按用户原话建目标')
  assert.ok(String(creates[0].objective).includes('报表线上化'), '兜底目标要含用户原话')
  console.log('ok 29 观望 + 新对话（无目标）：走目标交接（建目标并要求任务清单），不再只回"收到"')
}

// ── 30. 面板常驻 + 异常可见（2026-11-06 版本更新后"面板消失"的防御）──────────────
// 旧实现：没目标 + ask 时 HeaderChip 直接 return null；Guard 异常时也 return null ——
// 用户体感就是"面板不见了"，且没有任何线索。
{
  const client = readFileSync(new URL('../client/panel.js', import.meta.url), 'utf8')
  assert.ok(
    !client.includes("if (!goal && policy === 'ask') return null"),
    '会话头部胶囊必须常驻（没目标/ask 时也不能整个 return null）',
  )
  assert.ok(client.includes('📋 峰谷'), '胶囊至少要有兜底文案（📋 峰谷）')
  assert.ok(client.includes('⚠ 峰谷面板异常'), '渲染异常时要显示可见提示，而不是静默消失')
  console.log('ok 30 面板常驻 + 异常可见：不会再"凭空消失"')
}

// ── 31. 下拉必须 portal（桌面版 0.2.2 头部容器会裁剪浮层）────────────────────────
// 契约原文：conversation.session.header.actions … overflow is clipped and faded before the
// utilities, so overlays must portal。旧版直接 position:fixed 插入 ⇒ 下拉被裁掉（用户"被遮挡"）。
{
  const client = readFileSync(new URL('../client/panel.js', import.meta.url), 'utf8')
  assert.ok(client.includes('ReactDOM.createPortal'), '下拉必须通过 createPortal 挂到 body')
  assert.ok(client.includes('overlays must portal'), '代码里要写明这条契约依据')
  assert.ok(client.includes('? portal(h(') || client.includes('portal(h('), '下拉渲染处要套 portal()')
  assert.ok(
    client.includes('insideDropdown') && client.includes('dropdownRef.current.contains(event.target)'),
    '点外部关闭要同时排除"下拉内部"（portal 后下拉不在 rootRef 里）',
  )
  console.log('ok 31 下拉 portal：跨过头部的 overflow 裁剪，且点下拉内部不会误关闭')
}

// ── 32. 窄窗口下拉不越界（2026-11-06 用户反馈"太靠左、显示不全"）──────────────
// 旧实现：右对齐 + 固定 680 宽 ⇒ 窗口窄时左边被顶出屏幕（left = rect.right - 680 < 0）。
// 新实现：宽度 = min(680, 视口-16)，左边界钳制在 [8, 视口宽-宽-8]，用 left 定位。
{
  const client = readFileSync(new URL('../client/panel.js', import.meta.url), 'utf8')
  assert.ok(client.includes('left: anchor.left'), '下拉改用 left 定位（右对齐在窄窗口会溢出屏幕左侧）')
  assert.ok(client.includes('width: anchor.width'), '宽度由 place() 按视口算，不能写死 680')
  assert.ok(client.includes('window.innerWidth - width - margin'), '要有"右边界回退"钳制')
  assert.ok(client.includes('if (left < margin) left = margin'), '要有"左边界"钳制')
  assert.ok(!client.includes('right: anchor.right'), '不该再使用右对齐定位')
  console.log('ok 32 窄窗口下拉：宽度自适应 + 左右边界钳制，不再被顶出屏幕')
}

// ── 33. 已完成但清单没勾完：面板要说清楚 + /diag 能自证（2026-11-06）────────────
// 用户看到"目标已完成 / 清单 0/6"，问"到底完成没完成"；以及"峰期设的目标回峰期不更新"。
// 前者的真相是模型提前收工（没勾清单）；后者需要 /diag 看 phase/blocked/rounds 才能判断。
{
  const gate = readFileSync(new URL('../lib/gate.js', import.meta.url), 'utf8')
  const client = readFileSync(new URL('../client/panel.js', import.meta.url), 'utf8')
  assert.ok(gate.includes('inconsistent'), 'goalRows 要算出"已完成但清单未勾完"')
  assert.ok(gate.includes("rest === '/diag'"), '要有 /diag 诊断路由')
  assert.ok(gate.includes('清单不一致'), 'status 文本要点名清单不一致的目标')
  assert.ok(client.includes('清单还有 '), '下拉里要提示"已完成但还有 N 项没勾"')
  assert.ok(client.includes('已完成·清单缺 '), '胶囊文案要区分"已完成"与"已完成但清单缺"')
  console.log('ok 33 完成状态 vs 清单：面板显式提示 + /diag 可查（峰期暂停/恢复也能自证）')
}

// ── 34. 整页面板自己滚（任务一多看不到下面）──────────────────────────────────
// 2026-11-06 用户反馈："查看所有进度的地方，没有滚动条给我往下看任务"。
// 主区域 Panel 根节点必须自己当滚动容器（height:100% + overflowY:auto），否则被外壳裁掉。
{
  const client = readFileSync(new URL('../client/panel.js', import.meta.url), 'utf8')
  assert.ok(client.includes("overflowY: 'auto'"), '整页面板要自己滚动（overflowY auto）')
  assert.ok(client.includes("height: '100%'") && client.includes("maxHeight: '100%'"), '滚动容器要占满可用高度')
  assert.ok(client.includes('boxSizing:'), 'padding 不能撑破 100% 高度（box-sizing: border-box）')
  console.log('ok 34 整页面板：自己当滚动容器，任务再多也能往下滚')
}

// ── 35. 完成前先过清单：phase=complete 但清单未勾完 ⇒ 下一步打回核对（最多 2 次）──────
// 2026-11-06 用户拍板加硬规则：目标状态与清单是两份独立数据，complete 不检查清单，
// 会产出"已完成 / 0/N"。闸门在下一步注入核对指令，节流 2 次。
{
  const checklistObjective = [
    '目标：把报表线上化',
    '',
    '【任务清单】',
    '- [x] 1. 收集数据 — 验收：有 csv',
    '- [ ] 2. 写分析 — 验收：有 md',
    '- [ ] 3. 交付 — 验收：发给用户',
  ].join('\n')
  const h = makeHarness({
    goal: { ...armedGoal, phase: 'complete', activation: 'disarmed', objective: checklistObjective },
    answer: 'A',
  })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })

  const first = await runPreStep(h.handlers['agent/pre-step'], { turn: 2, step: 1, messages: [humanMessage] })
  assert.equal(first.decision.kind, 'enter', '完成但清单未勾：要放行一步做核对，而不是直接跑别的')
  const text1 = String(first.decision.messages.at(-1)?.content?.[0]?.text ?? '')
  assert.ok(text1.includes('完成前先过清单'), '注入"完成前先过清单"指令')
  assert.ok(text1.includes('写分析'), '指令里要列出未勾项')
  assert.ok(text1.includes('g1'), '指令要带 goal id')

  const second = await runPreStep(h.handlers['agent/pre-step'], { turn: 2, step: 2, messages: [humanMessage] })
  const text2 = String(second.decision.messages.at(-1)?.content?.[0]?.text ?? '')
  assert.ok(text2.includes('完成前先过清单'), '同一 revision 允许再打回一次（模型第一次可能没改）')

  const third = await runPreStep(h.handlers['agent/pre-step'], { turn: 2, step: 3, messages: [humanMessage] })
  const text3 = String(third.decision.messages.at(-1)?.content?.[0]?.text ?? '')
  assert.ok(!text3.includes('完成前先过清单'), '同一 revision 最多 2 次，不能无限注入')

  // 关掉开关就不注入
  const h2 = makeHarness({
    goal: { ...armedGoal, phase: 'complete', activation: 'disarmed', objective: checklistObjective },
    answer: 'A',
  })
  apply(h2.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow(), requireChecklistOnComplete: false })
  const off = await runPreStep(h2.handlers['agent/pre-step'], { turn: 2, step: 1, messages: [humanMessage] })
  const offText = String(off.decision.messages.at(-1)?.content?.[0]?.text ?? '')
  assert.ok(!offText.includes('完成前先过清单'), 'requireChecklistOnComplete:false 时不拦')
  console.log('ok 35 完成前先过清单：complete + 未勾项 ⇒ 打回核对（同 revision 最多 2 次，可配置关闭）')
}

// ── 36. 下拉/整页面板带「⟳ 刷新」按钮（不想等 5 秒轮询）──────────────────────
// 2026-11-06 用户要求："能不能在浮起里面加个刷新的按钮"。
{
  const client = readFileSync(new URL('../client/panel.js', import.meta.url), 'utf8')
  assert.ok(client.includes('⟳ 刷新'), '下拉里要有「⟳ 刷新」')
  const refreshUses = (client.match(/\.refresh\(\)/g) || []).length
  assert.ok(refreshUses >= 2, '下拉 + 整页面板都要能手动刷新（refresh()）')
  assert.ok(client.includes('updatedAt'), '要能显示"上次刷新时间"')
  console.log('ok 36 手动刷新：下拉与整页面板都有「⟳ 刷新 · 时间」')
}

// ── 37. 不许"假完成"：未做项不许 [x]、不许搬出清单（2026-11-06 实测踩坑）──────────
// 现场：rpa 会话 9→15 条时模型 11 秒内把 6 条新需求全勾成 [x]（写着"暂不实施"）；
// Gecko 会话把未做的新需求搬进【暂不实施】凑成 7/7。根因是旧指令允许"注明原因/移走近"操作。
{
  const gate = readFileSync(new URL('../lib/gate.js', import.meta.url), 'utf8')
  assert.ok(gate.includes('禁止'), '核对指令必须明确"禁止"某些做法')
  assert.ok(gate.includes('凑成全勾'), '要点名"移出清单凑全勾"这个坏做法')
  assert.ok(gate.includes('【暂不实施】'), '未做项允许登记到【暂不实施】但要保留 [ ]')

  // 解析：已勾项标题写着"暂不实施" ⇒ 疑似假完成
  const fakeTasks = parseTaskChecklist(
    ['【任务清单】', '- [x] 1. 真做完 — 验收：文件在', '- [x] 2. 循环页内联编辑 — 暂不实施：后续再做', '- [ ] 3. 还没做 — 验收：没验证'].join('\n'),
  )
  assert.equal(countFakeDone(fakeTasks), 1, '要识别"勾着却写着暂不实施"的条目')

  // 解析：【暂不实施】段落计入"搁置"，不算完成
  const deferredObjective = [
    '【任务清单】',
    '- [x] 1. 真做完 — 验收：文件在',
    '【暂不实施】',
    '- A. 调度计划页 — 待确认规则',
    '- B. 串行调度器 — 待 A 落地',
  ].join('\n')
  assert.equal(countDeferred(deferredObjective), 2, '【暂不实施】里的条目要单独数出来')
  const realTasks = parseTaskChecklist(deferredObjective)
  assert.equal(realTasks.total, 1, '【暂不实施】不应混进任务清单')
  console.log('ok 37 假完成的两种形态都可识别：【暂不实施】段落 + 勾着却写"暂不实施"')
}

// ── 38. 「🧾 核对清单」按钮：以用户消息唤醒会话（人类轮次才允许 update_goal edit）──────
// 2026-11-16 用户拍板：加按钮。宿主 dsh-tool-goal 的 hasDirectHumanInput 只认本轮里
// source.kind==='user' 的消息，所以按钮必须替人发一条"用户消息"，模型才改得动清单。
{
  const gate = readFileSync(new URL('../lib/gate.js', import.meta.url), 'utf8')
  const client = readFileSync(new URL('../client/panel.js', import.meta.url), 'utf8')
  assert.ok(gate.includes("rest === '/reconcile'"), '宿主要有 /reconcile 路由')
  assert.ok(gate.includes('reconcileRequestText'), '要有"核对清单"的用户消息文案')
  assert.ok(gate.includes("source: { kind: 'user' }"), '核对消息必须以 source.kind=user 投递')
  assert.ok(gate.includes('agent.followup('), '必须通过 agent.followup 唤醒会话')
  assert.ok(client.includes("'/tariff-gate-tasks/reconcile'"), '客户端要调 /reconcile')
  assert.ok(client.includes('🧾 核对清单'), '按钮文案要有「🧾 核对清单」')
  assert.ok(client.includes('function ReconcileButton'), '客户端要有 ReconcileButton 组件')
  console.log('ok 38 核对按钮：以用户消息唤醒会话（人类轮次），模型才能真改清单')
}

// ── 39. 闸门暂停时，策略区不能把"逐步询问"当焦点（2026-11-17 用户截图）──────────────
// 现象：胶囊 `⏸ 峰期已暂停（谷期自动继续）`，面板却显示 `当前：❓ 逐步询问`。
// 原因：阶段切换/重启会清空 sessionPolicies ⇒ policy 回到 ask，而目标 blocked 是持久的。
{
  const client = readFileSync(new URL('../client/panel.js', import.meta.url), 'utf8')
  assert.ok(client.includes('pausedByGate'), 'PolicySwitch 要接收"目标被闸门暂停"这个状态')
  assert.ok(client.includes('目标已被闸门暂停（峰期暂停）'), '要显示"已被闸门暂停、谷期自动继续"的说明')
  assert.ok(client.includes("'当前：⏸ 峰期已暂停（闸门）"), '当前状态行要改成"峰期已暂停"，不能是逐步询问')
  assert.ok(client.includes('pausedByGate: Boolean(goal && goal.ownedByGate)'), '要按 goal.ownedByGate 传参')
  console.log('ok 39 闸门暂停时：策略区显示"峰期已暂停"，不再误导为"逐步询问"')
}

// ── 40. 「不可执行项」合法出口（2026-11-18 stale goal ref）──────────────────────────
// 现场：清单某项要求"去改另一个目标 goal-958bca41"，但那个目标已失效 ⇒ update_goal 返回 stale goal ref，
// 该项永远勾不上；旧指令只允许"保持 [ ]"或"移入暂不实施"却被 1.8.15 禁止移出，于是模型被反复顶。
// 修法：显式给出"不可执行项"出口 —— 移入【暂不实施】+ 原因 + 证据，仍禁止 [x]；面板显示"搁置 N 条"。
{
  const gate = readFileSync(new URL('../lib/gate.js', import.meta.url), 'utf8')
  assert.ok(gate.includes('不可执行项'), '核对指令要包含「不可执行项」规范')
  assert.ok(gate.includes('stale goal ref'), '要举 stale goal ref 这个真实例子')
  assert.ok(gate.includes('原因 + 证据') || gate.includes('原因+证据'), '移入暂不实施必须要求原因+证据')
  assert.ok(gate.includes('禁止**标 `[x]`') || gate.includes('仍**禁止**标 `[x]`'), '不可执行项仍禁止标完成')
  assert.ok(gate.includes('搁置 N 条'), '要说明面板会显示搁置数')
  console.log('ok 40 不可执行项：可移入【暂不实施】+ 原因/证据（仍禁止 [x]），面板显示搁置数')
}

// ── 41. 核对消息不能带"过期快照"误导（2026-11-26）────────────────────────────
// 现场：点按钮时清单是 10 条未勾，等消息投递时早已全勾；消息里却写着"当前未勾 10 条"，
// 看起来像核对结论。修法：显式标注"点击时快照，可能过期，以 get_goal 为准"。
{
  const gate = readFileSync(new URL('../lib/gate.js', import.meta.url), 'utf8')
  assert.ok(gate.includes('点击按钮那一刻的快照'), '必须说明数字是点击时的快照')
  assert.ok(gate.includes('以 get_goal 的结果为准'), '必须要求先 get_goal 取最新状态')
  assert.ok(gate.includes('无需改动'), '清单已全勾时要能直接结束，不做修改')
  assert.ok(gate.includes('点击时快照'), '快照数字要标注为仅作参考')
  console.log('ok 41 核对消息带"快照可能过期"警示：以 get_goal 为准，已全勾就直接结束')
}

// ── 42. 假完成识别不能把"规则说明"误判成"没做"（2026-11-26 误报）─────────────
// 现场：某条已完成任务的标题写着"1.8.18：移入【暂不实施】+ 原因 + 证据（禁止 [x]）"，
// 那是描述规则；旧正则只要出现"暂不实施"就判假完成 ⇒ 误报。改成只认"关键字+冒号"的状态式写法。
{
  const describeRule = parseTaskChecklist(
    ['【任务清单】', '- [x] 1. 「不可执行项」合法出口 — 1.8.18：移入【暂不实施】+ 原因 + 证据（禁止 [x]、必须给证据）'].join('\n'),
  )
  assert.equal(countFakeDone(describeRule), 0, '描述规则里的"【暂不实施】"不是假完成')

  const realFake = parseTaskChecklist(
    ['【任务清单】', '- [x] 1. 循环页内联编辑 — 暂不实施：当前循环页可查看表格；内联编辑未做', '- [x] 2. 运行记录详情 — 部分完成：列表已显示，详情页未做'].join('\n'),
  )
  assert.equal(countFakeDone(realFake), 2, '"— 暂不实施：…" / "部分完成：…" 仍要识别为假完成')

  const mentionsNotDone = parseTaskChecklist(
    ['【任务清单】', '- [x] 1. 把未做项移出清单的检测逻辑补上 — 验收：单测覆盖'].join('\n'),
  )
  assert.equal(countFakeDone(mentionsNotDone), 0, '"未做项"出现在描述里不算假完成')
  console.log('ok 42 假完成识别：只认"关键字+冒号"的状态式写法，规则说明不再误报')
}

// ── 43. 周末 / 法定节假日 = 全天谷期（2026-12-05 用户反馈"没有生效"）──────────────
// 2027 年放假安排来源：国办发明电〔2026〕10号（gov.cn 202611/content_7085101.htm，2026-11-05 发布）。
{
  const resolvedCfg = Config({})
  assert.equal(resolvedCfg.weekendsAreValley, true, '周末默认全天谷期')
  assert.equal(resolvedCfg.holidayRanges.length, 7, '默认内置 2027 年 7 个放假区间')
  assert.equal(resolvedCfg.makeupWorkdays.length, 5, '默认内置 2027 年 5 个调休上班日')

  // 2027-12-04 是周六；2027-10-01 在国庆区间；2027-02-14 是调休上班的周日。
  const saturday = new Date(2027, 11, 4, 10, 0, 0)
  const nationalDay = new Date(2027, 9, 1, 10, 0, 0)
  const makeupSunday = new Date(2027, 1, 14, 10, 0, 0)
  assert.equal(fullDayValleyReason(saturday, resolvedCfg), 'weekend')
  assert.equal(fullDayValleyLabel('weekend'), '周末')
  assert.equal(fullDayValleyReason(nationalDay, resolvedCfg), 'holiday')
  assert.equal(fullDayValleyReason(makeupSunday, resolvedCfg), '', '调休上班日优先：按正常窗口判断')
  assert.equal(fullDayValleyReason(saturday, { weekendsAreValley: false, holidayRanges: resolvedCfg.holidayRanges, makeupWorkdays: resolvedCfg.makeupWorkdays }), '', '关掉周末全天谷期后按窗口判断')
  assert.equal(fullDayValleyReason(saturday, { ...resolvedCfg, makeupWorkdays: ['2027-12-04'] }), '', '调休上班日覆盖周末')
  assert.equal(fullDayValleyReason(new Date(2027, 11, 3, 10, 0, 0), resolvedCfg), '', '普通工作日不享受全天谷期')
  console.log('ok 43 周末/节假日全天谷期：内置 2027 放假区间 + 调休上班日覆盖')
}

// ── 44. 已 complete 的目标不能 resume（2026-12-14 b91c9bba 实况）────────────────────
// 现场：核对指令让模型"恢复为进行中"，模型 update_goal resume → 宿主报
// "cannot resume goal from phase complete; expected active or paused or blocked"，
// 模型只能把目标留在 complete、2 项挂 [ ]。指令必须改成"别 resume；要补做就 create_goal 新目标"。
{
  const gate = readFileSync(new URL('../lib/gate.js', import.meta.url), 'utf8')
  assert.ok(!gate.includes('恢复为进行中（update_goal action="resume"）'), '不能再叫模型从 complete 直接 resume')
  assert.ok(gate.includes('不能再 resume'), '指令要点明 complete 目标不可 resume（宿主拒绝）')
  assert.ok(gate.includes('create_goal'), '未勾完时：人类轮次应新建"补做剩余项"的新目标')
  assert.ok(gate.includes('不要尝试 resume'), '按钮消息也要提醒不要尝试 resume')
  console.log('ok 44 已 complete 目标不可 resume：指令改为"另建新目标补做剩余项"')
}

// ── 45. 峰期选 A 梭哈：注入「已放行」指令，压过旧提示词里的"非谷期暂停" ──────────
// 现场：session-12f4f905 10:27，老会话的 system 提示词还留着"非谷期一律停手、只回
// 「当前非谷期，暂停」"的旧规则；用户选了 A 梭哈、gate 放行后模型仍回复暂停。
{
  const h = makeHarness({ goal: null, answer: 'A：梭哈梭哈全部梭哈' })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  const passMsg = {
    id: 'm-pass',
    role: 'user',
    content: [{ type: 'text', text: '帮我把 docs 从 git 跟踪里移除' }],
    source: { kind: 'user' },
  }
  const { decision, nextCalled } = await runPreStep(h.handlers['agent/pre-step'], { turn: 9, step: 1, messages: [passMsg] })
  assert.equal(nextCalled, true, '选 A 梭哈：必须放行')
  assert.equal(decision.kind, 'enter')
  const last = decision.messages[decision.messages.length - 1]
  const txt = last.content[0].text
  assert.ok(txt.includes('峰谷闸门 · 峰期放行'), '选 A 后应追加「峰期放行」指令')
  assert.ok(txt.includes('不要因为当前是峰期而暂停'), '要明确要求不要按峰期暂停')
  assert.ok(txt.includes('以用户这次明确的选择为准'), '要告知旧提示词里的非谷期规则让位于用户的选择')
  assert.equal(h.goals.calls.filter((c) => c.op === 'block').length, 0, '梭哈不应阻塞目标')
  // 同一回合下一步：pass 生效，不再弹问
  const step2 = await runPreStep(h.handlers['agent/pre-step'], { turn: 9, step: 2, messages: [] })
  assert.equal(step2.nextCalled, true)
  assert.equal(h.userQuestions.asked, 1, '后续步骤不应再问 A/B/C/D')
  // 本会话 pass 策略下，新一轮带人消息也要注入放行指令
  const turn2 = await runPreStep(h.handlers['agent/pre-step'], { turn: 10, step: 1, messages: [passMsg] })
  assert.equal(turn2.nextCalled, true)
  assert.ok(
    turn2.decision.messages.some((m) => (m.content?.[0]?.text || '').includes('峰期放行')),
    'pass 策略下新的人类消息也应带「峰期放行」指令',
  )
  console.log('ok 45 峰期选 A 梭哈：注入「峰期放行」指令（压过旧的非谷期暂停规则）')
}

// ── 46. 选 E「夜盘挂单，8点再梭哈」：停到晚上 20:00 再开工 ────────────────────
{
  const RealDate = globalThis.Date
  let fakeNow = new RealDate(2026, 11, 25, 17, 0, 0, 0).getTime() // 2026-12-25 17:00 本地
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(fakeNow)
      else super(...args)
    }
    static now() { return fakeNow }
  }
  globalThis.Date = FakeDate
  try {
    const h = makeHarness({ goal: { ...armedGoal }, answer: 'E：夜盘挂单，8点再梭哈' })
    applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: ['12:00-14:00', '18:00-09:00'] })
    assert.equal(h.goalStates['session-test'].phase, 'blocked', '17:00 峰期：armed 目标先被暂停')
    const tick = h.intervals[0]
    assert.equal(typeof tick, 'function', '应捕获 tick 回调')
    // 峰期里用户发消息 → 弹 A~E → 选 E
    const step1 = await runPreStep(h.handlers['agent/pre-step'], { turn: 20, step: 1, messages: [humanMessage] })
    assert.equal(step1.nextCalled, true, '选 E 带人类文本：消息要落地（不吞）')
    let state = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'tariff-gate-state.json'), 'utf8'))
    const expected = new RealDate(2026, 11, 25, 20, 0, 0, 0).toISOString()
    assert.equal(state.sessionPolicies['session-test'], 'sleep', '选 E 后策略应为 sleep')
    assert.ok(JSON.stringify(state.sleepUntilSessions).includes(expected), 'sleepUntilSessions 应记录 20:00 唤醒时间')
    assert.equal(h.goalStates['session-test'].phase, 'blocked', '目标保持暂停')
    assert.ok(state.decisions.some((d) => d.event === 'sleep-until'), '应记录 sleep-until 决策')
    // 18:30 进谷期：E 会话不能提前恢复（必须等到 20:00）
    fakeNow = new RealDate(2026, 11, 25, 18, 30, 0, 0).getTime()
    tick()
    assert.equal(h.goalStates['session-test'].phase, 'blocked', '18:30 谷期到了也不能提前开工：要等 20:00')
    const step2 = await runPreStep(h.handlers['agent/pre-step'], { turn: 21, step: 1, messages: [] })
    assert.equal(step2.nextCalled, false, '20:00 前谷期也要停住')
    assert.deepEqual(step2.decision, { kind: 'reject' })
    // 20:00 到点：tick 自动恢复
    fakeNow = new RealDate(2026, 11, 25, 20, 0, 0, 0).getTime()
    tick()
    assert.equal(h.goalStates['session-test'].phase, 'active', '20:00 到点：tick 自动恢复本会话目标')
    state = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'tariff-gate-state.json'), 'utf8'))
    assert.equal(state.sleepUntilSessions.length, 0, '醒来后清掉 sleepUntil 记录')
    assert.ok(state.decisions.some((d) => d.event === 'sleep-wake'), '应记录 sleep-wake 决策')
    // 醒来后正常放行
    const step3 = await runPreStep(h.handlers['agent/pre-step'], { turn: 22, step: 1, messages: [] })
    assert.equal(step3.nextCalled, true, '20:00 后正常放行')
    // 只选首字母 E 也要能识别（describeChoice 支持 E）
    fakeNow = new RealDate(2026, 11, 25, 17, 0, 0, 0).getTime()
    const h2 = makeHarness({ goal: { ...armedGoal }, answer: 'E' })
    applyGate(h2.ctx, { startupGraceMs: 0, valleyWindows: ['12:00-14:00', '18:00-09:00'] })
    await runPreStep(h2.handlers['agent/pre-step'], { turn: 1, step: 1, messages: [humanMessage] })
    const state2 = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'tariff-gate-state.json'), 'utf8'))
    assert.equal(state2.sessionPolicies['session-test'], 'sleep', '只选首字母 E 也应识别为 sleep')
    console.log('ok 46 选 E 夜盘挂单：停到 20:00，谷期不提前恢复，到点自动开工')
  } finally {
    globalThis.Date = RealDate
  }
}

// ── 47. 选 E 后新建目标：拒绝前必须 block 成闸门归属；宿主的 prompt-rejected 也要认作闸门暂停 ──
{
  const RealDate = globalThis.Date
  let fakeNow = new RealDate(2026, 11, 25, 15, 30, 0, 0).getTime()
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(fakeNow)
      else super(...args)
    }
    static now() { return fakeNow }
  }
  globalThis.Date = FakeDate
  try {
    const completeGoal = { ...armedGoal, phase: 'complete', activation: 'disarmed' }
    const h = makeHarness({ goal: completeGoal, answer: 'E：夜盘挂单，8点再梭哈' })
    applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: ['12:00-14:00', '18:00-09:00'] })
    // 用户发消息 → 选 E → 旧目标已完成 → 走"另立新目标"交接
    const s1 = await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 1, messages: [humanMessage] })
    assert.equal(s1.nextCalled, true, '选 E + 已完成目标：先放行建新目标')
    // 模拟模型建了新目标（active + armed）
    h.goals.create({ id: 'session-test' }, { objective: '帮我推送上 git\n\n【任务清单】\n- [ ] 1. push — 验收：远端一致' })
    assert.equal(h.goalStates['session-test'].phase, 'active')
    // 下一步（建完目标后）必须把新目标 block 成闸门归属，再 reject
    const s2 = await runPreStep(h.handlers['agent/pre-step'], { turn: 1, step: 2, messages: [] })
    assert.equal(s2.nextCalled, false, '建完目标后这一步要被拦')
    assert.deepEqual(s2.decision, { kind: 'reject' })
    let st = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'tariff-gate-state.json'), 'utf8'))
    assert.equal(st.goals.find((g) => g.session === 'session-test').blocked.code, BLOCK_CODE, '新目标必须带闸门归属 code（不能留 active 给宿主写 prompt-rejected）')
    assert.ok(String(st.goals.find((g) => g.session === 'session-test').blocked.message).includes('20:00'), '阻塞文案说明等到 20:00')
    // 模拟宿主的目标轮：再次 pre-step 带 goal 来源 → 仍 reject，但 goal 保持闸门归属（不会被改成 prompt-rejected）
    const goalRoundMsg = { id: 'm-goal', role: 'user', content: [{ type: 'text', text: '<goal_round>继续</goal_round>' }], source: { kind: 'goal', round: 1, goalId: 'g-created', revision: 1 } }
    const s3 = await runPreStep(h.handlers['agent/pre-step'], { turn: 2, step: 1, messages: [goalRoundMsg] })
    assert.equal(s3.nextCalled, false, '目标轮在 20:00 前仍被拦')
    st = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'tariff-gate-state.json'), 'utf8'))
    const blockedRow = st.goals.find((g) => g.session === 'session-test')
    assert.equal(blockedRow.blocked.code, BLOCK_CODE, '目标轮被拒后 blockedReason 仍是闸门 code')
    assert.equal(blockedRow.ownedByGate, true)
    // 宿主已经把目标标成 prompt-rejected 时，也要认作闸门暂停，并且谷期能自动恢复
    const h2 = makeHarness({
      goal: { ...armedGoal, phase: 'blocked', activation: 'disarmed', blockedReason: { code: 'prompt-rejected', message: 'Goal round was rejected before entering its step.' } },
      answer: 'C',
    })
    fakeNow = new RealDate(2026, 11, 25, 15, 30, 0, 0).getTime()
    applyGate(h2.ctx, { startupGraceMs: 0, valleyWindows: ['12:00-14:00', '18:00-09:00'] })
    let st2 = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'tariff-gate-state.json'), 'utf8'))
    assert.equal(st2.goals.find((g) => g.session === 'session-test').ownedByGate, true, 'prompt-rejected + 宿主文案应认作闸门暂停')
    fakeNow = new RealDate(2026, 11, 25, 18, 30, 0, 0).getTime()
    h2.intervals[0]()
    assert.equal(h2.goalStates['session-test'].phase, 'active', '谷期到了：被 prompt-rejected 阻塞的目标也要自动恢复')
    console.log('ok 47 选 E 后新建目标：block 成闸门归属，宿主 prompt-rejected 也认作闸门暂停并可自动恢复')
  } finally {
    globalThis.Date = RealDate
  }
}

// ── 48. 兼容 DSH 0.4.x：宿主不提供 timer mixin（访问 ctx.interval 直接抛错）时仍能加载并轮询 ──
{
  const h = makeHarness({ goal: { ...armedGoal }, answer: 'A' })
  Object.defineProperty(h.ctx, 'interval', {
    configurable: true,
    get() { throw new Error('cannot get property "std:timer" without inject') },
  })
  applyGate(h.ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
  assert.equal(h.goals.calls.filter((c) => c.op === 'block').length, 1, 'ctx.interval 不可用时插件仍须 apply 并完成首次 tick（峰期暂停目标）')
  assert.equal(h.tools.length, 1, 'ctx.interval 不可用时仍须注册 tariff_gate 工具')
  const state = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'tariff-gate-state.json'), 'utf8'))
  assert.ok(state.lastTick && state.lastTick.phase === 'peak', '原生 setInterval 路径下首次 tick 已写状态文件')
  console.log('ok 48 兼容 0.4.x：ctx.interval 抛错（无 std:timer inject）时仍能加载、暂停目标、注册工具')
}

console.log('\n全部通过：77 项断言组')
