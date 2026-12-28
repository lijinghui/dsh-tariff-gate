# dsh-tariff-gate

English | [中文](README.md)

A **peak / off-peak tariff gate** for [dsh](https://github.com/deepseek-ai/deepseek-harness).

Model providers that bill by time of day are far cheaper inside certain windows. This plugin
makes your agent respect that boundary automatically:

1. **Inside a cheap window ("valley") → work continues.** Goals that were paused are resumed, so
   automatic goal rounds keep going.
2. **Outside it ("peak") → work pauses.** Every armed goal is blocked, so no new continuation
   round starts and nothing is billed at the expensive rate.
3. **When a step is about to run in peak anyway, it asks the human first** — with three choices,
   because "run it now" and "run it later" are both legitimate answers.

## Compatibility (DSH versions)

- Works with **DSH 0.2+ / 0.3.x / 0.4.x** (including `0.4.0-rc.1`).
- DSH 0.4.0-rc.1 renamed the built-in timer service from `timer` to `std:timer` (`ctx.interval` / `ctx.timeout` belong to its mixin).
  Since **1.8.34** the plugin injects no timer service at all: polling uses native `setInterval` (cleaned up in `ctx.effect`),
  and the ask timeout uses native `setTimeout` (cleared afterwards). So both old hosts (0.3.x with a `timer` service) and new hosts (0.4.x with `std:timer`) load it.
- If a future DSH revamps its plugin-dependency or timer API, prefer plain Node/Web APIs over hardcoded service names;
  when a plugin stops working after a host upgrade, check its `fiberPhase` (`pending` = waiting for a service that does not exist).

## The A / B / C / D / E prompt

In peak, right before a model step runs, the plugin asks through dsh's native question channel:

| Choice | Meaning | Effect |
| --- | --- | --- |
| **A** — go all in | peak is fine, it's only money | step runs, and this session stops being asked for the rest of the peak window |
| **B** — hold off | wait for the cheap window | with a goal already paused: one setup step **merges your new message into that goal**, then it stays paused. With no goal yet: one setup step turns your message into a goal, *then* that goal is paused — see below |
| **C** — roll this turn | run it now, ask me next round | every remaining step of the current turn runs; the next turn asks again |
| **D** — go aggressive | top up and finish this one | **run now**: the whole turn runs *and* the peak-paused goal is resumed, so the goal keeps working automatically (including automatic goal rounds). Only when that goal **really ends** (complete, or blocked on a human) does the session flip to **B** — the rest waits for the cheap window. If there was **no active goal** at that moment (e.g. it is already complete), the turn still finishes completely and *then* flips to B — never after a single step. For "this batch is urgent, everything else can wait" |
| **E** — night-session limit order, in again at 8 | wait until 8 PM, then start | **stops this session right away** (the goal is blocked as a peak pause, the step does not run) and waits until **20:00 local time** to auto-resume — even if the valley started at 18:00; if it is already past 20:00 it waits until 20:00 the next day. Session-isolated |

No answer within `askTimeoutMs` (default 2 min) is treated as **B** — an unattended session does not
quietly burn peak-rate tokens.

### Changed your mind mid-peak? One click to re-arm the gate

You picked **A** at the start of the peak window and now want the rest of the work to wait for the
cheap window (say, an hour away). No need to type anything or ask the model to call a tool:

open the **「峰谷进度」chip at the top right of the conversation → first row of the dropdown,
"本会话峰期策略"**, and pick one of four radios — it applies immediately:

| Option | Effect |
| --- | --- |
| **❓ Ask each step (ask)** | clears this session's policy ⇒ **the next step asks A/B/C/D/E again** — this is the "re-arm the gate" action |
| **⚡ Go all in (pass)** | stops asking for this session for the rest of the peak window, and resumes the peak-paused goal |
| **⏸ Hold until the cheap window (defer)** | **immediately** pauses the running goal as a "peak pause" and blocks the rest of that turn; the next valley window resumes it automatically |
| **🌙 Wait until 8 PM (sleep)** | **immediately** stops this session and auto-resumes at **20:00 local time** (same as choice E; it also pauses during the valley) |

- Works even when the session has no goal: the chip keeps showing a non-ask policy so you can click back.
- Writes go through `POST /tariff-gate-tasks/policy` (same origin); the panel and the state file's
  `sessionPolicies` stay in sync.
- The model-side `tariff_gate action=pass|defer|auto` and the radios **share one implementation**
  (`setSessionPolicy`), so they cannot drift apart.
- Valley arrival clears the policy and the session goes back to "ask each step" — **except sleep/E**, which lives in `sleepUntil` and keeps waiting until 20:00.
- ⚠ **Clicking "hold until valley" during the valley does not pause anything**: the valley pre-step lets
  everything through and clears the policy, so a policy only takes effect from the **next peak window**.
  Measured 2026-10-30 (the user picked defer in the valley and the model just finished the work), so the
  panel now says so in the valley. If you want to record a note without working during the valley, say
  "**only merge this into the goal, do not execute**".

### What if I send a new message while the session is already held?

**None of it is lost — and it is actually merged into the goal.** While the session is held (you picked B,
or D flipped it to B, or you set `defer` manually), a new message still runs **exactly one step** of that turn:

1. your text is written into the session log **verbatim**, so it shows up in the transcript and is
   still there in the cheap window;
2. **when this session already has an unfinished goal**: a *merge* instruction is injected instead of a
   plain acknowledgement — *call `update_goal` (`action="edit"`) to fold this new requirement into the existing
   objective, keeping the old content and the `【任务清单】`, and append the new requirement as extra checklist
   items; do nothing else*. If the model does not merge, the turn-end fallback appends your verbatim text to
   the objective, and the goal stays paused;
3. **when the goal is already completed**: it is **not appended to** — a finished goal stays finished. The gate
   injects a *new goal* instruction (*call `create_goal` for this new requirement, with a `【任务清单】`*); if the
   model does not create one, the turn-end fallback creates it from your verbatim text and pauses it;
4. **with no goal at all**: the same goal-handoff path — create a goal first, then pause it;
5. either way every **later step of that turn is rejected**, so the goal stays paused until the cheap window.

So messages are never lost, unfinished goals keep absorbing follow-ups, and a **completed goal starts a new
goal** instead (corrected 2026-12-14), while no work secretly starts.

> Why this is required (measured 2026-10-13): the host treats a `pre-step` `reject` as **discarding
> every message that step claimed** (`dsh-agent-loop`:
> `if (decision.kind === 'reject') { turnEnds = {kind:'blocked'}; return false }` — messages are only
> written to the session log inside `step()`). A step carrying human text therefore must never be
> rejected outright: that was exactly the *"picked D, typed a long message, it vanished the instant I
> sent it"* report, whose session log showed only `turn/start → turn/end(blocked)` with no
> `step/start` in between.

## What happens to what I typed when I pick B?

Rejecting the step outright used to throw your message away: nothing ever read it, the turn simply
never ran, and the valley resume had no goal to bring back. When the session has **no goal yet**, the
gate performs a **goal handoff** instead:

1. The step is allowed, with one extra plugin-authored instruction appended to your message:
   *understand the user's request, decompose it into an objective, call `create_goal`, and do nothing
   else.* Your original message is preserved verbatim — the instruction is added beside it.
2. As soon as a goal exists, the gate blocks it with the usual ownership marker and rejects the step,
   so no actual work runs at peak rate.
3. If the model does not create a goal within `goalSetupMaxSteps`, the gate creates one itself from
   your message text (verbatim, prefixed with a note to decompose it later), so the content cannot be
   lost either way.

### With an *unfinished* goal already paused, the new message is *merged*, not dropped

It used to reject the step outright, so anything you typed while paused was read by nobody and landed
nowhere. Now the gate allows one step and appends one instruction: *understand the user's new message,
merge it into the existing goal with `update_goal` (`action="edit"`), keeping the old content and
acceptance criteria, and do nothing else.* The goal then stays paused — `edit` does not change the
phase, so it is never woken early.

This merge applies **only to unfinished goals** (active / blocked / paused). A **completed goal is finished**:
the gate instead instructs the model to `create_goal` a **new goal for the new requirement** (with a
`【任务清单】`); if it does not, the turn-end fallback creates one from your words and pauses it. The old
goal stays `complete` and is never appended to (corrected 2026-12-14).

If the model does not merge it within `goalSetupMaxSteps`, or the turn simply ends, the gate appends
your words to the goal objective itself (marked `追加需求 · <time>`) and keeps the goal blocked, so
neither path loses the message. There is one more subtle way to lose it: **you type another message
before the merge finishes** (the turn is interrupted). That interrupted message is appended to the
goal verbatim first, and only then does the new turn proceed normally.

The handoff is also closed at **turn end** (`agent/turn-stopping`), for the case where the turn simply
ends: if the model did create a goal the gate blocks it right there (no ≤30s poll window for a goal
round to slip through), and if it did not, the gate creates one from the words you typed.

The valley resume then re-arms that goal and the work continues. Set `goalHandoff: false` to go back
to the plain reject.

## How many tasks were decomposed, and how far did it get?

When a goal is created, the gate requires the model to put a **fixed-format** task checklist in the
objective:

```
【任务清单】
- [x] 1. write the requirements doc — 验收：review passed
- [ ] 2. implement and self-test — 验收：smoke green
```

* **Why the objective**: dsh's native `todo_write` list is **wiped at every turn start** (the
  `turn/start` branch in `dsh-tool-todo/lib/index.js` returns `null`), and plan mode is an
  approve-the-plan gate rather than a progress board. The objective survives across rounds and is
  what you can see in the goal view.
