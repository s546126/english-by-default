import { expect, test } from 'claude-code/testing'

import { parseTail } from './register'

const PANE = {
  plugin: 'ebd-sidebar',
  component: 'Pane',
  requestId: 'ebd-turns',
  props: {
    title: 'English turns',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const ROUNDS = [
  {
    ts: 1765350000000, source: 'claude-code', original: '帮我重构并补测试', text: 'refactor it',
    passed: false, accuracy: 12, naturalScore: 30, hint: '漏了测试的要求',
    naturalHint: 'Please refactor it.', via: 'systemone', stage2: true,
  },
  {
    ts: 1765350060000, source: 'claude-code', original: '帮我重构并补测试', text: 'refactor it and add tests',
    passed: true, accuracy: 93, naturalScore: 81, hint: null,
    naturalHint: null, via: 'systemone', stage2: false,
  },
]
const FILE = ROUNDS.map(r => JSON.stringify(r)).join('\n') + '\n'

test('parseTail drops a cut first line and bad lines', () => {
  const cut = 'ial":1}\n' + FILE + '{not json\n'
  expect(parseTail(cut, true).map(t => t.text)).toEqual(['refactor it', 'refactor it and add tests'])
  expect(parseTail('', false)).toEqual([])
})

test('each round is a card with both scores, the hint and the natural phrasing', async ($, on) => {
  on('command.register', () => ({ value: { command: 'ebd-sidebar' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', (_, e) => ({ value: e.name === 'EBD_HOME' ? '/data' : undefined }))
  on('fs.stat', () => ({ value: { kind: 'file', size: FILE.length, mtimeMs: 1, isLink: false } }))
  on('fs.read', () => ({ value: FILE }))
  on('clock.every', () => ({ value: undefined }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /^accuracy 53/ }))?.text).toBe('accuracy 53 · naturalness 56')
    expect(await ui.find({ type: 'Text', text: /1\/2 rounds passed/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /hint: 漏了测试的要求/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /more natural: Please refactor it\./ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /✓ accuracy 93 · naturalness 81/ })).toBeTruthy()
    await ui.unmount()
  }
})

test('with no turns file yet the pane says so', async ($, on) => {
  on('command.register', () => ({ value: { command: 'ebd-sidebar' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', () => ({ value: undefined }))
  on('fs.stat', () => {
    throw new Error('ENOENT')
  })
  on('clock.every', () => ({ value: undefined }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /No rewrite rounds yet/ })).toBeTruthy()
  await ui.unmount()
})
