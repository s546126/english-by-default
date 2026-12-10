// One judged rewrite round, as english-by-default appends it to turns.jsonl.
export type Turn = {
  ts: number
  source: string | null
  original: string
  text: string
  passed: boolean
  accuracy: number | null
  naturalScore: number | null
  hint: string | null
  naturalHint: string | null
  via: string | null
  stage2: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'ebd-sidebar': { turns: Shaped<Turn[]> }
  }
}