* **Check progress any time**: `tariff_gate status` parses it —
  `任务清单：已完成 2/4　剩余 2　进行中：3. …` (structured values in the tool result's `tasks` field).
* **Picking B at peak** to add a requirement now also requires the model to **split the new
  requirement into checklist items** and keep the `[x]` marks already earned.
* **Heading-tolerant parser**: any `【…清单…】` heading counts (e.g. `【任务清单】`,
  `【已完成的清单项（…）】`); every `- [ ]` / `- [x]` line inside is counted. Measured 2026-10-28:
  the user asked the model to tick finished items, the model rewrote the objective under a renamed
  heading, the old exact-match parser saw 0 items, and the panel claimed "尚未拆解" — the user
  concluded the goal had never been decomposed. Now it renders `3/6` correctly.
* **Completed but no checklist**: the panel says "已完成（没有留下任务清单）" instead of the
  misleading "下一步会先分析并列出任务".

### Default is "undecomposed" — decomposition happens only when you click it

The gate never pretends to decompose for you. While a goal has no checklist (a **completed** goal counts too — that is exactly when a rewritten objective loses it), the conversation-header
dropdown shows a **「✂ 拆解目标」** button:

1. click it → `POST /tariff-gate-tasks/decompose {session}`; the button turns into "✓ 已排队拆解（下一步生效）";
2. the session's **next step** is let through once with an instruction: *read the current objective →
   call `update_goal` (`edit`) to write the `【任务清单】` items (`- [ ] N. <task> — acceptance:`),
   deleting nothing → end the turn*;
3. that step **only writes the checklist, never does the work**; the goal stays paused until the cheap
   window, then executes against the checklist;
4. the pending flag clears after that one delivery, so it does not open up every step.

It also works while the session is held (B/defer): the decompose channel outranks the plain
"just acknowledge" path.

> Added 2026-10-30: a **completed** goal also absorbs new messages now (previously only unfinished ones
> did, so a completed goal with a rewritten objective just answered "收到"). Merging only extends the
> objective/checklist; it never re-runs a completed goal — say "继续" to start the work again.

> Added 2026-10-30 (evening): picking **hold** in a session with **no goal yet** now performs the goal
> handoff (the model must create a goal carrying a `【任务清单】`) instead of merely acknowledging — so a
> brand-new conversation can "note it now, work in the cheap window". The `✂ 拆解目标` button only shows
> once a goal exists without a checklist, so not seeing it in a fresh conversation is expected.

## Analyze → list the tasks → then execute (applies to every goal)

However the goal was created — by the gate's handoff, by you calling `create_goal`, by another plugin — as
long as its objective has **no** `【任务清单】` section yet, the gate appends one reminder on the step it lets
through: *analyze the requirement first → write the decomposed checklist into the objective (via
`update_goal`'s `edit`) → then execute against that checklist*.

* **Soft nudge, never a block**: no gate, no question; at most once per goal per turn; it disappears on its
  own once the checklist exists.
* **Never stacked**: the handoff and merge steps carry their own single-purpose instructions ("only create
  the goal", "only merge this"), so this reminder is suppressed there — otherwise the two contradict each
  other.
* **Turn it off**: `planFirst: false`.

**Where it shows** (one data source, two surfaces): a **progress chip in the Session header**, to the right of
the shipped 智能团队 / 创造模式 controls (`📋 2/5` / `📋 待拆解` / `⛔ 需要你处理` / `⏸` / `✅`; hover for the task
in progress, **click to drop down** this session's checklist), and the full-page panel behind the ⏱ icon in the
left rail (the board across all sessions). Each checklist item shows its title on one line and its detail
(`验收：…`) on the next, with a divider between items; finished tasks get a leading `✓` (**no strikethrough**).
A goal with no checklist yet shows "待拆解" instead of being hidden.

> Added 2026-11-06 (after a desktop update made the chip "disappear"):
> · The chip is **always present** — with no goal and an `ask` policy it shows `📋 峰谷` (the old build returned
>   `null` and hid the whole chip, which read as "the plugin is gone").
> · Render failures are **visible**: the slot shows `⚠ 峰谷面板异常` and logs `[tariff-gate]` to the Console,
>   instead of silently rendering nothing.
> · After a desktop upgrade, hit **Ctrl+R** first (client bundles are revisioned); if it is still missing, send the
>   Console errors.

## Blocked goals: loud, and explicit about what YOU must do

When someone other than the gate (the model itself, or you) blocks a goal, the plugin requires the
outstanding human work to go into a `【需要你做什么】` section of the objective: **one line per item, each
stating what to do + the exact command or file path + the expected result**:

```
【需要你做什么】
- run SQL: D:\sql\fix-report.sql (expected: report gains 3 rows)
- restart the desktop app (expected: the new code loads)
- run node scripts/migrate.mjs
```

The two kinds of blocking stay visually distinct:

| Case | Header chip / full-page panel |
| --- | --- |
| **the gate's peak pause** | `⏸ 峰期已暂停（谷期自动继续，无需你操作）` — amber, nothing for you to do |
| **stuck on a human** | `⛔ 需要你处理` — red edge, with the reason and a **monospace to-do list** you can copy from |
| not written yet | shows `⛔ 需要你处理（还没写清）`; message once and the plugin nudges the model to fill it in |

**One item done = one item updated** (no need to wait for the rest): to-do items carry a checkbox — when you
finish one, that line becomes `- [x] …` (kept as a record) and the item **leaves the pending list**, counted
as `✓` in the `🙋 人工 n/m` summary. The goal stays blocked while any item is open, and only the **last** one
unblocks it. Just say so in the conversation ("ran it" / "restarted") — the plugin then nudges the model to
**reconcile item by item** (list the open items, change only the line you confirm), so "I did it but the status
never moved" cannot happen silently.

`tariff_gate status` also reports `需要你处理：N 个目标 …`.

> ⚠ **A block the gate did not create is never auto-resumed at the cheap window.** The valley `resume`
> only claims goals carrying the gate's own marker (`blockedReason.code = tariff-gate-peak`); goals
> blocked by a human or by the model (e.g. "waiting for a restart", "missing permission") stay blocked
> through the cheap window — you resume them yourself (goal view) or say "继续" in the session.
> Measured 2026-10-28 ("why didn't it run automatically at the cheap window?"), so now
> **`tariff_gate status` says so explicitly**, and the panel's blocked banner carries the same hint.

## Why the pause survives a restart

A naive implementation calls `goals.pause()` and remembers the paused goals in memory. Restart dsh
during peak and that memory is gone: the goal stays paused forever and the task never resumes.

Instead this plugin blocks the goal with a **durable ownership marker**:

```js
goals.block(agent, { id, revision }, { code: 'tariff-gate-peak', message: '…' })
```

`blockedReason` is written into the session log, so after any restart the plugin can find exactly
the goals *it* stopped (`phase === 'blocked' && blockedReason.code === 'tariff-gate-peak'`) and
resume them at the next valley. Goals paused or blocked by a human are never touched, and a goal
the user manually resumes during peak is exempted for that session once they pick **A**.

## Install

The plugin is a normal Cordis host-plane row. It reads the process-wide `agents`/`goals` registries
and listens to `agent/pre-step` for **every** agent, so it belongs in the **host composition**, not
in an agent preset (a preset copy would be per-session and would collide on the second mount).

1. Put the package in the profile's module graph:

   ```sh
   # from a registry
   dsh plugin --profile web add dsh-tariff-gate
   # or from a local checkout
   dsh plugin --profile web add link:/path/to/dsh-tariff-gate
   ```

2. Add one row to the profile patch layer — `${DSH_HOME:-~/.dsh}/profiles/<profile>/cordis.patch.yml`:

   ```yaml
   - insert:
       - id: tariff-gate
         name: dsh-tariff-gate
   ```

   Editing this file is picked up **live** when the profile sets `"patchReload": "live"` (the
   shipped `web` profile does). The plugin source itself is a normal ES module, so a *code* change
   needs a dsh restart.

3. Optional — configure it by adding a `config` block to that same row (see below).

## Configuration

Every field has a default, so the row can carry no `config` at all.

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | `false` registers nothing at all |
| `valleyWindows` | string[] | `['12:00-14:00', '18:00-09:00']` | cheap windows, `"HH:MM-HH:MM"`, local time, half-open. An end earlier than the start wraps midnight |
| `pollMs` | number | `30000` | how often the clock is checked |
| `askTimeoutMs` | number | `120000` | unanswered prompt falls back to B |
| `startupGraceMs` | number | `0` | startup grace: **0 = never silent** (message right after a restart and you still get the A/B/C prompt). Set a positive value such as `15000` to stay quiet for a while after start |
| `goalHandoff` | boolean | `true` | picking B in a session with no goal runs the goal handoff above instead of discarding the turn |
| `goalSetupMaxSteps` | number | `3` | how many steps the handoff may use to understand + create the goal before the gate creates one itself |

```yaml
- insert:
    - id: tariff-gate
      name: dsh-tariff-gate
      config:
        valleyWindows:
          - '01:00-07:00'
          - '22:00-06:00'
        askTimeoutMs: 300000
```

The gate is evaluated in **process-local time**; run dsh under the billing timezone (`TZ=…`) if the
two differ.

## Observability

**`tariff_gate` model tool** — the model (or you, by asking it) can inspect and steer the gate:

| `action` | Effect |
| --- | --- |
| `status` | current phase, next boundary, effective windows, this session's policy, intercepted step count, goals the gate paused |
| `pass` | this session runs freely for the rest of the peak window |
| `defer` | this session holds until the valley; it also clears the pass and **immediately** pauses the session's running goal (peak pause) and blocks the rest of the turn |
| `auto` | drop this session's manual policy and go back to asking |

> **Picked A and want B instead?** Just ask to "hold until valley" (or call `tariff_gate action=defer`):
> it clears the pass, stops the running goal right away, and the valley tick resumes it. `pass` runs freely
> again for the rest of the peak window; `auto` goes back to asking on every step.

**State file** — `${DSH_HOME:-~/.dsh}/tariff-gate-state.json` is rewritten on start, on every phase
change, on every decision and on each poll: current phase, `preStepSeen` (proof the interceptor is
live), `lastPreStep`, the goal table with each row's `ownedByGate` flag, and a rolling decision log.

## Caveats

- **Subagents cannot be asked** — an owned child has no human answerer, so `userQuestions.ask`
  rejects and the step is allowed (fail-open) rather than deadlocking a delegation. Both the prompt
  error and the decision are recorded in the state file.
- **A only covers its own session.** Picking A resumes the goals *that session* had paused; other
  sessions keep waiting for their own decision.
- **B holds one turn, not the session.** It rejects the current turn (after the goal handoff, when
  one is needed) and pauses the goal. The next human turn asks again, so choosing B once does not
  lock the session out of peak forever.
- **Automatic goal rounds are paused silently, never prompted.** A turn whose messages all come from
  the goal driver has no human at the keyboard, so the gate blocks the goal instead of asking A/B/C.
- **C covers one turn, not one step.** Every remaining step of the current turn runs without asking;
  the next turn asks again — including an automatic goal round.
- **User-facing strings are Chinese by default.** They all live in one `STRINGS` block at the top of
  `lib/gate.js`; option labels may be re-worded freely (the answer is matched by option order
  first, then by a leading `A`/`B`/`C`).

## Development

```sh
node test/smoke.mjs
```

The smoke test drives the plugin with a fake host context — no dsh process needed — and covers the
`Config` defaults, `defineTool` schema validation, peak blocking, valley resuming, the refusal to
touch goals owned by someone else, all pre-step paths (A, B, C, valley, startup grace, automatic goal
rounds), and the goal handoff end to end: original message preserved, goal blocked on creation, and
the from-your-own-words fallback when the model never creates one.

### Injecting a message into a step

The goal handoff appends one plugin-authored user message to the pre-step decision (`await next()`
first, then extend `decision.messages`). Two rules decide whether it survives:

- **The source kind must be producer-owned.** Session format v4 *refuses* the retired
  `{ kind: 'plugin', plugin: 'x' }` wrapper — it throws
  `SessionFormatError: format v4 message requires a producer-owned source kind`. Use the producer's
  own kind: `{ kind: 'tariff-gate', form: 'snapshot', sections: [...] }`, mirroring what
  `dsh-time-context` does on this same channel. `test/smoke.mjs` guards this (`kind` must never be
  `'plugin'`).
- **Extend, never replace.** Returning `{ kind: 'enter' }` without calling `next()` skips every
  downstream pre-step listener (session-reference, time-context, …).

### Reloading without a restart

The profile patch layer reloads **live** — dsh really does dispose and re-create the row — but Node's
ESM cache is keyed on the module's *resolved path*, so pointing a row back at a file that was already
imported is a cache hit no matter how often the patch recomposes (verified: `startedAt` changes, the
code does not). A row's `name` may be a relative or absolute **path** as well as a package name, so to
pick up edited source without restarting: keep `lib/index.js` as a one-line
`export * from './gate.js'` and point the row at a path that has never been resolved before. There is
no query-string escape hatch — a path-form name goes through `pathToFileURL(resolve(...))`, which
would treat `?v=2` as part of the filename. Otherwise, restart dsh.

## License

MIT
