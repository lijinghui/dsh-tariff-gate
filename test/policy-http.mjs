/**
 * 真实 HTTP 集成测试：把插件注册的 prefix 路由挂到一个真的 node http server 上，
 * 用 fetch 走一遍 `/policy` 的 GET / POST（JSON body 走真实 req 流，而不是假 EventEmitter）。
 *
 * 为什么单独一个文件：smoke.mjs 用假 ctx 覆盖语义，但 `readJsonBody(req)` 依赖真实
 * IncomingMessage 的 data/end 事件 —— 这层只有在真服务器上才验证得到。不占端口冲突：
 * 监听 127.0.0.1:0（系统分配），跑完即关。
 *
 * 不需要 dsh 进程：`node test/policy-http.mjs`。
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

// 状态文件写到临时目录，绝不覆盖真实运行的 ~/.dsh/tariff-gate-state.json。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'tariff-gate-http-'))

const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`

/** 造一个"现在一定在峰期"的窗口：谷期窗口放在 12 小时之后。 */
function windowOppositeNow() {
  const now = new Date()
  const start = (now.getHours() * 60 + now.getMinutes() + 720) % 1440
  return [`${hhmm(start)}-${hhmm((start + 30) % 1440)}`]
}

const followed = []
const agents = [
  {
    id: 'session-http',
    followup(message) {
      followed.push(message)
    },
  },
]
const goalState = { id: 'g1', revision: 1, phase: 'active', activation: 'armed', roundsStarted: 0, objective: 'http probe' }
const goals = {
  get: () => ({ ...goalState }),
  block(agent, ref, reason) {
    goalState.phase = 'blocked'
    goalState.blockedReason = reason
    return { ...goalState }
  },
  resume() {
    goalState.phase = 'active'
    delete goalState.blockedReason
    return { ...goalState }
  },
  create: () => ({ ...goalState }),
  edit: () => { throw new Error('not used') },
}

const routes = []
const ctx = {
  get(service) {
    if (service === 'agents') {
      return { list: () => agents, get: (id) => agents.find((agent) => agent.id === id), currentInitiator: () => agents[0] }
    }
    if (service === 'goals') return goals
    if (service === 'userQuestions') return { ask: async () => ({ answers: [] }) }
    if (service === 'webServer') {
      return {
        register(definition) {
          routes.push(definition)
          return () => {}
        },
      }
    }
    return undefined
  },
  on: () => () => {},
  effect: (callback) => {
    callback()
    return () => {}
  },
  interval: () => () => {},
  timeout: () => new Promise(() => {}),
  tools: { register: () => () => {} },
}

apply(ctx, { startupGraceMs: 0, valleyWindows: windowOppositeNow() })
assert.equal(routes.length, 1, '应注册 1 条面板路由')

const server = http.createServer((req, res) => {
  void routes[0].handler(req, res)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

const get = async (path) => {
  const response = await fetch(base + path)
  return { status: response.status, json: await response.json() }
}
const post = async (path, body) => {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, json: await response.json() }
}

try {
  // 初始策略：ask
  let got = await get('/tariff-gate-tasks/policy?session=session-http')
  assert.equal(got.status, 200)
  assert.equal(got.json.ok, true)
  assert.equal(got.json.policy, 'ask', '默认策略必须是 ask')

  // defer：立刻 block 正在跑的目标（JSON body 走真实 req 流）
  got = await post('/tariff-gate-tasks/policy', { session: 'session-http', action: 'defer' })
  assert.equal(got.status, 200)
  assert.equal(got.json.policy, 'defer')
  assert.equal(goalState.phase, 'blocked', 'defer 必须立刻把目标停成峰期暂停')

  // /goals 带上会话策略
  got = await get('/tariff-gate-tasks/goals')
  assert.equal(got.status, 200)
  assert.deepEqual(got.json.policies, { 'session-http': 'defer' })

  // pass：恢复目标
  got = await post('/tariff-gate-tasks/policy', { session: 'session-http', action: 'pass' })
  assert.equal(got.status, 200)
  assert.equal(got.json.policy, 'pass')
  assert.equal(goalState.phase, 'active', 'pass 必须恢复被闸门暂停的目标')

  // ask：重新触发门禁
  got = await post('/tariff-gate-tasks/policy', { session: 'session-http', action: 'ask' })
  assert.equal(got.status, 200)
  assert.equal(got.json.policy, 'ask')

  // 拆解：POST 排队 / GET 读状态（JSON body 走真实 req 流）
  got = await post('/tariff-gate-tasks/decompose', { session: 'session-http' })
  assert.equal(got.status, 200)
  assert.equal(got.json.pending, true, '拆解请求应排队')
  got = await get('/tariff-gate-tasks/decompose?session=session-http')
  assert.equal(got.status, 200)
  assert.equal(got.json.pending, true, 'GET 应读到已排队')
  got = await post('/tariff-gate-tasks/decompose', { session: 'ghost' })
  assert.equal(got.status, 400, '拆解：未知会话应 400')

  // 诊断路由：一次拿到峰谷/目标/最近决策（回答"目标为什么不更新"用）
  got = await get('/tariff-gate-tasks/diag')
  assert.equal(got.status, 200, 'GET /diag 应 200')
  assert.ok(Array.isArray(got.json.goals), '/diag 必须带 goals 数组')
  assert.ok(Array.isArray(got.json.decisions), '/diag 必须带 decisions 数组')
  assert.equal(typeof got.json.phase, 'string', '/diag 必须带当前 phase')
  got = await post('/tariff-gate-tasks/diag', {})
  assert.equal(got.status, 405, '/diag 只允许 GET')

  // 一键核对清单：以「用户消息」唤醒会话（宿主的 update_goal(edit) 只认人类轮次）
  got = await post('/tariff-gate-tasks/reconcile', { session: 'session-http' })
  assert.equal(got.status, 200, 'POST /reconcile 应 200')
  assert.equal(got.json.queued, true, '应报告已排队唤醒')
  assert.equal(followed.length, 1, '应通过 agent.followup 投递一条消息')
  const reconcileMessage = followed[0]
  assert.equal(reconcileMessage.role, 'user', '核对消息必须是 user 角色')
  assert.equal(reconcileMessage.source.kind, 'user', '必须以 source.kind=user 投递，否则模型改不了清单')
  const reconcileText = String((reconcileMessage.content || []).map((block) => block.text || '').join(''))
  assert.ok(reconcileText.includes('清单核对'), '消息里要写出核对指令')
  got = await post('/tariff-gate-tasks/reconcile', { session: 'ghost' })
  assert.equal(got.status, 400, '核对：未知会话应 400')
  got = await get('/tariff-gate-tasks/reconcile?session=session-http')
  assert.equal(got.status, 405, '核对只允许 POST')

  // 未知 action / 未知会话 / 不支持的方法 / 未知子路径
  got = await post('/tariff-gate-tasks/policy', { session: 'session-http', action: 'nope' })
  assert.equal(got.status, 400, '未知 action 应 400')
  got = await post('/tariff-gate-tasks/policy', { session: 'ghost', action: 'defer' })
  assert.equal(got.status, 400, '未知会话应 400')
  const putResponse = await fetch(base + '/tariff-gate-tasks/policy', { method: 'PUT' })
  assert.equal(putResponse.status, 405, '不支持的 HTTP 方法应 405')
  got = await get('/tariff-gate-tasks/nope')
  assert.equal(got.status, 404, '未知子路径应 404')

  console.log('ok http 真实 HTTP 路由：/policy GET·POST（ask/pass/defer）+ /decompose 排队 + /goals policies，400/405/404 全通过')
} finally {
  server.close()
}
