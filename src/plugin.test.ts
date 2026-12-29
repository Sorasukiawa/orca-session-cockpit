import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { parseBotList, parseBotNeedsYouItems } from './bots'
import { resolveContextWindow } from './context-limits'
import { parseNumstat, parsePorcelainZ } from './git-summary'
import { fmtResetTime, fmtTokens } from './panel/app'
import { parseAccountListQuotas } from './quotas'
import {
  addTurnToDetail,
  applyAntigravityLines,
  applyClaudeLines,
  applyCodexLines,
  cleanHostTitle,
  computeSessionMetrics,
  createParsedSession,
  DISCOVERY_TTL_MS,
  emptyTokenDetail,
  extractUserTitle,
  TranscriptStore
} from './transcripts'
import * as workerMod from './worker'

describe('session-cockpit core logic', () => {
  test('resolves context windows accurately across Claude, Codex, and Antigravity', () => {
    assert.equal(resolveContextWindow('claude', 'claude-opus-5-5', null, 260_000).maxTokens, 1_000_000)
    assert.equal(resolveContextWindow('claude', 'claude-3-5-sonnet-20241022', null, 50_000).maxTokens, 200_000)
    assert.equal(resolveContextWindow('codex', 'gpt-6.2-astra', 828_400, 105_000).maxTokens, 828_400)
    assert.equal(resolveContextWindow('antigravity', 'gemini-4-neon-xhigh', null, 212_000).maxTokens, 1_000_000)
  })

  test('parses Claude context fill, TPS, and TodoWrite steps', () => {
    const sess = createParsedSession({
      agent: 'claude',
      filePath: '/tmp/claude.jsonl',
      sessionIdHint: 'c1',
      mtimeMs: Date.now(),
      sizeBytes: 100,
      isSubagentHint: false
    })
    const t0 = new Date(Date.now() - 4000).toISOString()
    const t1 = new Date(Date.now() - 2000).toISOString()
    applyClaudeLines(sess, [
      JSON.stringify({ type: 'user', timestamp: t0, cwd: '/repo', message: { content: '优化驾驶舱' } }),
      JSON.stringify({
        type: 'assistant',
        timestamp: t1,
        message: {
          id: 'msg-1',
          model: 'claude-opus-5-5',
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              name: 'TodoWrite',
              input: {
                todos: [
                  { content: '实现解析器', status: 'completed' },
                  { content: '接入面板', status: 'in_progress' }
                ]
              }
            }
          ],
          usage: {
            input_tokens: 1200,
            cache_read_input_tokens: 250_000,
            cache_creation_input_tokens: 800,
            output_tokens: 160
          }
        }
      })
    ])
    const m = computeSessionMetrics(sess, Date.now())
    assert.equal(m.contextUsed, 252_000)
    assert.equal(m.contextMax, 1_000_000)
    assert.equal(m.contextPercent, 25)
    assert.equal(m.liveTps, 80)
    assert.equal(sess.aiTodos.length, 2)
    assert.equal(sess.aiTodos[0].status, 'done')
    assert.equal(sess.aiTodos[1].status, 'in_progress')
  })

  test('parses Codex explicit context window, cached input without double counting, and update_plan', () => {
    const sess = createParsedSession({
      agent: 'codex',
      filePath: '/tmp/codex.jsonl',
      sessionIdHint: 'x1',
      mtimeMs: Date.now(),
      sizeBytes: 100,
      isSubagentHint: false
    })
    const t0 = new Date(Date.now() - 3000).toISOString()
    const t1 = new Date(Date.now() - 1000).toISOString()
    applyCodexLines(sess, [
      JSON.stringify({ type: 'turn_context', timestamp: t0, payload: { cwd: '/repo', model: 'gpt-6.2-astra' } }),
      JSON.stringify({
        type: 'response_item',
        timestamp: t0,
        payload: {
          type: 'function_call',
          name: 'update_plan',
          arguments: JSON.stringify({ plan: [{ step: '检查接口', status: 'in_progress' }] })
        }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: t1,
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 828_400,
            total_token_usage: { total_tokens: 106_000 },
            last_token_usage: {
              input_tokens: 105_709,
              cached_input_tokens: 105_600,
              cache_write_input_tokens: 0,
              output_tokens: 200,
              reasoning_output_tokens: 40
            }
          }
        }
      })
    ])
    const m = computeSessionMetrics(sess, Date.now())
    assert.equal(m.contextUsed, 105_709)
    assert.equal(m.contextMax, 828_400)
    assert.equal(m.contextPercent, 13)
    assert.equal(m.liveTps, 100)
    assert.equal(sess.aiTodos.length, 1)
    assert.equal(sess.aiTodos[0].text, '检查接口')
  })

  test('parses Antigravity context fill and update_steps', () => {
    const sess = createParsedSession({
      agent: 'antigravity',
      filePath: '/tmp/transcript.jsonl',
      sessionIdHint: 'ag1',
      mtimeMs: Date.now(),
      sizeBytes: 100,
      isSubagentHint: false
    })
    const t0 = new Date(Date.now() - 5000).toISOString()
    const t1 = new Date(Date.now() - 2000).toISOString()
    applyAntigravityLines(sess, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: t0, content: 'Command Working Directory: /repo\n做一个插件' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: t1,
        status: 'DONE',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 18_000,
        cache_read_tokens: 192_000,
        output_tokens: 600,
        tool_calls: [
          {
            name: 'update_steps',
            args: { steps: [{ title: '核对接口', status: 'done' }, { title: '写面板', status: 'in_progress' }] }
          }
        ]
      })
    ])
    const m = computeSessionMetrics(sess, Date.now())
    assert.equal(m.contextUsed, 210_000)
    assert.equal(m.contextMax, 1_000_000)
    assert.equal(m.contextPercent, 21)
    assert.equal(sess.aiTodos.length, 2)
    assert.equal(sess.aiTodos[1].text, '写面板')
  })

  test('strips the English Orca handoff preamble from session titles (regression)', () => {
    const sess = createParsedSession({
      agent: 'antigravity',
      filePath: '/tmp/ag-handoff/transcript.jsonl',
      sessionIdHint: 'ag-handoff',
      mtimeMs: Date.now(),
      sizeBytes: 100,
      isSubagentHint: false
    })
    // 与真实 Antigravity 交接会话首条 USER_INPUT 同构：说明 + 旧对话摘录 + marker + 真正的用户消息
    const handoff = [
      '<USER_REQUEST>',
      'The saved chat history below provides context for the new user message that follows it.',
      'The prior provider session is read-only context; do not resume or modify it.',
      '',
      'Recent saved chat context (earlier messages may be omitted below):',
      '````text',
      '[Orca: some saved chat messages or tool details omitted from this excerpt]',
      '',
      '[user] 帮我看看 Orca 有什么好用的插件',
      '',
      '[assistant] 已收尾，可归档',
      '````',
      '',
      'Treat workspace files as authoritative if they differ from the transcript.',
      '',
      'Use the current user message for instructions.[Image #1] 我想要直观看到当前上下文额度总量和每秒 token 数。',
      '</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'The current local time is: 2026-12-07T04:15:06-08:00.',
      '</ADDITIONAL_METADATA>'
    ].join('\n')
    applyAntigravityLines(sess, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: new Date().toISOString(), content: handoff })
    ])
    assert.equal(sess.title, '我想要直观看到当前上下文额度总量和每秒 token 数。')

    // 普通 Antigravity 消息只取 <USER_REQUEST> 里的原话
    assert.equal(
      extractUserTitle('<USER_REQUEST>\n那就先做一个吧\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: x\n</ADDITIONAL_METADATA>'),
      '那就先做一个吧'
    )
    // 交接正文被截断、拿不到 marker 时不显示英文
    assert.equal(extractUserTitle('The saved chat history below provides context for the new user message that follows it.\n[user] 旧消息'), null)

    // Orca 会话历史 / 宿主给的截断英文标题一律视为不可用
    assert.equal(cleanHostTitle('The saved chat history below provides context for the new user message that follows it. The p...'), '')
    assert.equal(cleanHostTitle('The saved chat history below provides context for the new …'), '')
    assert.equal(cleanHostTitle('⠂ 修复登录验证'), '修复登录验证')

    // Orca 派工前言：取 === TASK === 之后的任务正文；日志截掉标记时回退
    assert.equal(
      extractUserTitle('You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\n...\n=== TASK ===\n请对 **Session Cockpit** 做一轮精修'),
      '请对 Session Cockpit 做一轮精修'
    )
    assert.equal(extractUserTitle('You are working inside Orca, a multi-agent IDE.\n<truncated 7991 bytes>\n。如果手机上'), null)

    // 标题优先级：具体宿主标题 → 首条用户消息 → 工作区显示名 → 通用称呼
    const englishHistory = 'The saved chat history below provides context for the new user message that follows it. The p...'
    assert.equal(
      workerMod.pickSessionTitle({ hostTitle: '驾驶舱｜精修', historyTitle: englishHistory, parsedTitle: sess.title, workspaceName: '日常助理', agent: 'antigravity' }),
      '驾驶舱｜精修'
    )
    assert.equal(
      workerMod.pickSessionTitle({ hostTitle: 'Antigravity Chat', historyTitle: englishHistory, parsedTitle: sess.title, workspaceName: '日常助理', agent: 'antigravity' }),
      '我想要直观看到当前上下文额度总量和每秒 token 数。'
    )
    assert.equal(
      workerMod.pickSessionTitle({ hostTitle: 'Antigravity Chat', historyTitle: englishHistory, parsedTitle: null, workspaceName: '日常助理', agent: 'antigravity' }),
      '日常助理'
    )
    assert.equal(
      workerMod.pickSessionTitle({ hostTitle: null, historyTitle: englishHistory, parsedTitle: null, workspaceName: null, agent: 'antigravity' }),
      'Antigravity 会话'
    )
  })

  test('parses git porcelain and numstat accurately', () => {
    const porcelain = '## main...origin/main\0 M src/a.ts\0A  src/b.ts\0?? notes.md\0'
    const parsed = parsePorcelainZ(porcelain)
    assert.equal(parsed.branch, 'main')
    assert.equal(parsed.entries.length, 3)
    assert.equal(parsed.entries[1].staged, true)
    assert.equal(parsed.entries[2].untracked, true)

    const stats = parseNumstat('12\t4\tsrc/a.ts\n30\t0\tsrc/b.ts\n')
    assert.deepEqual(stats.get('src/a.ts'), { added: 12, deleted: 4 })
    assert.deepEqual(stats.get('src/b.ts'), { added: 30, deleted: 0 })
  })

  test('parses Orca account list quotas cleanly', () => {
    const q = parseAccountListQuotas({
      ok: true,
      result: {
        rateLimits: {
          claude: { status: 'ok', session: { usedPercent: 83 }, weekly: { usedPercent: 39 } },
          antigravity: { status: 'ok', session: { usedPercent: 3 }, weekly: { usedPercent: 26 } }
        }
      }
    })
    assert.equal(q.claude.session5h?.remainingPercent, 17)
    assert.equal(q.claude.weekly7d?.remainingPercent, 61)
    assert.equal(q.antigravity.session5h?.remainingPercent, 97)
  })

  test('parses Orca Bot needs_you items with decision question and skips snoozed ones', () => {
    const now = 2_000_000
    const bots = parseBotList({
      ok: true,
      result: { bots: [{ id: 'bot-1', name: 'HelperBot' }] }
    })
    assert.equal(bots.length, 1)

    const items = parseBotNeedsYouItems(
      bots[0],
      {
        ok: true,
        result: {
          items: [
            {
              uid: 'u1',
              number: 10,
              title: '检查测试包',
              status: 'needs_you',
              chat: { id: 'chat-1' },
              question: {
                gist: '备用摘要',
                decisions: [{ question: '测试包收到并确认正常了吗？' }]
              },
              snoozedUntil: null,
              updatedAt: now - 1000
            },
            {
              uid: 'u2',
              number: 11,
              title: '稍后提醒项',
              status: 'needs_you',
              snoozedUntil: now + 60_000,
              updatedAt: now
            },
            {
              uid: 'u3',
              number: 12,
              title: '已完成项',
              status: 'in_progress',
              updatedAt: now
            }
          ]
        }
      },
      now
    )
    assert.equal(items.length, 1)
    assert.equal(items[0].kind, 'bot')
    assert.equal(items[0].workspaceName, 'HelperBot')
    assert.equal(items[0].title, '#10 检查测试包')
    assert.equal(items[0].reason, '测试包收到并确认正常了吗？')
    assert.equal(items[0].botId, 'bot-1')
    assert.equal(items[0].botChatId, 'chat-1')
  })

  test('worker handles personal todos lifecycle and status bar update', async () => {
    const host = mockHost({
      results: {
        'workspace.list': { workspaces: [{ id: 'ws-1', kind: 'folder', name: '日常助理', path: '/tmp/nonexistent-ws', branch: null, hostId: 'local' }], truncated: false },
        'workspace.readContext': { workspaceId: 'ws-1', branch: '', displayName: '日常助理', terminals: [] },
        'agents.list': { agents: [] },
        'agent.listSessions': { sessions: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    const worker = await mountWorker(workerMod, { host })
    try {
      const added = (await worker.request('cockpit.todoAdd', { text: '测试随手待办' })) as { personalTodos: Array<{ id: string; text: string; done: boolean }> }
      assert.equal(added.personalTodos.length, 1)
      assert.equal(added.personalTodos[0].text, '测试随手待办')
      assert.equal(added.personalTodos[0].done, false)

      const toggled = (await worker.request('cockpit.todoToggle', { id: added.personalTodos[0].id })) as { personalTodos: Array<{ done: boolean }> }
      assert.equal(toggled.personalTodos[0].done, true)

      const cleared = (await worker.request('cockpit.todoClearDone')) as { personalTodos: unknown[] }
      assert.equal(cleared.personalTodos.length, 0)

      // Emit waiting event from another workspace and verify cross-task confirmation prompt
      await worker.emit('agent.status.changed', {
        workspaceId: 'ws-other',
        paneKey: 'pane-2',
        terminalId: 'term-2',
        title: '后台重构任务',
        state: 'waiting',
        receivedAt: Date.now()
      })
      const snapWithWait = (await worker.request('cockpit.get')) as {
        waitingConfirmations: Array<{ title: string; kind: string; terminalId: string | null }>
      }
      assert.ok(snapWithWait.waitingConfirmations.some((w) => w.title === '后台重构任务' && w.terminalId === 'term-2'))

      // Once that pane returns to working, confirmation alert clears
      await worker.emit('agent.status.changed', {
        workspaceId: 'ws-other',
        paneKey: 'pane-2',
        terminalId: 'term-2',
        title: '后台重构任务',
        state: 'working',
        receivedAt: Date.now()
      })
      const snapCleared = (await worker.request('cockpit.get')) as {
        waitingConfirmations: Array<{ title: string }>
      }
      assert.equal(snapCleared.waitingConfirmations.some((w) => w.title === '后台重构任务'), false)

      // 宿主事件带着英文交接标题时，回退到工作区显示名
      await worker.emit('agent.status.changed', {
        workspaceId: 'ws-1',
        paneKey: 'pane-3',
        terminalId: 'term-3',
        title: 'The saved chat history below provides context for the new …',
        state: 'blocked',
        receivedAt: Date.now()
      })
      const snapHandoff = (await worker.request('cockpit.get')) as {
        waitingConfirmations: Array<{ title: string; terminalId: string | null }>
      }
      const handoffItem = snapHandoff.waitingConfirmations.find((w) => w.terminalId === 'term-3')
      assert.ok(handoffItem)
      assert.equal(handoffItem?.title, '日常助理')
      assert.equal(worker.refusals.length, 0)
    } finally {
      await worker.deactivate()
    }
  })

  test('extracts waiting confirmation question and clears after user replies', () => {
    const sess = createParsedSession({
      agent: 'claude',
      filePath: '/tmp/claude-ask.jsonl',
      sessionIdHint: 'ask1',
      mtimeMs: Date.now(),
      sizeBytes: 100,
      isSubagentHint: false
    })
    applyClaudeLines(sess, [
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date().toISOString(),
        message: {
          id: 'm1',
          model: 'claude-opus-5-5',
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              name: 'AskUserQuestion',
              input: { questions: [{ question: '要保留旧配置还是直接覆盖？' }] }
            }
          ]
        }
      })
    ])
    assert.equal(sess.state, 'waiting')
    assert.equal(sess.waitingKind, 'question')
    assert.equal(sess.waitingReason, '要保留旧配置还是直接覆盖？')

    applyClaudeLines(sess, [
      JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { content: '直接覆盖' } })
    ])
    assert.equal(sess.state, 'working')
    assert.equal(sess.waitingReason, null)
  })

  test('panel module compiles cleanly and formats token totals and reset times concisely', () => {
    assert.equal(fmtTokens(0), '0')
    assert.equal(fmtTokens(950), '950')
    assert.equal(fmtTokens(118_400), '118K')
    assert.equal(fmtTokens(1_000_000), '1M')
    assert.equal(fmtTokens(4_280_000), '4.28M')
    assert.equal(fmtTokens(48_600_000), '48.6M')
    const now = Date.UTC(2026, 11, 7, 12, 0, 0)
    assert.equal(
      fmtResetTime({ usedPercent: 2, remainingPercent: 98, resetsAt: now + 4 * 3600_000 + 45 * 60_000, resetDescription: null }, now),
      '4h45m'
    )
    assert.equal(
      fmtResetTime({ usedPercent: 40, remainingPercent: 60, resetsAt: null, resetDescription: 'Sun 7:00 PM' }, now),
      '周日7:00PM'
    )
  })

  test('live local transcript hot scan completes rapidly with valid context ratios', async () => {
    const store = new TranscriptStore()
    try {
      const t0 = Date.now()
      const sessions = await store.refresh(true)
      const elapsedMs = Date.now() - t0
      assert.ok(elapsedMs < 5000, `hot scan took too long: ${elapsedMs}ms`)
      for (const s of sessions.slice(0, 10)) {
        const m = computeSessionMetrics(s)
        assert.ok(m.contextPercent >= 0 && m.contextPercent <= 100)
        assert.ok(m.contextMax >= 32_000)
      }
    } finally {
      store.stop()
    }
  })

  test('discovery TTL and directory mtime cache skip unchanged subtrees and noisy Antigravity step dirs', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-ttl-cache-'))
    const now = Date.now()
    const dt = new Date(now)
    const y = String(dt.getFullYear())
    const m = String(dt.getMonth() + 1).padStart(2, '0')
    const d = String(dt.getDate()).padStart(2, '0')
    const store = new TranscriptStore(tmp, path.join(tmp, 'orca-data'))

    try {
      // Claude fixture
      const claudeProj = path.join(tmp, '.claude', 'projects', '-tmp-demo')
      fs.mkdirSync(claudeProj, { recursive: true })
      fs.writeFileSync(
        path.join(claudeProj, 'c-cache-1.jsonl'),
        [
          JSON.stringify({ type: 'user', timestamp: new Date(now - 5000).toISOString(), cwd: '/tmp/demo', message: { content: '缓存测试' } }),
          JSON.stringify({
            type: 'assistant',
            timestamp: new Date(now - 2000).toISOString(),
            message: { id: 'm1', model: 'claude-opus-5-5', stop_reason: 'end_turn', usage: { input_tokens: 1000, cache_read_input_tokens: 9000, output_tokens: 120 } }
          })
        ].join('\n') + '\n'
      )

      // Codex fixture + session_index.jsonl (must be ignored)
      const codexDay = path.join(tmp, '.codex', 'sessions', y, m, d)
      fs.mkdirSync(codexDay, { recursive: true })
      fs.writeFileSync(path.join(codexDay, 'session_index.jsonl'), '{"id":"idx","title":"ignored"}\n')
      fs.writeFileSync(
        path.join(codexDay, 'rollout-2026-01-01T00-00-00-11111111-2222-3333-4444-555555555555.jsonl'),
        [
          JSON.stringify({ timestamp: new Date(now - 4000).toISOString(), type: 'session_meta', payload: { id: '11111111-2222-3333-4444-555555555555', cwd: '/tmp/demo' } }),
          JSON.stringify({
            timestamp: new Date(now - 1000).toISOString(),
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                model_context_window: 400_000,
                total_token_usage: { input_tokens: 5000, cached_input_tokens: 4000, output_tokens: 100, total_tokens: 5100 },
                last_token_usage: { input_tokens: 5000, cached_input_tokens: 4000, output_tokens: 100, total_tokens: 5100 }
              }
            }
          })
        ].join('\n') + '\n'
      )

      // Antigravity fixture with 30 noisy steps/ and scratch/ dirs that must NOT be recursively walked
      const agConv = path.join(tmp, '.gemini', 'antigravity', 'brain', 'conv-cache-1')
      fs.mkdirSync(path.join(agConv, '.system_generated', 'logs'), { recursive: true })
      fs.mkdirSync(path.join(agConv, 'scratch'), { recursive: true })
      for (let i = 0; i < 30; i++) {
        fs.mkdirSync(path.join(agConv, '.system_generated', 'steps', `step-${i}`), { recursive: true })
      }
      fs.writeFileSync(
        path.join(agConv, '.system_generated', 'logs', 'transcript.jsonl'),
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: new Date(now - 4000).toISOString(), content: 'Command Working Directory: /tmp/demo\nAGY测试' }),
          JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(now - 1000).toISOString(), status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 2000, cache_read_tokens: 18000, output_tokens: 200 })
        ].join('\n') + '\n'
      )

      assert.ok(DISCOVERY_TTL_MS >= 60_000, `DISCOVERY_TTL_MS should be >= 60s, got ${DISCOVERY_TTL_MS}`)

      const s1 = await store.refresh(true, now)
      assert.equal(s1.length, 3)
      const st1 = store.getStats()
      assert.equal(st1.discoveryRuns, 1)
      // Must not have descended into the 30 steps/ subdirs
      assert.ok(st1.dirReaddirCount < 20, `expected < 20 readdirs, got ${st1.dirReaddirCount}`)

      // Within TTL: no full discovery re-run
      await store.refresh(false, now + 30_000)
      const st2 = store.getStats()
      assert.equal(st2.discoveryRuns, 1)

      // After TTL with unchanged directories: hits dir mtime cache with zero new readdirs
      await store.refresh(false, now + DISCOVERY_TTL_MS + 5_000)
      const st3 = store.getStats()
      assert.equal(st3.discoveryRuns, 2)
      assert.ok(st3.dirCacheHits > st2.dirCacheHits, 'expected directory mtime cache hits after TTL')
      assert.equal(st3.dirReaddirCount, st1.dirReaddirCount, 'expected zero new readdirs for unchanged directories')
    } finally {
      store.stop()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('hot-dir probe discovers newly created sessions before TTL expires and reads appends incrementally', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-hot-new-'))
    const now = Date.now()
    const dt = new Date(now)
    const y = String(dt.getFullYear())
    const m = String(dt.getMonth() + 1).padStart(2, '0')
    const d = String(dt.getDate()).padStart(2, '0')

    const focusedWs = '/tmp/active-project'
    const claudeProj = path.join(tmp, '.claude', 'projects', '-tmp-active-project')
    const codexDay = path.join(tmp, '.codex', 'sessions', y, m, d)
    const agBrain = path.join(tmp, '.gemini', 'antigravity', 'brain')
    fs.mkdirSync(claudeProj, { recursive: true })
    fs.mkdirSync(codexDay, { recursive: true })
    fs.mkdirSync(agBrain, { recursive: true })

    const store = new TranscriptStore(tmp, path.join(tmp, 'orca-data'), {
      discoveryTtlMs: 120_000,
      hotDirProbeMs: 1_000
    })

    try {
      const initial = await store.refresh(true, now, undefined, focusedWs)
      assert.equal(initial.length, 0)
      assert.equal(store.getStats().discoveryRuns, 1)

      // Ensure filesystem directory mtime advances cleanly on coarse-mtime filesystems
      const bumpTime = new Date(now + 2_000)
      const claudeFile = path.join(claudeProj, 'fresh-claude.jsonl')
      fs.writeFileSync(
        claudeFile,
        [
          JSON.stringify({ type: 'user', timestamp: new Date(now + 1000).toISOString(), cwd: focusedWs, message: { content: '新会话发现' } }),
          JSON.stringify({
            type: 'assistant',
            timestamp: new Date(now + 1500).toISOString(),
            message: { id: 'fc-1', model: 'claude-opus-5-5', stop_reason: 'tool_use', usage: { input_tokens: 500, cache_read_input_tokens: 10_000, output_tokens: 100 } }
          })
        ].join('\n') + '\n'
      )
      fs.utimesSync(claudeProj, bumpTime, bumpTime)

      const codexFile = path.join(codexDay, 'rollout-2026-01-01T00-00-00-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl')
      fs.writeFileSync(
        codexFile,
        [
          JSON.stringify({ timestamp: new Date(now + 1000).toISOString(), type: 'session_meta', payload: { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', cwd: focusedWs } }),
          JSON.stringify({
            timestamp: new Date(now + 1600).toISOString(),
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                model_context_window: 400_000,
                total_token_usage: { input_tokens: 8000, cached_input_tokens: 6000, output_tokens: 150, total_tokens: 8150 },
                last_token_usage: { input_tokens: 8000, cached_input_tokens: 6000, output_tokens: 150, total_tokens: 8150 }
              }
            }
          })
        ].join('\n') + '\n'
      )
      fs.utimesSync(codexDay, bumpTime, bumpTime)

      const agConvLogs = path.join(agBrain, 'fresh-ag-conv', '.system_generated', 'logs')
      fs.mkdirSync(agConvLogs, { recursive: true })
      fs.writeFileSync(
        path.join(agConvLogs, 'transcript.jsonl'),
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: new Date(now + 1000).toISOString(), content: `Command Working Directory: ${focusedWs}\n新AGY对话` }),
          JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(now + 1700).toISOString(), status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 1500, cache_read_tokens: 15_000, output_tokens: 200 })
        ].join('\n') + '\n'
      )
      fs.utimesSync(agBrain, bumpTime, bumpTime)

      // Refresh well before 120s TTL expires -> hot-dir probe should find all 3 immediately
      const found = await store.refresh(false, now + 5_000, undefined, focusedWs)
      assert.equal(store.getStats().discoveryRuns, 1, 'should not run full discovery before TTL')
      assert.ok(store.getStats().hotDirHits >= 1)
      assert.equal(found.length, 3)

      const claudeSess = found.find((s) => s.agent === 'claude')
      assert.ok(claudeSess)
      assert.equal(claudeSess?.title, '新会话发现')
      assert.equal(claudeSess?.contextUsed, 10_500)
      const bytesBeforeAppend = store.getStats().bytesReadTotal

      // Append one more turn and verify incremental read reads ONLY the appended bytes
      const appendLine =
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(now + 6_500).toISOString(),
          message: { id: 'fc-2', model: 'claude-opus-5-5', stop_reason: 'end_turn', usage: { input_tokens: 800, cache_read_input_tokens: 12_000, output_tokens: 250 } }
        }) + '\n'
      fs.appendFileSync(claudeFile, appendLine)
      const afterAppend = await store.refresh(false, now + 7_000, undefined, focusedWs)
      const updatedClaude = afterAppend.find((s) => s.agent === 'claude')!
      assert.equal(updatedClaude.contextUsed, 12_800)
      assert.equal(updatedClaude.turns.size, 2)
      assert.equal(updatedClaude.byteOffset, fs.statSync(claudeFile).size)
      assert.equal(
        store.getStats().bytesReadTotal - bytesBeforeAppend,
        Buffer.byteLength(appendLine, 'utf8'),
        'incremental append should only read newly appended bytes'
      )
    } finally {
      store.stop()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('large Codex file uses Head+Tail window, skips oversize junk lines, splits midnight usage accurately, and appends incrementally', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-large-codex-'))
    const now = Date.now()
    const midnight = new Date(now)
    midnight.setHours(0, 0, 0, 0)
    const midnightMs = midnight.getTime()
    // Ensure "now" is at least 10 minutes past midnight for the test clock
    const testNow = Math.max(now, midnightMs + 3_600_000)
    const dt = new Date(testNow)
    const codexDay = path.join(
      tmp,
      '.codex',
      'sessions',
      String(dt.getFullYear()),
      String(dt.getMonth() + 1).padStart(2, '0'),
      String(dt.getDate()).padStart(2, '0')
    )
    fs.mkdirSync(codexDay, { recursive: true })
    const filePath = path.join(
      codexDay,
      'rollout-2026-12-28T00-00-00-01a2b0df-ee3e-7020-af5c-6b2d41842ae4_01a2bbc4-25f6-74d3-981b-15fbda9993ef.jsonl'
    )

    // Pre-continuation cumulative baseline (must NOT be counted toward this file's tokens)
    let cumIn = 100_000
    let cumCache = 80_000
    let cumOut = 2_000
    let cumReason = 400
    let expectedTotal = 0
    let expectedYesterday = 0
    let expectedToday = 0

    const lines: string[] = []
    const makeTc = (tsMs: number, input: number, cached: number, output: number, reasoning: number): string => {
      cumIn += input
      cumCache += cached
      cumOut += output
      cumReason += reasoning
      const turnTotal = input + output
      expectedTotal += turnTotal
      if (tsMs < midnightMs) expectedYesterday += turnTotal
      else expectedToday += turnTotal
      return JSON.stringify({
        timestamp: new Date(tsMs).toISOString(),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 828_400,
            last_usage_includes_reasoning: true,
            total_token_usage: {
              input_tokens: cumIn,
              cached_input_tokens: cumCache,
              cache_write_input_tokens: 0,
              output_tokens: cumOut,
              reasoning_output_tokens: cumReason,
              total_tokens: cumIn + cumOut
            },
            last_token_usage: {
              input_tokens: input,
              cached_input_tokens: cached,
              cache_write_input_tokens: 0,
              output_tokens: output,
              reasoning_output_tokens: reasoning,
              total_tokens: turnTotal
            }
          }
        }
      })
    }

    const junkPayload = 'x'.repeat(18_000)
    const makeJunk = (tsMs: number): string =>
      JSON.stringify({
        timestamp: new Date(tsMs).toISOString(),
        type: 'response_item',
        payload: { type: 'custom_tool_call_output', output: junkPayload }
      })

    // Head: session_meta, turn_context, user title, first token_count (yesterday)
    const tStart = midnightMs - 4 * 3600_000
    lines.push(JSON.stringify({ timestamp: new Date(tStart).toISOString(), type: 'session_meta', payload: { id: '01a2b0df-ee3e-7020-af5c-6b2d41842ae4', cwd: '/tmp/codex-big' } }))
    lines.push(JSON.stringify({ timestamp: new Date(tStart + 1000).toISOString(), type: 'turn_context', payload: { cwd: '/tmp/codex-big', model: 'gpt-6.3-astra', effort: 'high' } }))
    lines.push(JSON.stringify({ timestamp: new Date(tStart + 2000).toISOString(), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '大文件尾部解析验证' }] } }))
    lines.push(makeTc(tStart + 5000, 10_000, 8_000, 300, 50))

    // Middle before midnight (with oversize junk lines > maxLineBytes=8KB)
    for (let i = 0; i < 16; i++) {
      const ts = midnightMs - (3.5 - i * 0.2) * 3600_000
      lines.push(makeJunk(ts - 1000))
      lines.push(makeTc(ts, 12_000, 10_000, 200, 40))
    }

    // Middle after midnight (today)
    for (let i = 0; i < 16; i++) {
      const ts = midnightMs + (i + 1) * 120_000
      lines.push(makeJunk(ts - 1000))
      lines.push(makeTc(ts, 15_000, 13_000, 250, 50))
    }

    // Tail: update_plan + final token_count + task_complete
    lines.push(
      JSON.stringify({
        timestamp: new Date(testNow - 5_000).toISOString(),
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'update_plan',
          arguments: JSON.stringify({
            plan: [
              { step: '目录缓存', status: 'completed' },
              { step: '尾部窗口', status: 'in_progress' }
            ]
          })
        }
      })
    )
    lines.push(makeTc(testNow - 2_000, 48_000, 45_000, 400, 80))
    lines.push(JSON.stringify({ timestamp: new Date(testNow - 1_000).toISOString(), type: 'event_msg', payload: { type: 'task_complete' } }))

    fs.writeFileSync(filePath, lines.join('\n') + '\n')
    const fileSize = fs.statSync(filePath).size

    const store = new TranscriptStore(tmp, path.join(tmp, 'orca-data'), {
      largeFileThresholdBytes: 32 * 1024,
      headWindowBytes: 8 * 1024,
      tailWindowBytes: 16 * 1024,
      maxLineBytes: 8 * 1024
    })

    try {
      const sessions = await store.refresh(true, testNow)
      assert.equal(sessions.length, 1)
      const sess = sessions[0]
      const stats = store.getStats()
      assert.equal(stats.tailWindowedReads, 1)
      assert.ok(stats.bytesReadTotal < fileSize, `expected bytesRead (${stats.bytesReadTotal}) < fileSize (${fileSize})`)
      assert.equal(sess.title, '大文件尾部解析验证')
      assert.equal(sess.cwd, '/tmp/codex-big')
      assert.equal(sess.model, 'gpt-6.3-astra')
      assert.equal(sess.state, 'done')
      assert.equal(sess.aiTodos.length, 2)

      const m = computeSessionMetrics(sess, testNow)
      assert.equal(m.contextUsed, 48_000)
      assert.equal(m.contextMax, 828_400)
      assert.equal(m.sessionUsage.total, expectedTotal)

      const todayDetail = emptyTokenDetail()
      const weekDetail = emptyTokenDetail()
      for (const t of sess.turns.values()) {
        if (t.endMs >= testNow - 7 * 24 * 3600_000) {
          addTurnToDetail(weekDetail, t)
          if (t.endMs >= midnightMs) addTurnToDetail(todayDetail, t)
        }
      }
      assert.equal(weekDetail.total, expectedTotal)
      assert.equal(todayDetail.total, expectedToday)
      assert.equal(weekDetail.total - todayDetail.total, expectedYesterday)

      // Append a brand-new live turn and verify exact incremental delta
      const nextLine = makeTc(testNow + 1_500, 52_000, 50_000, 500, 100) + '\n'
      fs.appendFileSync(filePath, nextLine)
      await store.refresh(false, testNow + 2_000)
      const mAfter = computeSessionMetrics(sess, testNow + 2_000)
      assert.equal(mAfter.contextUsed, 52_000)
      assert.equal(mAfter.sessionUsage.total, expectedTotal)
    } finally {
      store.stop()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('large Codex file adaptive tail fallback recovers context behind huge EOF tool output', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-codex-fallback-'))
    const now = Date.now()
    const dt = new Date(now)
    const codexDay = path.join(
      tmp,
      '.codex',
      'sessions',
      String(dt.getFullYear()),
      String(dt.getMonth() + 1).padStart(2, '0'),
      String(dt.getDate()).padStart(2, '0')
    )
    fs.mkdirSync(codexDay, { recursive: true })
    const filePath = path.join(codexDay, 'rollout-2026-12-28T01-00-00-bbbbbbbb-cccc-dddd-eeee-ffffffffffff.jsonl')

    const lines = [
      JSON.stringify({ timestamp: new Date(now - 60_000).toISOString(), type: 'session_meta', payload: { id: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff', cwd: '/tmp/fb' } }),
      JSON.stringify({ timestamp: new Date(now - 59_000).toISOString(), type: 'turn_context', payload: { cwd: '/tmp/fb', model: 'gpt-6.2-astra' } }),
      JSON.stringify({
        timestamp: new Date(now - 58_000).toISOString(),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 828_400,
            total_token_usage: { input_tokens: 20_000, cached_input_tokens: 18_000, output_tokens: 200, total_tokens: 20_200 },
            last_token_usage: { input_tokens: 20_000, cached_input_tokens: 18_000, output_tokens: 200, total_tokens: 20_200 }
          }
        }
      }),
      // Padding before final turn
      JSON.stringify({ timestamp: new Date(now - 30_000).toISOString(), type: 'event_msg', payload: { type: 'item_completed', data: 'a'.repeat(40_000) } }),
      // Final token_count sits ~45KB before EOF (outside initial 16KB tail window)
      JSON.stringify({
        timestamp: new Date(now - 5_000).toISOString(),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 828_400,
            total_token_usage: { input_tokens: 90_000, cached_input_tokens: 85_000, output_tokens: 500, total_tokens: 90_500 },
            last_token_usage: { input_tokens: 70_000, cached_input_tokens: 67_000, output_tokens: 300, total_tokens: 70_300 }
          }
        }
      }),
      // Giant 45KB tool output right at EOF
      JSON.stringify({ timestamp: new Date(now - 1_000).toISOString(), type: 'response_item', payload: { type: 'custom_tool_call_output', output: 'z'.repeat(45_000) } })
    ]
    fs.writeFileSync(filePath, lines.join('\n') + '\n')

    const store = new TranscriptStore(tmp, path.join(tmp, 'orca-data'), {
      largeFileThresholdBytes: 32 * 1024,
      headWindowBytes: 8 * 1024,
      tailWindowBytes: 16 * 1024,
      maxTailFallbackBytes: 128 * 1024,
      maxLineBytes: 8 * 1024
    })

    try {
      const sessions = await store.refresh(true, now)
      assert.equal(sessions.length, 1)
      const m = computeSessionMetrics(sessions[0], now)
      assert.equal(m.contextUsed, 70_000)
      assert.equal(m.sessionUsage.total, 90_500)
      assert.ok(store.getStats().oversizeLinesSkipped >= 1)
    } finally {
      store.stop()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('large Claude file loads tail immediately, streams middle usage in background, skips oversize lines, and resets on truncation', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-large-claude-'))
    const now = Date.now()
    const proj = path.join(tmp, '.claude', 'projects', '-tmp-big-claude')
    fs.mkdirSync(proj, { recursive: true })
    const filePath = path.join(proj, 'big-session.jsonl')

    const lines: string[] = []
    let expectedTotal = 0
    const addAssistant = (id: string, tsMs: number, input: number, cacheRead: number, output: number, extraContent: unknown[] = [], stopReason = 'tool_use'): void => {
      lines.push(
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(tsMs).toISOString(),
          cwd: '/tmp/big-claude',
          message: {
            id,
            model: 'claude-opus-5-5',
            stop_reason: stopReason,
            content: extraContent,
            usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 0, output_tokens: output }
          }
        })
      )
    }

    // Head
    lines.push(JSON.stringify({ type: 'user', timestamp: new Date(now - 60_000).toISOString(), cwd: '/tmp/big-claude', message: { content: '大型日志性能优化' } }))
    addAssistant('head-1', now - 59_000, 1_000, 10_000, 100)
    expectedTotal += 11_100

    // Middle: oversize attachments + streaming duplicate message id (final chunk has larger output)
    for (let i = 0; i < 6; i++) {
      lines.push(JSON.stringify({ type: 'attachment', timestamp: new Date(now - 50_000 + i * 2000).toISOString(), content: 'b'.repeat(20_000) }))
      // Earlier partial streaming chunk for same msg id
      addAssistant(`mid-${i}`, now - 49_000 + i * 2000, 2_000, 20_000, 10)
      // Final chunk for same msg id
      addAssistant(`mid-${i}`, now - 48_500 + i * 2000, 2_000, 20_000, 300)
      expectedTotal += 22_300
    }

    // Tail: latest state waiting on AskUserQuestion + TodoWrite
    addAssistant(
      'tail-final',
      now - 2_000,
      5_000,
      120_000,
      500,
      [
        {
          type: 'tool_use',
          name: 'TodoWrite',
          input: {
            todos: [
              { content: '流式读取', status: 'completed' },
              { content: '验证测试', status: 'in_progress' }
            ]
          }
        },
        {
          type: 'tool_use',
          name: 'AskUserQuestion',
          input: { questions: [{ question: '确认合入吗？' }] }
        }
      ],
      'tool_use'
    )
    expectedTotal += 125_500

    fs.writeFileSync(filePath, lines.join('\n') + '\n')
    const fileSize = fs.statSync(filePath).size

    const store = new TranscriptStore(tmp, path.join(tmp, 'orca-data'), {
      largeFileThresholdBytes: 32 * 1024,
      headWindowBytes: 8 * 1024,
      tailWindowBytes: 16 * 1024,
      maxLineBytes: 8 * 1024
    })

    try {
      // Phase 1: instant Head+Tail load
      const sessions = await store.refresh(true, now)
      assert.equal(sessions.length, 1)
      const sess = sessions[0]
      assert.equal(store.getStats().tailWindowedReads, 1)
      assert.ok(store.getStats().bytesReadTotal < fileSize, 'Phase 1 should skip reading full file synchronously')
      assert.equal(sess.title, '大型日志性能优化')
      assert.equal(sess.contextUsed, 125_000)
      assert.equal(sess.state, 'waiting')
      assert.equal(sess.waitingReason, '确认合入吗？')
      assert.equal(sess.aiTodos.length, 2)

      // Phase 2: background streaming middle usage completes without corrupting fresher tail state
      await store.waitForBackground()
      const m = computeSessionMetrics(sess, now)
      assert.equal(m.sessionUsage.total, expectedTotal)
      assert.equal(sess.contextUsed, 125_000)
      assert.equal(sess.state, 'waiting')
      assert.equal(sess.waitingReason, '确认合入吗？')
      assert.equal(sess.aiTodos.length, 2)
      assert.ok(store.getStats().oversizeLinesSkipped >= 6)

      // Truncation/rewrite resets cleanly with a fresh ParsedSession instance
      fs.writeFileSync(
        filePath,
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(now + 1_000).toISOString(),
          cwd: '/tmp/big-claude',
          message: { id: 'reset-1', model: 'claude-opus-5-5', stop_reason: 'end_turn', usage: { input_tokens: 400, cache_read_input_tokens: 3_600, output_tokens: 50 } }
        }) + '\n'
      )
      const afterReset = await store.refresh(false, now + 2_000)
      assert.equal(afterReset.length, 1)
      const resetSess = afterReset[0]
      assert.notEqual(resetSess, sess)
      assert.equal(resetSess.contextUsed, 4_000)
      assert.equal(resetSess.turns.size, 1)
      assert.equal(resetSess.state, 'done')
    } finally {
      store.stop()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('large Antigravity file loads tail immediately and finishes historical usage in background', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-large-ag-'))
    const now = Date.now()
    const logsDir = path.join(tmp, '.gemini', 'antigravity', 'brain', 'ag-big-1', '.system_generated', 'logs')
    fs.mkdirSync(logsDir, { recursive: true })
    const filePath = path.join(logsDir, 'transcript.jsonl')

    const lines: string[] = []
    let expectedTotal = 0
    lines.push(
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: new Date(now - 60_000).toISOString(),
        content: 'Command Working Directory: /tmp/ag-repo\n<USER_REQUEST>AGY大日志测试</USER_REQUEST>'
      })
    )

    let step = 1
    for (let i = 0; i < 6; i++) {
      lines.push(JSON.stringify({ step_index: step++, type: 'PLANNER_RESPONSE', created_at: new Date(now - 50_000 + i * 3000).toISOString(), status: 'DONE', model: 'gemini-4-neon-xhigh', input_tokens: 2_000, cache_read_tokens: 18_000, output_tokens: 300, thoughts_tokens: 100 }))
      expectedTotal += 20_400
      lines.push(JSON.stringify({ step_index: step++, type: 'GENERIC', created_at: new Date(now - 49_000 + i * 3000).toISOString(), status: 'DONE', content: 'g'.repeat(18_000) }))
    }

    lines.push(
      JSON.stringify({
        step_index: step++,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 2_000).toISOString(),
        status: 'DONE',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 5_000,
        cache_read_tokens: 95_000,
        output_tokens: 400,
        thoughts_tokens: 100,
        tool_calls: [{ name: 'update_steps', args: { steps: [{ title: '完成优化', status: 'done' }] } }]
      })
    )
    expectedTotal += 100_500

    fs.writeFileSync(filePath, lines.join('\n') + '\n')

    const store = new TranscriptStore(tmp, path.join(tmp, 'orca-data'), {
      largeFileThresholdBytes: 32 * 1024,
      headWindowBytes: 8 * 1024,
      tailWindowBytes: 16 * 1024,
      maxLineBytes: 8 * 1024
    })

    try {
      const sessions = await store.refresh(true, now)
      assert.equal(sessions.length, 1)
      const sess = sessions[0]
      assert.equal(store.getStats().tailWindowedReads, 1)
      assert.equal(sess.title, 'AGY大日志测试')
      assert.equal(sess.cwd, '/tmp/ag-repo')
      assert.equal(sess.contextUsed, 100_000)
      assert.equal(sess.aiTodos.length, 1)

      await store.waitForBackground()
      const m = computeSessionMetrics(sess, now)
      assert.equal(m.sessionUsage.total, expectedTotal)
      assert.equal(sess.contextUsed, 100_000)
      assert.ok(store.getStats().oversizeLinesSkipped >= 5)
    } finally {
      store.stop()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('Codex midnight binary search crosses >256KB compacted line without discarding right half (regression)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-codex-bigline-bsearch-'))
    const now = Date.now()
    const midnight = new Date(now)
    midnight.setHours(0, 0, 0, 0)
    const midnightMs = midnight.getTime()
    const testNow = Math.max(now, midnightMs + 3_600_000)
    const dt = new Date(testNow)
    const codexDay = path.join(
      tmp,
      '.codex',
      'sessions',
      String(dt.getFullYear()),
      String(dt.getMonth() + 1).padStart(2, '0'),
      String(dt.getDate()).padStart(2, '0')
    )
    fs.mkdirSync(codexDay, { recursive: true })
    const filePath = path.join(codexDay, 'rollout-2026-12-28T00-00-00-12345678-1111-2222-3333-444444444444.jsonl')

    let cumIn = 0
    let cumOut = 0
    let expTotal = 0
    let expToday = 0
    const lines: string[] = []

    const pushTc = (tsMs: number, inp: number, out: number): void => {
      cumIn += inp
      cumOut += out
      const tot = inp + out
      expTotal += tot
      if (tsMs >= midnightMs) expToday += tot
      lines.push(
        JSON.stringify({
          timestamp: new Date(tsMs).toISOString(),
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              model_context_window: 828_400,
              total_token_usage: { input_tokens: cumIn, cached_input_tokens: 0, output_tokens: cumOut, total_tokens: cumIn + cumOut },
              last_token_usage: { input_tokens: inp, cached_input_tokens: 0, output_tokens: out, total_tokens: tot }
            }
          }
        })
      )
    }

    const tStart = midnightMs - 6 * 3600_000
    lines.push(JSON.stringify({ timestamp: new Date(tStart).toISOString(), type: 'session_meta', payload: { id: '12345678-1111-2222-3333-444444444444', cwd: '/tmp/bigline' } }))
    pushTc(tStart + 1000, 60_000, 1_100)
    // Pad head so first token_count sits inside Head while the 2 MB compacted line sits right over binary search mid
    lines.push(JSON.stringify({ timestamp: new Date(tStart + 2000).toISOString(), type: 'event_msg', payload: { type: 'item_completed', data: 'h'.repeat(70_000) } }))

    // Giant 2 MB compacted line in yesterday's segment (guarantees initial binary-search mid lands inside it)
    lines.push(
      JSON.stringify({
        timestamp: new Date(midnightMs - 4 * 3600_000).toISOString(),
        type: 'compacted',
        payload: { message: '', replacement_history: 'c'.repeat(2 * 1024 * 1024) }
      })
    )

    // 15 yesterday token_count turns AFTER the 2 MB compacted line (must NOT be misattributed to today!)
    for (let i = 0; i < 15; i++) {
      const ts = midnightMs - (3 - i * 0.15) * 3600_000
      lines.push(JSON.stringify({ timestamp: new Date(ts - 500).toISOString(), type: 'event_msg', payload: { type: 'item_completed', data: 'y'.repeat(40_000) } }))
      pushTc(ts, 100_000, 1_000)
    }

    // Today turns
    for (let i = 0; i < 5; i++) {
      const ts = midnightMs + (i + 1) * 300_000
      lines.push(JSON.stringify({ timestamp: new Date(ts - 500).toISOString(), type: 'event_msg', payload: { type: 'item_completed', data: 't'.repeat(80_000) } }))
      pushTc(ts, 47_000, 100)
    }

    fs.writeFileSync(filePath, lines.join('\n') + '\n')

    const store = new TranscriptStore(tmp, path.join(tmp, 'orca-data'), {
      largeFileThresholdBytes: 512 * 1024,
      headWindowBytes: 64 * 1024,
      tailWindowBytes: 64 * 1024
    })

    try {
      const sessions = await store.refresh(true, testNow)
      assert.equal(sessions.length, 1)
      const sess = sessions[0]
      const m = computeSessionMetrics(sess, testNow)
      assert.equal(m.sessionUsage.total, expTotal)

      let gotToday = 0
      for (const t of sess.turns.values()) {
        if (t.endMs >= midnightMs) gotToday += t.total
      }
      assert.equal(gotToday, expToday, `today mismatch: got ${gotToday}, expected ${expToday}`)
    } finally {
      store.stop()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('Codex midnight binary search final scan does not skip line-aligned token_count at lo (regression)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-codex-lo-align-'))
    const now = Date.now()
    const midnight = new Date(now)
    midnight.setHours(0, 0, 0, 0)
    const midnightMs = midnight.getTime()
    const testNow = Math.max(now, midnightMs + 3_600_000)
    const dt = new Date(testNow)
    const codexDay = path.join(
      tmp,
      '.codex',
      'sessions',
      String(dt.getFullYear()),
      String(dt.getMonth() + 1).padStart(2, '0'),
      String(dt.getDate()).padStart(2, '0')
    )
    fs.mkdirSync(codexDay, { recursive: true })
    const filePath = path.join(codexDay, 'rollout-2026-12-28T00-00-00-22345678-1111-2222-3333-444444444444.jsonl')

    let cumIn = 0
    let cumOut = 0
    let expTotal = 0
    let expToday = 0
    const lines: string[] = []

    const pushTc = (tsMs: number, inp: number, out: number): void => {
      cumIn += inp
      cumOut += out
      const tot = inp + out
      expTotal += tot
      if (tsMs >= midnightMs) expToday += tot
      lines.push(
        JSON.stringify({
          timestamp: new Date(tsMs).toISOString(),
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              model_context_window: 828_400,
              total_token_usage: { input_tokens: cumIn, cached_input_tokens: 0, output_tokens: cumOut, total_tokens: cumIn + cumOut },
              last_token_usage: { input_tokens: inp, cached_input_tokens: 0, output_tokens: out, total_tokens: tot }
            }
          }
        })
      )
    }

    // Build ~202 KB file so probeCodexAtOffset stops on the penultimate yesterday token_count,
    // leaving `lo = probe.endOffset` byte-aligned on the final 505,000-token yesterday line.
    const tStart = midnightMs - 5 * 3600_000
    lines.push(JSON.stringify({ timestamp: new Date(tStart).toISOString(), type: 'session_meta', payload: { id: '22345678-1111-2222-3333-444444444444', cwd: '/tmp/loalign' } }))
    pushTc(tStart + 1000, 10_000, 100)
    lines.push(JSON.stringify({ timestamp: new Date(tStart + 2000).toISOString(), type: 'event_msg', payload: { type: 'item_completed', data: 'a'.repeat(100_000) } }))
    // Penultimate yesterday token_count right around midpoint
    pushTc(midnightMs - 60_000, 15_000, 200)
    // Final yesterday token_count immediately following (no padding in between!)
    pushTc(midnightMs - 10_000, 500_000, 5_000)
    // Padding after midnight so Tail sits past midnight
    lines.push(JSON.stringify({ timestamp: new Date(midnightMs + 60_000).toISOString(), type: 'event_msg', payload: { type: 'item_completed', data: 'b'.repeat(90_000) } }))
    pushTc(testNow - 2_000, 20_000, 500)

    fs.writeFileSync(filePath, lines.join('\n') + '\n')

    const store = new TranscriptStore(tmp, path.join(tmp, 'orca-data'), {
      largeFileThresholdBytes: 32 * 1024,
      headWindowBytes: 8 * 1024,
      tailWindowBytes: 16 * 1024
    })

    try {
      const sessions = await store.refresh(true, testNow)
      assert.equal(sessions.length, 1)
      const sess = sessions[0]
      const m = computeSessionMetrics(sess, testNow)
      assert.equal(m.sessionUsage.total, expTotal)

      let gotToday = 0
      for (const t of sess.turns.values()) {
        if (t.endMs >= midnightMs) gotToday += t.total
      }
      assert.equal(gotToday, expToday, `today mismatch: got ${gotToday}, expected ${expToday}`)
    } finally {
      store.stop()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('concurrent truncation during middle scan neither drops sibling middle tasks nor pollutes reset session (regression)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-trunc-race-'))
    const now = Date.now()
    const proj = path.join(tmp, '.claude', 'projects', '-tmp-race')
    fs.mkdirSync(proj, { recursive: true })

    const makeBigClaudeFile = (filePath: string, prefix: string, mtimeMs: number): number => {
      const lines: string[] = []
      let total = 0
      lines.push(JSON.stringify({ type: 'user', timestamp: new Date(mtimeMs - 60_000).toISOString(), cwd: '/tmp/race', message: { content: `${prefix} 标题` } }))
      lines.push(JSON.stringify({ type: 'assistant', timestamp: new Date(mtimeMs - 59_000).toISOString(), cwd: '/tmp/race', message: { id: `${prefix}-head`, model: 'claude-opus-5-5', stop_reason: 'tool_use', usage: { input_tokens: 1000, cache_read_input_tokens: 4000, output_tokens: 100 } } }))
      total += 5_100
      // Include a 2.2 MB single line in the middle (> 1 MB BACKGROUND_MIDDLE_CHUNK_BUDGET_BYTES)
      // to also exercise `stillSkipping` persistence across multi-chunk middle scans.
      lines.push(JSON.stringify({ type: 'attachment', timestamp: new Date(mtimeMs - 40_000).toISOString(), content: 'm'.repeat(2_200_000) }))
      for (let i = 0; i < 4; i++) {
        lines.push(JSON.stringify({ type: 'attachment', timestamp: new Date(mtimeMs - 30_000 + i * 1000).toISOString(), content: 'p'.repeat(16_000) }))
        lines.push(JSON.stringify({ type: 'assistant', timestamp: new Date(mtimeMs - 29_500 + i * 1000).toISOString(), cwd: '/tmp/race', message: { id: `${prefix}-mid-${i}`, model: 'claude-opus-5-5', stop_reason: 'tool_use', usage: { input_tokens: 2000, cache_read_input_tokens: 8000, output_tokens: 200 } } }))
        total += 10_200
      }
      lines.push(JSON.stringify({ type: 'assistant', timestamp: new Date(mtimeMs - 1000).toISOString(), cwd: '/tmp/race', message: { id: `${prefix}-tail`, model: 'claude-opus-5-5', stop_reason: 'end_turn', usage: { input_tokens: 3000, cache_read_input_tokens: 17_000, output_tokens: 300 } } }))
      total += 20_300
      fs.writeFileSync(filePath, lines.join('\n') + '\n')
      fs.utimesSync(filePath, new Date(mtimeMs), new Date(mtimeMs))
      return total
    }

    const fileA = path.join(proj, 'file-a.jsonl')
    const fileB = path.join(proj, 'file-b.jsonl')
    makeBigClaudeFile(fileB, 'B', now - 5_000)

    const store = new TranscriptStore(tmp, path.join(tmp, 'orca-data'), {
      discoveryTtlMs: 120_000,
      hotDirProbeMs: 1_000,
      largeFileThresholdBytes: 32 * 1024,
      headWindowBytes: 8 * 1024,
      tailWindowBytes: 16 * 1024,
      maxLineBytes: 8 * 1024
    })

    try {
      // 1. Discover fileB first so pendingMiddleScans is deterministically [taskB]
      const initial = await store.refresh(true, now, undefined, '/tmp/race')
      assert.equal(initial.length, 1)
      const oldSessB = initial[0]
      assert.equal(oldSessB.filePath, fileB)

      // 2. Add fileA via hot-dir probe so pendingMiddleScans is deterministically [taskB, taskA]
      const expectedA = makeBigClaudeFile(fileA, 'A', now + 2_000)
      const bump = new Date(now + 2_000)
      fs.utimesSync(proj, bump, bump)
      const withBoth = await store.refresh(false, now + 5_000, undefined, '/tmp/race')
      assert.equal(withBoth.length, 2)

      // 3. Concurrently start draining (runs taskB at index 0) AND truncate fileB while taskB is in flight
      const drainPromise = store.waitForBackground()
      fs.writeFileSync(
        fileB,
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(now + 6_000).toISOString(),
          cwd: '/tmp/race',
          message: { id: 'B-reset', model: 'claude-opus-5-5', stop_reason: 'end_turn', usage: { input_tokens: 500, cache_read_input_tokens: 2500, output_tokens: 50 } }
        }) + '\n'
      )
      fs.utimesSync(fileB, new Date(now + 6_000), new Date(now + 6_000))
      await store.refresh(false, now + 6_000, undefined, '/tmp/race')
      await drainPromise
      await store.waitForBackground()

      const finalSessions = await store.refresh(false, now + 7_000, undefined, '/tmp/race')
      const finalA = finalSessions.find((s) => s.filePath === fileA)
      const finalB = finalSessions.find((s) => s.filePath === fileB)
      assert.ok(finalA)
      assert.ok(finalB)
      assert.notEqual(finalB, oldSessB, 'truncated session should be replaced with a fresh instance')
      // Sibling fileA must have completed its entire middle scan (including past the 2.2 MB line!)
      assert.equal(computeSessionMetrics(finalA!, now + 7_000).sessionUsage.total, expectedA)
      // Truncated fileB must contain ONLY its new 3,050-token turn, unpolluted by pre-truncation middle turns
      assert.equal(finalB?.turns.size, 1)
      assert.equal(computeSessionMetrics(finalB!, now + 7_000).sessionUsage.total, 3_050)
    } finally {
      store.stop()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
