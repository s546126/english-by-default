import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Turn } from '../types'

// english-by-default 的侧边栏,做法同 termwise:一个停靠在侧边的 pane 列出
// 本会话每一轮英文重写(准确性 / 地道性两个分数、没过线时的提示、更地道
// 的说法),提示栏上方一行显示最新一轮。数据来自 ebd 的 UserPromptSubmit
// hook 追加的 turns.jsonl,按本会话的 session id 过滤。

const PANE = 'ebd-sidebar'
const TITLE = '英文重写'
const KEEP_TURNS = 30
const TAIL_BYTES = 128 * 1024
const POLL_MS = 1500

// Turn 的字段变了就改 tag:之前存的值会读成 []。
const turns = atom({ plugin: 'ebd-sidebar', key: 'turns' } as const, [], {
  shape: 'turns-2',
})
const isBandHidden = atom({ plugin: 'ebd-sidebar', key: 'isBandHidden' } as const, false)
const clearedAt = atom({ plugin: 'ebd-sidebar', key: 'clearedAt' } as const, 0)

// 只取文件最后一段;从中间切开时丢掉第一行残片。sessionId 给了就只留本会话的。
export function parseTail(text: string, isCut: boolean, sessionId?: string): Turn[] {
  const lines = text.split('\n')
  if (isCut) lines.shift()
  const out: Turn[] = []
  for (const line of lines) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (!row || typeof row.ts !== 'number') continue
      if (sessionId && row.sessionId !== sessionId) continue
      out.push(row)
    } catch {
      // 半行或坏行:跳过
    }
  }

  return out.slice(-KEEP_TURNS)
}

// transcript 文件名就是 session id,和 hook 输入里的 session_id 一致
export function sessionIdOf(transcriptPath: string): string {
  return (transcriptPath.split('/').pop() ?? '').replace(/\.jsonl$/, '')
}

function score(n: number | null): string {
  return typeof n === 'number' ? String(n) : '-'
}

function average(list: Turn[], field: 'accuracy' | 'naturalScore'): string {
  const nums = list.map(t => t[field]).filter((n): n is number => typeof n === 'number')
  if (nums.length === 0) return '-'

  return String(Math.round(nums.reduce((a, b) => a + b, 0) / nums.length))
}

export function scoresLine(t: Turn): string {
  return `${t.passed ? '✓' : '✗'} 准确性 ${score(t.accuracy)} · 地道性 ${score(t.naturalScore)}`
}

// 提示栏上方那一行:没通过 → 提示;通过了但不够地道 → 更地道的说法
export function bandLine(t: Turn): string {
  if (!t.passed) return `${scoresLine(t)} · 提示:${t.hint || '再想想原文的每个要求'}`
  if (t.naturalHint) return `${scoresLine(t)} · 更地道:${t.naturalHint}`

  return scoresLine(t)
}

async function dataDir($: EngineInterface, configured: string): Promise<string> {
  if (configured) return configured.replace(/\/+$/, '')
  const env = await $.env.get('EBD_HOME')
  if (env) return env

  return `${(await $.env.get('HOME')) ?? ''}/.english-by-default`
}

// 轮询游标,不画到界面上;reload 后从头读一遍即可
const cursor = { size: -1, mtimeMs: -1 }

async function refresh($: EngineInterface, file: string, sessionId: string) {
  let size: number
  let mtimeMs: number
  try {
    ;({ size, mtimeMs } = await $.fs.stat(file))
  } catch {
    return // 还没有任何一轮
  }
  if (size === cursor.size && mtimeMs === cursor.mtimeMs) return
  cursor.size = size
  cursor.mtimeMs = mtimeMs
  const offset = Math.max(0, size - TAIL_BYTES)
  const text = (await $.fs.read(file, { offset, length: size - offset })) as string
  const list = parseTail(text, offset > 0, sessionId)
  await update($, turns, () => list)
}

