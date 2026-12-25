/**
 * 峰谷闸门 · 客户端半边（进度面板）
 * ─────────────────────────────────
 * 宿主半边（lib/gate.js）把每个目标 objective 里的【任务清单】解析出来，通过
 * `GET /tariff-gate-tasks/goals` 暴露；这里把它渲染成看得见的面板。两处挂载：
 *
 *   1. `conversation.session.header.actions` —— 会话头部进度胶囊（官方「智能团队/创造模式」右边），点开是下拉清单；
 *   2. `sidebar.panellist` + keyed `main` —— 左栏图标 + 主区域整页面板（"真正的面板"，看全部会话）。
 *
 * 手写纯 JS，不经打包器：客户端半边的契约就是
 * `window.__ModuleLoader__.load({ id, factory: (require) => ({ name, inject, apply }) })`，
 * 其中 `require` 由宿主提供（react / react-dom/... 都在）。
 * 注册写法抄自 dsh-pet：
 *   ctx.slots.inject('<slotKey>', function* () { yield ctx.slots.register({ name, id, order, label }, Component) })
 *
 * 数据只读：只 GET 那个路由，不写任何东西；路由坏了就在面板里显示错误，不影响聊天。
 */
;(function () {
  window.__ModuleLoader__.load({
    id: 'dsh-tariff-gate',
    factory: function (require) {
      var React = require('react')
      var h = React.createElement
      var useState = React.useState
      var useEffect = React.useEffect
      var useRef = React.useRef

      // 2026-11-06（桌面版 0.2.2）：`conversation.session.header.actions` 的契约明确写着
      // "overflow is clipped and faded before the utilities, so overlays must portal" ——
      // 头部容器会裁剪，所以下拉必须 portal 到 body；旧版直插的 position:fixed 会被裁掉。
      var ReactDOM = null
      try {
        ReactDOM = require('react-dom')
      } catch (error) {
        ReactDOM = null
      }

      /** 有 react-dom 就 portal 到 body（绕开头部裁剪）；没有就原样返回，保证旧宿主也能活。 */
      function portal(node) {
        try {
          if (ReactDOM !== null && typeof ReactDOM.createPortal === 'function') {
            return ReactDOM.createPortal(node, document.body)
          }
        } catch (error) {
          /* portal 失败就退回普通渲染 */
        }
        return node
      }

      var ROUTE = '/tariff-gate-tasks/goals'
      var POLICY_ROUTE = '/tariff-gate-tasks/policy'
      var DECOMPOSE_ROUTE = '/tariff-gate-tasks/decompose'
      var RECONCILE_ROUTE = '/tariff-gate-tasks/reconcile'
      var POLL_MS = 5000

      function clockText() {
        try {
          return new Date().toLocaleTimeString('zh-CN', { hour12: false })
        } catch (error) {
          return ''
        }
      }

      /** 轮询宿主路由；失败只记录错误文案，绝不抛。返回 { data, error, updatedAt, refresh }。 */
      function useProgress() {
        var state = useState({ data: null, error: '', updatedAt: '' })
        var snapshot = state[0]
        var setSnapshot = state[1]
        var refreshRef = useRef(null)
        useEffect(function () {
          var alive = true
          var tick = function () {
            fetch(ROUTE, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
              .then(function (res) { return res.json() })
              .then(function (json) {
                if (alive) setSnapshot({ data: json, error: '', updatedAt: clockText() })
              })
              .catch(function (error) {
                if (alive) setSnapshot({ data: null, error: String(error && error.message ? error.message : error), updatedAt: clockText() })
              })
          }
          refreshRef.current = tick
          tick()
          var timer = setInterval(tick, POLL_MS)
          return function () {
            alive = false
            refreshRef.current = null
            clearInterval(timer)
          }
        }, [])
        return {
          data: snapshot.data,
          error: snapshot.error,
          refresh: function () {
            if (refreshRef.current) refreshRef.current()
          },
        }
      }

      var MUTED = { opacity: 0.65 }

      /** 四种会话策略：与宿主 setSessionPolicy 的 ask / pass / defer / sleep 一一对应。 */
      var POLICY_OPTIONS = [
        { value: 'ask', icon: '❓', label: '逐步询问', desc: '峰期每一步都弹 A/B/C/D（重新触发门禁）' },
        { value: 'pass', icon: '⚡', label: '梭哈放行', desc: '本会话在本次峰期窗口内不再询问' },
        { value: 'defer', icon: '⏸', label: '观望到谷期', desc: '立刻暂停正在跑的目标，谷期自动继续' },
        { value: 'sleep', icon: '🌙', label: '等到晚上8点', desc: '立刻暂停本会话，等到本地 20:00 再自动开工（夜盘挂单）' },
      ]

      /** 本会话当前策略；响应里没有这个会话就是 ask。 */
      function policyOf(data, sessionId) {
        var map = data && data.policies ? data.policies : {}
        var key = sessionId === undefined || sessionId === null ? '' : String(sessionId)
        return map[key] || 'ask'
      }

      function policyMeta(value) {
        for (var i = 0; i < POLICY_OPTIONS.length; i += 1) {
          if (POLICY_OPTIONS[i].value === value) return POLICY_OPTIONS[i]
        }
        return POLICY_OPTIONS[0]
      }

      /**
       * 本会话策略单选组（ask / pass / defer）。
       *
       * 点一下 → POST {POLICY_ROUTE} → 宿主立刻改策略：defer 会**马上**把正在跑的目标 block 成
       * "峰期暂停"（谷期自动恢复），ask 则会让下一步重新弹 A/B/C/D。成功后触发一次重新拉取。
       */
      function PolicySwitch(props) {
        var sessionId = props && props.sessionId
        var current = (props && props.current) || 'ask'
        var onDone = props && props.onDone
        // 谷期闸门本来就不拦（pre-step 谷期分支直接放行），策略要到峰期才生效。
        // 2026-10-30 用户实测：谷期点了「观望」以为会暂停，结果模型把活干完了 —— 所以这里必须说清楚。
        var valley = (props && props.phase) === 'valley'
        // 2026-11-17：目标已被闸门暂停（blocked + code=tariff-gate-peak）时，策略区不能再把
        // "逐步询问"当焦点 —— 用户截图里胶囊写着"峰期已暂停"，面板却显示"当前：❓ 逐步询问"，很矛盾。
        var pausedByGate = Boolean(props && props.pausedByGate)
        var busyState = useState(false)
        var busy = busyState[0]
        var setBusy = busyState[1]
        var errState = useState('')
        var err = errState[0]
        var setErr = errState[1]

        function choose(value) {
          if (busy || value === current || !sessionId) return
          setBusy(true)
          setErr('')
          fetch(POLICY_ROUTE, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ session: String(sessionId), action: value }),
          })
            .then(function (res) {
              return res.json().then(function (json) {
                if (!res.ok) throw new Error((json && json.error) || ('HTTP ' + res.status))
                return json
              })
            })
            .then(function () {
              setBusy(false)
              if (typeof onDone === 'function') onDone()
            })
            .catch(function (error) {
              setBusy(false)
              setErr(String(error && error.message ? error.message : error))
            })
        }

        var currentMeta = policyMeta(current)
        return h(
          'div',
          { style: { marginBottom: 10 } },
          h('div', { key: 't', style: { fontSize: 12, fontWeight: 600, marginBottom: 6 } }, '本会话峰期策略'),
          valley
            ? h(
                'div',
                { key: 'valley', style: { fontSize: 11.5, marginBottom: 6, color: '#d29922' } },
                '现在是谷期：闸门**不拦**（谷期本来就继续跑），所以点「观望」也不会停下 —— 策略从下一峰期起才生效（「🌙 等到晚上8点」例外：它会立刻停到 20:00）。',
              )
            : null,
          pausedByGate
            ? h(
                'div',
                { key: 'gatepause', style: { fontSize: 11.5, marginBottom: 6, color: '#3fb950' } },
                current === 'sleep'
                  ? '⏸ 目标已暂停（等到晚上 20:00）：到点会自动继续，无需你操作。下面四态只影响**未来峰期**的询问方式，不是当前状态。'
                  : '⏸ 目标已被闸门暂停（峰期暂停）：进入谷期会自动继续，无需你操作。下面四态只影响**未来峰期**的询问方式，不是当前状态。',
              )
            : null,
          h(
            'div',
            { key: 'opts', style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            POLICY_OPTIONS.map(function (option) {
              var active = option.value === current
              return h(
                'button',
                {
                  key: option.value,
                  type: 'button',
                  title: option.desc,
                  disabled: busy,
                  onClick: function () { choose(option.value) },
                  style: {
                    height: 28,
                    padding: '0 10px',
                    borderRadius: 14,
                    cursor: busy ? 'wait' : 'pointer',
                    border: '1px solid ' + (active ? 'rgba(88,166,255,0.85)' : 'rgba(127,127,127,0.35)'),
                    background: active ? 'rgba(88,166,255,0.18)' : 'transparent',
                    color: 'inherit',
                    fontSize: 12,
                    fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
                    opacity: busy ? 0.7 : 1,
                  },
                },
                (active ? '● ' : '○ ') + option.icon + ' ' + option.label,
              )
            }),
          ),
          h(
            'div',
            { key: 'cur', style: { fontSize: 11, marginTop: 5, opacity: 0.68 } },
            pausedByGate
              ? (current === 'sleep'
                ? '当前：⏸ 已暂停到 20:00 —— 到点自动继续；下面的「' + currentMeta.label + '」只对未来峰期生效。'
                : '当前：⏸ 峰期已暂停（闸门）—— 谷期自动继续；下面的「' + currentMeta.label + '」只对未来峰期生效。')
              : '当前：' + currentMeta.icon + ' ' + currentMeta.label + ' —— ' + currentMeta.desc,
          ),
          err ? h('div', { key: 'err', style: { fontSize: 11.5, marginTop: 5, color: '#f85149' } }, '切换失败：' + err) : null,
        )
      }

      /**
       * 「拆解」按钮：目标还没有【任务清单】时显示。
       *
       * 默认状态是"待拆解"；**只有人点了才会拆** —— 点了 POST {DECOMPOSE_ROUTE}，
       * 宿主记一个 pending，该会话下一个步骤只放行"按 objective 写【任务清单】"这一件事
       * （不执行任何实际工作）。已排队时按钮变灰显示"已排队"。
       */
      function DecomposeButton(props) {
        var sessionId = props && props.sessionId
        var pending = Boolean(props && props.pending)
        var onDone = props && props.onDone
        var busyState = useState(false)
        var busy = busyState[0]
        var setBusy = busyState[1]
        var errState = useState('')
        var err = errState[0]
        var setErr = errState[1]

        function request() {
          if (busy || pending || !sessionId) return
          setBusy(true)
          setErr('')
          fetch(DECOMPOSE_ROUTE, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ session: String(sessionId) }),
          })
            .then(function (res) {
              return res.json().then(function (json) {
                if (!res.ok) throw new Error((json && json.error) || ('HTTP ' + res.status))
                return json
              })
            })
            .then(function () {
              setBusy(false)
              if (typeof onDone === 'function') onDone()
            })
            .catch(function (error) {
              setBusy(false)
              setErr(String(error && error.message ? error.message : error))
            })
        }

        return h(
          'div',
          { style: { marginBottom: 10 } },
          h(
            'button',
            {
              type: 'button',
              disabled: busy || pending,
              title: '按当前 objective 分析并写出【任务清单】（只写清单，不执行任何实际工作）',
              onClick: request,
              style: {
                height: 28,
                padding: '0 12px',
                borderRadius: 14,
                cursor: busy || pending ? 'default' : 'pointer',
                border: '1px solid ' + (pending ? 'rgba(63,185,80,0.7)' : 'rgba(127,127,127,0.45)'),
                background: pending ? 'rgba(63,185,80,0.14)' : 'transparent',
                color: 'inherit',
                fontSize: 12,
                fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
                opacity: busy ? 0.7 : 1,
              },
            },
            pending ? '✓ 已排队拆解（下一步生效）' : busy ? '请求中…' : '✂ 拆解目标',
          ),
          h(
            'div',
            { key: 'hint', style: { fontSize: 11, marginTop: 5, opacity: 0.68 } },
            '默认「待拆解」：点一下才会按 objective 分析并写出【任务清单】；写完仍停在峰期，不会开工。',
          ),
          err ? h('div', { key: 'err', style: { fontSize: 11.5, marginTop: 5, color: '#f85149' } }, '拆解请求失败：' + err) : null,
        )
      }

      /**
       * 「🧾 核对清单」按钮（2026-11-16 用户要求）。
       *
       * 点击 → POST {RECONCILE_ROUTE}；宿主会**以一条用户消息**（source.kind='user'）唤醒该会话，
       * 因为宿主的 update_goal(edit) 只在"人类轮次"可用 —— 手动发一句话本来也能达到同样效果，
       * 这个按钮只是把你那句话替你发出去。
       */
      function ReconcileButton(props) {
        var sessionId = props && props.sessionId
        var onDone = props && props.onDone
        var busyState = useState(false)
        var busy = busyState[0]
        var setBusy = busyState[1]
        var doneState = useState(false)
        var sent = doneState[0]
        var setSent = doneState[1]
        var errState = useState('')
        var err = errState[0]
        var setErr = errState[1]

        function request() {
          if (busy || !sessionId) return
          setBusy(true)
          setErr('')
          fetch(RECONCILE_ROUTE, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ session: String(sessionId) }),
          })
            .then(function (res) {
              return res.json().then(function (json) {
                if (!res.ok) throw new Error((json && json.error) || ('HTTP ' + res.status))
                return json
              })
            })
            .then(function () {
              setBusy(false)
              setSent(true)
              if (typeof onDone === 'function') onDone()
            })
            .catch(function (error) {
              setBusy(false)
              setErr(String(error && error.message ? error.message : error))
            })
        }

        return h(
          'div',
          { style: { marginBottom: 10 } },
          h(
            'button',
            {
              type: 'button',
              disabled: busy,
              title: '以一条「用户消息」请模型立刻核对清单（因此它能改清单勾选）',
              onClick: request,
              style: {
                height: 28,
                padding: '0 12px',
                borderRadius: 14,
                cursor: busy ? 'default' : 'pointer',
                border: '1px solid rgba(127,127,127,0.45)',
                background: 'transparent',
                color: 'inherit',
                fontSize: 12,
                fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
                opacity: busy ? 0.7 : 1,
              },
            },
            busy ? '发送中…' : sent ? '🧾 已发送核对请求' : '🧾 核对清单',
          ),
          h(
            'div',
            { key: 'hint', style: { fontSize: 11, marginTop: 5, opacity: 0.68 } },
            '点击 = 替你说一句「按清单如实核对」；宿主只在人类轮次允许改清单，所以按钮用「用户消息」唤醒会话。',
          ),
          err ? h('div', { key: 'err', style: { fontSize: 11.5, marginTop: 5, color: '#f85149' } }, '核对请求失败：' + err) : null,
        )
      }

      function bar(total, done) {
        var pct = total === 0 ? 0 : Math.round((done / total) * 100)
        return h(
          'div',
          { style: { height: 6, background: 'rgba(127,127,127,0.25)', borderRadius: 3, overflow: 'hidden', marginTop: 6 } },
          h('div', { style: { width: pct + '%', height: '100%', background: done === total ? '#3fb950' : '#d29922' } }),
        )
      }

      /** 把 `1. 标题 — 验收：明细` 拆成 { num, title, detail }：标题一行，明细（验收口径）换行。 */
      function splitItem(text) {
        var raw = String(text || '').trim()
        var numbered = /^(\d+)[.)]\s*(.*)$/.exec(raw)
        var num = numbered === null ? '' : numbered[1]
        var body = numbered === null ? raw : numbered[2]
        var dash = /\s+[—–-]\s+/.exec(body)
        if (dash === null) return { num: num, title: body, detail: '' }
        var at = body.indexOf(dash[0])
        return {
          num: num,
          title: body.slice(0, at).trim(),
          detail: body.slice(at + dash[0].length).trim(),
        }
      }

      /**
       * 一条任务：
       * · 前面一个状态符号（`✓` 完成 / `▶` 进行中 / `○` 待办）—— 完成**不打横线**；
       * · 第一行是**任务标题**；
       * · 第二行是**明细**（如 `验收：…`），小一点、淡一点；
       * · 任务之间画一条分割线。
       */
      function itemRow(item, index, currentTitle) {
        var parts = splitItem(item.title)
        var isCurrent = !item.done && currentTitle && String(item.title) === String(currentTitle)
        var mark = item.done ? '✓' : isCurrent ? '▶' : '○'
        var markColor = item.done ? '#3fb950' : isCurrent ? '#d29922' : 'inherit'
        var children = [
          h(
            'div',
            { key: 't', style: { display: 'flex', alignItems: 'baseline', gap: 6 } },
            h('span', { style: { flexShrink: 0, width: 14, textAlign: 'center', color: markColor, opacity: item.done || isCurrent ? 1 : 0.55 } }, mark),
            h(
              'span',
              { style: { fontWeight: isCurrent ? 600 : 400, opacity: item.done ? 0.62 : 1 } },
              (parts.num ? parts.num + '. ' : '') + parts.title,
            ),
          ),
        ]
        if (parts.detail) {
          children.push(
            h('div', { key: 'd', style: { marginLeft: 20, marginTop: 2, fontSize: 11.5, opacity: 0.62, lineHeight: 1.45 } }, parts.detail),
          )
        }
        return h(
          'div',
          { key: index, style: { padding: '7px 0', borderTop: index === 0 ? 'none' : '1px solid rgba(127,127,127,0.18)' } },
          children,
        )
      }

      /** 人工项进度摘要（如 `🙋 人工 1/3`）；没有人工项就不显示。 */
      function needsSummary(goal) {
        var needs = goal && goal.needsYou ? goal.needsYou : []
        if (needs.length === 0) return ''
        var done = needs.filter(function (n) { return n && n.done }).length
        return '🙋 人工 ' + done + '/' + needs.length
      }

      /**
       * 「需要你做什么」清单：每条一行、等宽字体（命令与路径可照抄），条与条之间有分割线。
       * 未完成 `○`，已完成 `✓`（变淡、**不打横线**）—— 完成的项会从卡片里移走、作为记录留在进度中。
       */
      function needsList(items) {
        if (!items || items.length === 0) return null
        return h(
          'div',
          { style: { marginTop: 6 } },
          h('div', { style: { fontSize: 12, fontWeight: 600 } }, '需要你做什么：'),
          h(
            'div',
            { style: { margin: '4px 0 0', fontSize: 12 } },
            items.map(function (item, index) {
              var done = Boolean(item && item.done)
              var text = item && typeof item === 'object' ? item.text : String(item)
              return h(
                'div',
                {
                  key: index,
                  style: {
                    padding: '6px 0',
                    borderTop: index === 0 ? 'none' : '1px solid rgba(127,127,127,0.18)',
                    fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
                    opacity: done ? 0.6 : 1,
                  },
                },
                h('span', { style: { marginRight: 6, color: done ? '#3fb950' : 'inherit' } }, done ? '✓' : '○'),
                text,
              )
            }),
          ),
        )
      }

      /** 是否闸门（或宿主 goal-round-driver 代替闸门写入的 prompt-rejected）暂停的目标。 */
      function isGateGoalBlocked(goal) {
        if (!goal || goal.phase !== 'blocked') return false
        if (goal.ownedByGate === true) return true
        var info = goal.blocked || {}
        return info.code === 'tariff-gate-peak' || (info.code === 'prompt-rejected' && info.message === 'Goal round was rejected before entering its step.')
      }

      /** 阻塞横幅：闸门的峰期暂停（无需人操作）与"卡在人身上"要区分开。 */
      function blockedBanner(goal) {
        var isBlocked = goal && goal.phase === 'blocked'
        if (!isBlocked) return null
        var info = goal.blocked || {}
        var gateBlock = isGateGoalBlocked(goal)
        var sleepHold = gateBlock && String(info.message || '').indexOf('20:00') >= 0
        var accent = gateBlock ? '#d29922' : '#f85149'
        return h(
          'div',
          {
            style: {
              marginBottom: 8,
              padding: '8px 10px',
              borderRadius: 8,
              borderLeft: '4px solid ' + accent,
              background: gateBlock ? 'rgba(210,153,34,0.12)' : 'rgba(248,81,73,0.12)',
            },
          },
          h(
            'div',
            { style: { fontWeight: 700, fontSize: 12.5 } },
            gateBlock
              ? (sleepHold ? '⏸ 已暂停到 20:00（到点自动继续，无需你操作）' : '⏸ 峰期已暂停（谷期自动继续，无需你操作）')
              : '⛔ 已阻塞 —— 需要你处理',
          ),
          info.message ? h('div', { style: { fontSize: 12, marginTop: 4, ...MUTED } }, '原因：' + info.message) : null,
          gateBlock
            ? null
            : h(
                'div',
                { style: { fontSize: 11.5, marginTop: 4, ...MUTED } },
                '这不是闸门的峰期暂停：谷期不会自动恢复 —— 在目标里点恢复，或在本会话说一句「继续」。',
              ),
          needsList(goal.needsYou),
        )
      }

      /** 阶段的中文标签（面板里不该出现 complete 这种英文枚举）。 */
      function phaseLabelOf(goal) {
        if (!goal) return ''
        if (goal.phase === 'complete') return '已完成'
        if (goal.phase === 'active') return '谷期运行中'
        if (goal.phase === 'blocked') {
          var info = goal.blocked || {}
          if (isGateGoalBlocked(goal)) return String(info.message || '').indexOf('20:00') >= 0 ? '已暂停到 20:00（闸门）' : '峰期已暂停（闸门）'
          return '已阻塞（需要人处理）'
        }
        return goal.badge || String(goal.phase || '')
      }

      function goalCard(goal, index, policies) {
        var tasks = goal.tasks || { total: 0, done: 0, remaining: 0, current: '', items: [] }
        var policy = policies && goal && goal.session ? policies[String(goal.session)] || 'ask' : 'ask'
        var policyBadge = policy === 'ask' ? null : policyMeta(policy)
        var rows = []
        var banner = blockedBanner(goal)
        if (banner) rows.push(h('div', { key: 'blocked' }, banner))
        rows.push(
          h(
            'div',
            { key: 'head', style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' } },
            h('strong', { style: { fontSize: 13 } }, goal.title || String(goal.session || '').slice(0, 8)),
            h(
              'span',
              { style: { fontSize: 12, ...MUTED } },
              tasks.total === 0
                ? (goal.phase === 'complete' ? '已完成（没有留下任务清单）' : '尚未拆解（下一步会先分析并列出任务）')
                : tasks.done + '/' + tasks.total + '（剩 ' + tasks.remaining + '）',
            ),
            needsSummary(goal) ? h('span', { style: { fontSize: 11, ...MUTED } }, needsSummary(goal)) : null,
            policyBadge
              ? h(
                  'span',
                  {
                    key: 'policy',
                    style: {
                      fontSize: 11,
                      padding: '1px 7px',
                      borderRadius: 9,
                      border: '1px solid rgba(88,166,255,0.5)',
                      background: 'rgba(88,166,255,0.12)',
                    },
                  },
                  policyBadge.icon + ' ' + policyBadge.label,
                )
              : null,
            h('span', { style: { marginLeft: 'auto', fontSize: 11, ...MUTED } }, phaseLabelOf(goal)),
          ),
        )
        if (tasks.total > 0) rows.push(h('div', { key: 'bar' }, bar(tasks.total, tasks.done)))
        // 2026-11-06：目标标成"已完成"但清单还有没勾的项 —— 必须点名，否则用户不知道"到底完成没完成"。
        if (goal.phase === 'complete' && tasks.remaining > 0) {
          rows.push(
            h(
              'div',
              { key: 'inconsistent', style: { marginTop: 8, fontSize: 12, color: '#d29922' } },
              '⚠ 目标已标「完成」，但清单还有 ' + tasks.remaining + ' 项没勾 —— 这是模型提前收工，不是清单没生效。'
                + '想真正做完：在会话里说「继续做剩下 ' + tasks.remaining + ' 项」。',
            ),
          )
        }
        // 更隐蔽的假完成：勾着 [x]、标题却写着"暂不实施/未做"。
        if (goal.fakeDone > 0) {
          rows.push(
            h(
              'div',
              { key: 'fakedone', style: { marginTop: 8, fontSize: 12, color: '#f85149' } },
              '⛔ 假完成：有 ' + goal.fakeDone + ' 条被勾成 [x]，但标题写着"暂不实施 / 未做 / 待后续" —— 那些其实没做。',
            ),
          )
        }
        // 被搬进【暂不实施】的条目：不计入完成，但要让人看见。
        if (goal.deferred > 0) {
          rows.push(
            h(
              'div',
              { key: 'deferred', style: { marginTop: 6, fontSize: 12, ...MUTED } },
              '另有 ' + goal.deferred + ' 条被移到【暂不实施 / 后续待办】，不计进入度条。',
            ),
          )
        }
        if (tasks.current) rows.push(h('div', { key: 'cur', style: { marginTop: 8, fontSize: 12 } }, '进行中：' + tasks.current))
        if (tasks.items && tasks.items.length > 0) {
          rows.push(
            h(
              'div',
              { key: 'items', style: { marginTop: 8, fontSize: 12.5 } },
              tasks.items.map(function (item, i) {
                return itemRow(item, i, tasks.current)
              }),
            ),
          )
        }
        return h(
          'div',
          {
            key: index,
            style: { border: '1px solid rgba(127,127,127,0.25)', borderRadius: 10, padding: '10px 12px', marginBottom: 10 },
          },
          rows,
        )
      }

      function board(data, error, sessionId) {
        if (error) return h('div', { style: { fontSize: 12, color: '#d29922' } }, '读不到进度：' + error)
        if (!data) return h('div', { style: { fontSize: 12, ...MUTED } }, '加载中…')
        var all = data.goals || []
        // 传了 sessionId 就只看这个会话（浮层是会话级的；面板不传则看全部）
        var goals = sessionId === undefined || sessionId === null || sessionId === ''
          ? all
          : all.filter(function (goal) { return String(goal.session) === String(sessionId) })
        var withTasks = goals.filter(function (goal) {
          return goal.tasks && goal.tasks.total > 0
        })
        var done = withTasks.reduce(function (sum, goal) { return sum + goal.tasks.done }, 0)
        var total = withTasks.reduce(function (sum, goal) { return sum + goal.tasks.total }, 0)
        var out = []
        out.push(
          h(
            'div',
            { key: 'meta', style: { fontSize: 12, marginBottom: 10, ...MUTED } },
            (data.phaseLabel || data.phase || '') + '　·　下一切换点 ' + (data.nextBoundary || '—') + '　·　合计 ' + done + '/' + total + (goals.length > withTasks.length ? '　·　' + (goals.length - withTasks.length) + ' 个待拆解' : ''),
          ),
        )
        if (goals.length === 0) {
          out.push(h('div', { key: 'empty', style: { fontSize: 12, ...MUTED } }, '当前没有任何目标'))
        }
        var policies = data.policies || {}
        goals.forEach(function (goal, index) {
          out.push(goalCard(goal, index, policies))
        })
        return h('div', null, out)
      }

      /** 主区域整页面板（左栏 ⏱ 那个）：全部会话的看板。 */
      function Panel() {
        var snapshot = useProgress()
        return h(
          'div',
          {
            style: {
              // 2026-11-06：主区域不滚，任务一多就看不到下面（用户反馈"没有滚动条往下看任务"）。
              // 自己当滚动容器：占满可用高度、超出滚动；box-sizing 保证 padding 不撑破高度。
              height: '100%',
              maxHeight: '100%',
              minHeight: 0,
              overflowY: 'auto',
              overflowX: 'hidden',
              boxSizing: 'border-box',
              padding: '16px 20px',
              font: '13px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif',
            },
          },
          h('h3', { style: { margin: '0 0 4px', fontSize: 15 } }, '峰谷闸门 · 任务进度'),
          h(
            'div',
            { style: { ...MUTED, marginBottom: 14, display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap' } },
            h('span', null, '数据来自目标 objective 里的【任务清单】段落，每 5 秒刷新一次。'),
            h(
              'span',
              {
                style: { cursor: 'pointer', textDecoration: 'underline', opacity: 0.9 },
                onClick: function () {
                  snapshot.refresh()
                },
              },
              '⟳ 刷新' + (snapshot.updatedAt ? ' · ' + snapshot.updatedAt : ''),
            ),
          ),
          board(snapshot.data, snapshot.error),
        )
      }

      /**
       * 左栏面板图标：**只渲染图标本身**。
       * 槽位文档写明"the sidebar owns the button"（按钮、几何、焦点都是 shell 的），
       * 所以这里不要再套一层 <button>（嵌套按钮是无效 HTML）。
       */
      function RailIcon(props) {
        var size = props && typeof props.size === 'number' ? props.size : 20
        var active = Boolean(props && props.active)
        return h(
          'span',
          {
            'aria-hidden': 'true',
            style: { fontSize: Math.max(12, Math.round(size * 0.7)), lineHeight: 1, opacity: active ? 1 : 0.85 },
          },
          '⏱',
        )
      }

      /**
       * 渲染错误隔离（重要）。
       *
       * 教训（2026-10-10）：客户端 entry 激活失败会让 web boot 报
       * "1 entry did not activate"，而应用会**自动禁用用户装的 bundle** 来恢复。
       * 所以我自己这几个组件里任何渲染异常都只允许**这一块消失**，绝不冒泡出去。
       */
      class Guard extends React.Component {
        constructor(props) {
          super(props)
          this.state = { failed: false }
        }
        static getDerivedStateFromError() {
          return { failed: true }
        }
        componentDidCatch(error) {
          try {
            console.warn('[tariff-gate] 面板渲染异常（已隔离，不影响应用）', error)
          } catch (inner) {
            /* 日志失败也不许抛 */
          }
        }
        render() {
          // 2026-11-06：以前异常时返回 null —— 面板"凭空消失"，用户完全看不到线索（版本更新后就是这种体感）。
          // 现在给出一个可见的小提示（样式尽量低调），配合 console.warn 定位。
          return this.state.failed
            ? h(
                'span',
                {
                  title: '峰谷面板渲染异常（按 F12 看 Console 里的 [tariff-gate] 日志）',
                  style: { fontSize: 11, opacity: 0.85, padding: '0 6px' },
                },
                '⚠ 峰谷面板异常',
              )
            : this.props.children
        }
      }

      /** 给任意组件套一层错误隔离后再注册。 */
      function isolate(Component) {
        return function Isolated(props) {
          return h(Guard, null, h(Component, props))
        }
      }

      /**
       * 会话头部（标题行右侧）的**内联进度胶囊**：排在官方「智能团队 / 创造模式」右边。
       *
       * 为什么换到这里：它是一行内联控件，宽度由内容和行内布局决定 ——
       * **彻底不需要再跟输入框"对宽"**（那条路我调不准，来回折腾了好几次）。
       * 点击 → 在下方**下拉**展开本会话的清单（点外部 / 滚动自动收起）；整页面板入口在浮层右上角。
       */
      function HeaderChip(props) {
        var snapshot = useProgress()
        var sessionId = props && props.sessionId
        var goPanel = props && props.goPanel
        var openState = useState(false)
        var open = openState[0]
        var setOpen = openState[1]
        var anchorState = useState(null)
        var anchor = anchorState[0]
        var setAnchor = anchorState[1]
        var dropdownRef = useRef(null)
        var rootRef = useRef(null)

        // 打开时按胶囊位置算一个 fixed 下拉框（fixed + portal 才不会被头部容器的 overflow 裁掉）
        useEffect(function () {
          if (!open) return
          var place = function () {
            try {
              var rect = rootRef.current.getBoundingClientRect()
              // 2026-11-06：窄窗口下"右对齐 + 固定 680 宽"会把下拉顶到屏幕左侧外面（用户反馈"太靠左、显示不全"）。
              // 改成：宽度自适应视口，左边界钳制在 [8, 视口宽-宽度-8] 之间。
              var margin = 8
              var width = Math.min(680, Math.max(280, window.innerWidth - margin * 2))
              var left = Math.round(rect.right - width)
              if (left < margin) left = margin
              if (left + width > window.innerWidth - margin) left = window.innerWidth - width - margin
              setAnchor({
                top: Math.round(rect.bottom + 6),
                left: left,
                width: width,
              })
            } catch (error) {
              /* 量不到就不显示 */
            }
          }
          // 页面滚动时**重新定位，而不是关掉**；并且忽略下拉框**自身**的滚动。
          // 之前的写法是在捕获阶段一律关闭 —— 结果"在下拉里滚轮往下看内容"会直接把框关掉。
          var onScroll = function (event) {
            try {
              var node = dropdownRef.current
              if (node && event && event.target && node.contains(event.target)) return
            } catch (error) {
              /* 判断失败就按外部滚动处理 */
            }
            place()
          }
          place()
          window.addEventListener('resize', place)
          window.addEventListener('scroll', onScroll, true)
          return function () {
            window.removeEventListener('resize', place)
            window.removeEventListener('scroll', onScroll, true)
          }
        }, [open])

        // 点外面关掉
        useEffect(function () {
          if (!open) return
          var onDoc = function (event) {
            try {
              // 下拉已 portal 到 body：点"胶囊本体"和"下拉内部"都算里面，否则点下拉选项会先把自己关掉。
              var insideChip = rootRef.current !== null && rootRef.current.contains(event.target)
              var insideDropdown = dropdownRef.current !== null && dropdownRef.current.contains(event.target)
              if (!insideChip && !insideDropdown) setOpen(false)
            } catch (error) {
              setOpen(false)
            }
          }
          document.addEventListener('mousedown', onDoc)
          return function () { document.removeEventListener('mousedown', onDoc) }
        }, [open])

        var policy = policyOf(snapshot.data, sessionId)
        var policyInfo = policyMeta(policy)
        var pendingList = snapshot.data && Array.isArray(snapshot.data.decomposePending) ? snapshot.data.decomposePending : []
        var pendingDecompose = pendingList.some(function (id) { return String(id) === String(sessionId) })
        var goals = (snapshot.data && snapshot.data.goals) || []
        var goal = null
        for (var i = 0; i < goals.length; i++) {
          if (String(goals[i].session) === String(sessionId)) {
            goal = goals[i]
            break
          }
        }
        // 2026-11-06：**不要因为"没目标 + ask"就整个隐藏** —— 版本更新后用户以为面板"消失了"。
        // 胶囊常驻（最差是 📋 图标），点开能看到策略与拆解条件；有目标/有策略时显示得更丰富。
        var tasks = goal ? goal.tasks || { total: 0, done: 0, remaining: 0, current: '', items: [] } : { total: 0, done: 0, remaining: 0, current: '', items: [] }
        var info = goal ? goal.blocked || {} : {}
        var gateBlock = isGateGoalBlocked(goal)
        var needAction = goal ? goal.phase === 'blocked' && !gateBlock : false
        // 已完成但清单还有没勾的项：显示 ⚠ 而不是 ✅，避免"到底完成没完成"的歧义。
        var incompleteChecklist = goal ? goal.phase === 'complete' && tasks.remaining > 0 : false
        // 假完成 / 有搁置项：也不能显示成干净的 ✅。
        var fakeDoneCount = goal && goal.fakeDone ? goal.fakeDone : 0
        var deferredCount = goal && goal.deferred ? goal.deferred : 0
        var icon = needAction ? '⛔' : gateBlock ? '⏸' : incompleteChecklist ? '⚠' : fakeDoneCount > 0 ? '⛔' : goal && goal.phase === 'complete' ? (deferredCount > 0 ? '⚠' : '✅') : tasks.total === 0 ? '📋' : tasks.remaining === 0 ? '✅' : '📋'
        var text = needAction ? '需要你处理' : incompleteChecklist ? '已完成·清单缺 ' + tasks.remaining : fakeDoneCount > 0 ? '已完成·' + fakeDoneCount + ' 条假完成' : goal && goal.phase === 'complete' ? (deferredCount > 0 ? '已完成·搁置 ' + deferredCount : '已完成') : tasks.total === 0 ? '待拆解' : tasks.done + '/' + tasks.total
        var progressText = goal ? icon + ' ' + text : ''
        var policyText = policy === 'ask' ? '' : policyInfo.icon + ' ' + policyInfo.label
        var chipText = [policyText, progressText].filter(function (part) { return part !== '' }).join(' · ')
        if (chipText === '') chipText = '📋 峰谷'
        var tip = (policy === 'ask' ? '' : '本会话策略：' + policyInfo.label + '。') + (
          goal === null
            ? (snapshot.error ? '读不到进度：' + snapshot.error : '本会话还没有目标（点开设置策略 / 看拆解条件）')
            : needAction
              ? '已被阻塞：' + (info.message || '') + '（非闸门阻塞：谷期不会自动恢复，说「继续」或手动恢复）'
              : tasks.total === 0
                ? (goal && goal.phase === 'complete' ? '目标已完成（没有留下任务清单）' : '目标还没有【任务清单】')
                : tasks.current ? '进行中：' + tasks.current : '全部完成'
        )
        return h(
          'span',
          { ref: rootRef, style: { position: 'relative', display: 'inline-flex' } },
          h(
            'button',
            {
              type: 'button',
              title: tip,
              'aria-label': '峰谷进度 ' + chipText,
              'aria-expanded': open,
              onClick: function () { setOpen(!open) },
              style: {
                height: 24,
                padding: '0 8px',
                borderRadius: 12,
                border: '1px solid ' + (needAction ? 'rgba(248,81,73,0.6)' : policy === 'defer' ? 'rgba(210,153,34,0.7)' : 'rgba(127,127,127,0.35)'),
                background: needAction
                  ? 'rgba(248,81,73,0.12)'
                  : policy === 'pass'
                    ? 'rgba(88,166,255,0.14)'
                    : policy === 'defer'
                      ? 'rgba(210,153,34,0.14)'
                      : open ? 'rgba(127,127,127,0.16)' : 'transparent',
                color: 'inherit',
                cursor: 'pointer',
                fontSize: 12,
                lineHeight: '22px',
                whiteSpace: 'nowrap',
                fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
              },
            },
            chipText,
          ),
          open && anchor
            ? portal(h(
                'div',
                {
                  ref: dropdownRef,
                  style: {
                    position: 'fixed',
                    top: anchor.top,
                    left: anchor.left,
                    zIndex: 2147483000,
                    // 宽度随视口收缩（最宽 680），左边界已在 place() 里钳制，窄窗口也不会被顶出屏幕左侧
                    width: anchor.width,
                    maxWidth: 'calc(100vw - 16px)',
                    maxHeight: '60vh',
                    overflow: 'auto',
                    background: 'rgba(24,24,27,0.97)',
                    color: '#e5e7eb',
                    border: '1px solid rgba(127,127,127,0.35)',
                    borderRadius: 12,
                    padding: '12px 14px',
                    boxShadow: '0 12px 32px rgba(0,0,0,0.45)',
                    font: '12.5px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif',
                    overflowWrap: 'anywhere',
                  },
                },
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', marginBottom: 8, gap: 10 } },
                  h('strong', null, '峰谷进度'),
                  // 手动刷新：不想等 5 秒轮询时点一下（2026-11-06 用户要求）
                  h(
                    'span',
                    {
                      key: 'refresh',
                      style: { marginLeft: 'auto', fontSize: 11, opacity: 0.85, cursor: 'pointer' },
                      title: '立即重新读取目标与清单（平时每 5 秒自动刷新）',
                      onClick: function () {
                        snapshot.refresh()
                      },
                    },
                    '⟳ 刷新' + (snapshot.updatedAt ? ' · ' + snapshot.updatedAt : ''),
                  ),
                  h(
                    'span',
                    {
                      key: 'panel',
                      style: { fontSize: 11, opacity: 0.75, cursor: 'pointer' },
                      onClick: function () {
                        if (typeof goPanel === 'function') goPanel('tariff-gate')
                        setOpen(false)
                      },
                    },
                    '整页面板 ↗',
                  ),
                ),
                h(PolicySwitch, {
                  key: 'policy',
                  sessionId: sessionId,
                  current: policy,
                  phase: snapshot.data ? snapshot.data.phase : '',
                  pausedByGate: Boolean(goal && goal.ownedByGate),
                  onDone: snapshot.refresh,
                }),
                // 没有清单就显示「拆解」—— **已完成的目标也显示**：
                // "已完成却没有清单"正是最需要补一份的场景（2026-10-29 用户截图就是这种）。
                goal && tasks.total === 0
                  ? h(DecomposeButton, {
                      key: 'decompose',
                      sessionId: sessionId,
                      pending: pendingDecompose,
                      onDone: snapshot.refresh,
                    })
                  : null,
                // 有清单且还有没勾的项：给「核对清单」按钮（按钮=人类动作，能让模型改清单）。
                goal && tasks.remaining > 0
                  ? h(ReconcileButton, {
                      key: 'reconcile',
                      sessionId: sessionId,
                      onDone: snapshot.refresh,
                    })
                  : null,
                goal
                  ? goalCard(goal, 0, snapshot.data ? snapshot.data.policies : null)
                  : h(
                      'div',
                      { key: 'nogoal', style: { fontSize: 12, opacity: 0.75, lineHeight: 1.5 } },
                      h('div', null, '本会话还没有目标 —— 先发一句话，闸门会按你选的策略建目标：观望 = 先记下、谷期再做；梭哈 = 直接做。'),
                      h('div', { style: { marginTop: 4, opacity: 0.85 } }, '「✂ 拆解目标」只在**已有目标且还没有任务清单**时出现，所以现在看不到是正常的。'),
                    ),
                goal && tasks.total === 0 && !needAction
                  ? h(
                      'div',
                      { style: { fontSize: 12, opacity: 0.7 } },
                      goal.phase === 'complete'
                        ? '目标已完成，但没有留下任务清单 —— 点上面的「✂ 拆解目标」可以按 objective 补一份清单（只写清单，不会重跑这个目标）。'
                        : '目标还没有【任务清单】—— 点上面的「✂ 拆解目标」才会按 objective 分析并列出任务。',
                    )
                  : null,
              ))
            : null,
        )
      }

      function apply(ctx) {
        // （右下角那张「需要你处理」悬浮卡片已按用户要求移除；阻塞信息集中在会话头部进度胶囊的下拉里。）
        // 左栏图标 + 主面板（keyed main 用 sidebar 条目 id 作为 key）
        ctx.slots.inject('sidebar.panellist', function* () {
          yield ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: 'tariff-gate',
              order: 20,
              label: '峰谷进度',
              inject: function () {
                var layout = ctx.get('layout')
                return {
                  selectPanel: function (id) {
                    try {
                      if (layout) layout.selectPanel(id)
                    } catch (error) {
                      console.warn('[tariff-gate] selectPanel 失败', error)
                    }
                  },
                }
              },
            },
            isolate(RailIcon),
          )
        })
        // 会话头部：排在官方「智能团队(agent-team, order -20) / 创造模式(agent-preset, order -10)」
        // 右边 —— 取 order 0（还在 job-list(20) 左边），一行内联胶囊。
        // ⚠ 经验（2026-10-10 两次 web-boot 崩溃）：**不要复用官方 id**（会顶掉官方 entry、应用起不来），
        // 一律用自己的 id 并排加上去。
        ctx.slots.inject('conversation.session.header.actions', function* () {
          yield ctx.slots.register(
            {
              name: 'conversation.session.header.actions',
              id: 'tariff-gate-progress',
              order: 0,
              label: '峰谷进度',
              inject: function () {
                var layout = ctx.get('layout')
                return {
                  goPanel: function (id) {
                    try {
                      if (layout) layout.selectPanel(id)
                    } catch (error) {
                      console.warn('[tariff-gate] selectPanel 失败', error)
                    }
                  },
                }
              },
            },
            isolate(HeaderChip),
          )
        })
        ctx.slots.inject('main', function* () {
          yield ctx.slots.register({ name: 'main', key: 'tariff-gate', label: '峰谷进度' }, isolate(Panel))
        })
      }

      return { name: 'tariff-gate-panel', inject: ['slots'], apply: apply }
    },
  })
})()
