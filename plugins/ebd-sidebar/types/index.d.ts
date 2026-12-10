// One judged rewrite round, as english-by-default appends it to turns.jsonl.
export type Turn = {
  ts: number
  source: string | null
  // The Claude Code session the round came from (null for `ebd x` wrappers).
  sessionId?: string | null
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
    'ebd-sidebar': {
      // This session's rounds, oldest first.
      turns: Shaped<Turn[]>
      isBandHidden: boolean
      // `/ebd-sidebar clear` hides the rounds before this time.
      clearedAt: number
    }
  }
}