export const register: Register = (on, options) => {
  const configuredDir = String(options.dataDir || '')
  const autoOpen = options.autoOpenPane !== false

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'ebd-sidebar',
      description: '英文重写 pane:/ebd-sidebar [open|close|band|clear]',
    })
    if (autoOpen) void $.ui.open({ id: PANE, title: TITLE })

    const file = `${await dataDir($, configuredDir)}/turns.jsonl`
    const sessionId = sessionIdOf((await $.session.info()).transcriptPath)
    cursor.size = -1
    await refresh($, file, sessionId)
    $.clock.every(POLL_MS, () => {
      void refresh($, file, sessionId)
    })

    return next(e)
  })

  on('command.run', { command: 'ebd-sidebar' }, async ($, e) => {
    const arg = e.args.trim()
    if (arg === 'close') {
      await $.ui.close({ id: PANE })
      return { text: '英文重写 pane 已关闭。' }
    }
    if (arg === 'band') {
      const hidden = await update($, isBandHidden, v => !v)
      return { text: hidden ? '已隐藏提示栏上方的重写行。' : '已显示提示栏上方的重写行。' }
    }
    if (arg === 'clear') {
      const now = await $.clock.now()
      await update($, clearedAt, () => now)
      return { text: '已清空本会话的重写记录(turns.jsonl 不变)。' }
    }
    const opened = await $.ui.open({ id: PANE, title: TITLE })
    return {
      text: opened.isPlaced ? '英文重写 pane 已打开。' : `英文重写 pane 暂未显示:${opened.reason}`,
    }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || e.props.isWorking || (await read($, isBandHidden))) return next(e)
    const since = await read($, clearedAt)
    const last = (await read($, turns)).filter(t => t.ts > since).at(-1)
    // 只有"还在改"(没通过)或者有更地道的说法时才占这一行
    if (!last || (last.passed && !last.naturalHint)) return next(e)

    const { Box, Button, Text } = $.ui.resolve(e)
    return (
      <Box>
        <Text color={last.passed ? 'cyan' : 'yellow'}>重写 </Text>
        <Text dimColor wrap="truncate-end">{bandLine(last)} </Text>
        <Button key="hide-band" label="x" onPress={() => update($, isBandHidden, () => true)} />
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const since = await read($, clearedAt)
    const list = (await read($, turns)).filter(t => t.ts > since)

    if (list.length === 0) {
      return (
        <Box flexDirection="column">
          <Text dimColor>用非英文提问、再用英文重写后,这里列出每一轮的两个分数。</Text>
          <Text dimColor>/ebd-sidebar band 切换提示栏上方的一行。</Text>
        </Box>
      )
    }

    const passed = list.filter(t => t.passed).length
    const room = Math.max(1, Math.floor(((e.viewport?.rows ?? 24) - 3) / 5))
    const shown = list.slice(-room).reverse()

    return (
      <Box flexDirection="column">
        <Text bold>
          均分 准确性 {average(list, 'accuracy')} · 地道性 {average(list, 'naturalScore')}
        </Text>
        <Text dimColor>
          {list.length} 轮,{passed} 轮通过
        </Text>
        <Text> </Text>
        {shown.map((t, i) => (
          <Box flexDirection="column" key={`${t.ts}`}>
            <Text color={t.passed ? 'green' : 'red'}>
              {scoresLine(t)}
              <Text dimColor> {i === 0 ? '最新' : `之前第 ${i} 轮`}</Text>
            </Text>
            <Text dimColor wrap="truncate-end">
              原文:{t.original}
            </Text>
            <Text dimColor={i > 0}>英文:{t.text}</Text>
            {!t.passed && t.hint ? <Text color="yellow">提示:{t.hint}</Text> : null}
            {t.naturalHint ? <Text color="cyan">更地道:{t.naturalHint}</Text> : null}
            <Text> </Text>
          </Box>
        ))}
      </Box>
    )
  })
}
