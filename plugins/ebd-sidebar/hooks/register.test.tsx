import { expect, mock, test } from 'claude-code/testing'

import { bandLine, parseTail, sessionIdOf } from './register'

const PANE = {
  plugin: 'ebd-sidebar',
  component: 'Pane',
  requestId: 'ebd-sidebar',
  props: {
    title: '英文重写',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const BAND = {
  plugin: 'ebd-sidebar',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 3,
    bodyColumns: 120,
    scroll: { offset: 0, bodyRows: 3 },
    view: {},
  },
} as const

const FAIL = {
  ts: 1765350000000, source: 'claude-code', sessionId: 's1', original: '帮我重构并补测试', text: 'refactor it',
  passed: false, accuracy: 12, naturalScore: 30, hint: '漏了测试的要求',
  naturalHint: 'Please refactor it.', via: 'systemone', stage2: true,
}
const PASS = {
  ts: 1765350060000, source: 'claude-code', sessionId: 's1', original: '帮我重构并补测试', text: 'refactor it and add tests',
  passed: true, accuracy: 93, naturalScore: 81, hint: null,
  naturalHint: null, via: 'systemone', stage2: false,
}
const OTHER = { ...PASS, ts: 1765350070000, sessionId: 's2', text: 'from another session' }

function file(rows: object[]): string {
  return rows.map(r => JSON.stringify(r)).join('\n') + '\n'
}

// Stands for the engine: a session whose transcript is s1.jsonl and a turns file.
function engine(on: Parameters<typeof mock.env>[0], text: string | null) {
  on('command.register', () => ({ value: { command: 'ebd-sidebar' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.info', () => ({ value: { transcriptPath: '/home/me/.claude/projects/p/s1.jsonl' } }))
  mock.env(on, { HOME: '/home/me' })
  on('fs.stat', () => {
    if (text === null) throw new Error('ENOENT')
    return { value: { kind: 'file', size: text.length, mtimeMs: 1, isLink: false } }
  })
  on('fs.read', () => ({ value: text ?? '' }))
  on('clock.every', () => ({ value: undefined }))
}

test('parseTail drops a cut first line, bad lines and other sessions', () => {
  const cut = 'ial":1}\n' + file([FAIL, PASS, OTHER]) + '{not json\n'
  expect(parseTail(cut, true, 's1').map(t => t.text)).toEqual(['refactor it', 'refactor it and add tests'])
  expect(parseTail(cut, true).length).toBe(3)
  expect(parseTail('', false)).toEqual([])
  expect(sessionIdOf('/a/b/abc-123.jsonl')).toBe('abc-123')
})

test('bandLine shows the hint while failing and the natural phrasing after', () => {
  expect(bandLine(FAIL)).toBe('✗ 准确性 12 · 地道性 30 · 提示:漏了测试的要求')
  expect(bandLine({ ...PASS, naturalScore: 55, naturalHint: 'Please refactor this.' }))
    .toBe('✓ 准确性 93 · 地道性 55 · 更地道:Please refactor this.')
})

test("the pane lists this session's rounds with both scores, the hint and the natural phrasing", async ($, on) => {
  engine(on, file([FAIL, PASS, OTHER]))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /^均分/ }))?.text).toBe('均分 准确性 53 · 地道性 56')
    expect(await ui.find({ type: 'Text', text: /2 轮,1 轮通过/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /提示:漏了测试的要求/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /更地道:Please refactor it\./ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /✓ 准确性 93 · 地道性 81/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /from another session/ })).toBeFalsy()
    await ui.unmount()
  }
})

test('the band shows the latest failing round with its hint', async ($, on) => {
  engine(on, file([FAIL]))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /提示:漏了测试的要求/ })).toBeTruthy()
  await ui.unmount()
})

test('with no turns file yet the pane says so', async ($, on) => {
  engine(on, null)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /这里列出每一轮的两个分数/ })).toBeTruthy()
  await ui.unmount()
})
