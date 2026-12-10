import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Turn } from '../types'

// english-by-default 的侧边栏:把每一轮英文重写的判定画成一张卡片 ——
// 两个分数(准确性 / 地道性)、没过线时的提示、更地道的说法。
// 数据来自 ebd 的 hook 追加的 turns.jsonl($EBD_HOME 或 ~/.english-by-default)。

const PANE = 'ebd-turns'
const TITLE = 'English turns'
const SHOWN = 50
const TAIL_BYTES = 128 * 1024

const turns = atom({ plugin: 'ebd-sidebar', key: 'turns' } as const, [], {
  shape: 'turns-1',
})

// 只取最后一段;从中间切开时丢掉第一行残片
export function parseTail(text: string, isCut: boolean): Turn[] {
  const lines = text.split('\n')
  if (isCut) lines.shift()
  const out: Turn[] = []
  for (const line of lines) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (row && typeof row.ts === 'number') out.push(row)
    } catch {
      // 半行或坏行:跳过
    }
  }

  return out.slice(-SHOWN)
}

function scoreText(n: number | null): string {
  return typeof n === 'number' ? String(n) : '-'
}

function average(list: Turn[], field: 'accuracy' | 'naturalScore'): string {
  const nums = list.map(t => t[field]).filter((n): n is number => typeof n === 'number')
  if (nums.length === 0) return '-'

  return String(Math.round(nums.reduce((a, b) => a + b, 0) / nums.length))
}

function clock(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')

  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'ebd-sidebar',
      description: 'Show english-by-default rewrite rounds in a pane',
    })
    void $.ui.open({ id: PANE, title: TITLE })

    const home =
      (await $.env.get('EBD_HOME')) ||
      `${(await $.env.get('HOME')) ?? ''}/.english-by-default`
    const file = `${home}/turns.jsonl`
    let seenSize = -1
    let seenMtime = -1

    const poll = async () => {
      let size: number
      let mtimeMs: number
      try {
        ;({ size, mtimeMs } = await $.fs.stat(file))
      } catch {
        return // 还没有任何一轮
      }
      if (size === seenSize && mtimeMs === seenMtime) return
      seenSize = size
      seenMtime = mtimeMs
      const offset = Math.max(0, size - TAIL_BYTES)
      const text = (await $.fs.read(file, { offset, length: size - offset })) as string
      const list = parseTail(text, offset > 0)
      await update($, turns, () => list)
    }
    await poll()
    $.clock.every(1500, () => {
      void poll()
    })

    return next(e)
  })

  on('command.run', { command: 'ebd-sidebar' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })

    return { text: 'english-by-default pane opened.' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const list = await read($, turns)
    if (list.length === 0) {
      return (
        <Box flexDirection="column">
          <Text dimColor>No rewrite rounds yet.</Text>
          <Text dimColor>Type a non-English prompt and rewrite it in English.</Text>
        </Box>
      )
    }

    const passed = list.filter(t => t.passed).length
    const room = Math.max(1, Math.floor(((e.viewport?.rows ?? 24) - 3) / 5))
    const newest = list.slice(-room).reverse()

    return (
      <Box flexDirection="column">
        <Text bold>
          accuracy {average(list, 'accuracy')} · naturalness {average(list, 'naturalScore')}
        </Text>
        <Text dimColor>
          {passed}/{list.length} rounds passed
        </Text>
        {newest.map(t => (
          <Box flexDirection="column" borderStyle="round" paddingX={1} marginTop={1}>
            <Text color={t.passed ? 'success' : 'error'}>
              {t.passed ? '✓' : '✗'} accuracy {scoreText(t.accuracy)} · naturalness{' '}
              {scoreText(t.naturalScore)}
              <Text dimColor> {clock(t.ts)}</Text>
            </Text>
            <Text dimColor wrap="truncate-end">
              {t.original}
            </Text>
            <Text>→ {t.text}</Text>
            {!t.passed && t.hint ? <Text color="warning">hint: {t.hint}</Text> : null}
            {t.naturalHint ? <Text color="suggestion">more natural: {t.naturalHint}</Text> : null}
          </Box>
        ))}
      </Box>
    )
  })
}
