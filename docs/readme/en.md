# English by Default

An "English gate" for AI CLIs. It intercepts non-English prompts before they reach the model, makes you rewrite them in English (or gives up and shows you the translation), and turns every pair it collects into spaced-repetition and Feynman-technique practice.

Works natively with Claude Code, and with any other AI CLI (Codex, Grok, ...) through a small wrapper command.

## How it works

```
You type: "帮我重构这个函数,保持接口不变"
   │
   ├─ block mode  ──→ 🛡 Intercepted. Please rewrite it in English.
   │                   You: "please refactor this function"
   │                   LLM judge: ❌ score 55 — hint: missing "keep the interface unchanged"
   │                   You: "refactor this function but keep the interface unchanged"
   │                   LLM judge: ✅ score 93 — allowed through, pair logged
   │                   (type giveup at any point to get the English phrasing and continue)
   │                   (or type cancel / 取消 to drop it; /commands still pass through)
   │
   ├─ warn mode  ──→ ⚠️ Warned, auto-translated to English, and logged
   ├─ log mode   ──→ Logged only (Claude Code hook: no translation at submit time; filled in at review)
   └─ hits a stopword (e.g. "urgent"/"紧急") ──→ ⚡ block skipped, allowed straight through, still logged
```

Every intercepted prompt goes through the same pipeline:

1. **Detect** — is the text non-English? (`src/detect.js`, see [Multi-language input](#multi-language-input) below for exactly what counts as "non-English".)
2. **Decide** — based on the current mode (`block` / `warn` / `log`), either block and ask for an English rewrite, or translate and let it through with a note.
3. **Judge** — in `block` mode, your English rewrite is compared against the original by an LLM for semantic equivalence (not just "is this English", but "does it mean the same thing"). A rewrite that drops a requirement or changes scope gets a hint and another chance, not the full translation — the point is to make you produce it yourself.
4. **Log** — the original/English pair is appended to a local JSONL queue for later review.

Fail-open by design: if the LLM call fails, times out, or the hook itself throws, the input is allowed through unmodified. This tool should never be the reason your real work gets blocked.

## Install

### Recommended: Claude Code plugin

The repository ships as a native Claude Code plugin (`.claude-plugin/marketplace.json` + `.claude-plugin/plugin.json` + `hooks/hooks.json`), so no cloning or `npm link` is required:

```
/plugin marketplace add s546126/english-by-default
/plugin install english-by-default@english-by-default
```

That's it — the `UserPromptSubmit` hook is wired up automatically and starts gating your prompts in `block` mode (the default).

**Sidebar (optional, built like [termwise](https://github.com/nwverse/termwise))**: a separate mod (needs a Claude Code version with mods / function hooks) that reads `~/.english-by-default/turns.jsonl` and shows this session's rounds only:

- **Side pane**: each round's accuracy and naturalness scores, the original, your English, the hint when it failed and a more natural phrasing, with the averages and pass rate on top.
- **Row above the prompt**: the latest round's hint while you are still rewriting, or the more natural phrasing once it passed; `x` hides it.

```
/plugin install ebd-sidebar@english-by-default
```

Commands: `/ebd-sidebar` (open the pane), `/ebd-sidebar close`, `/ebd-sidebar band` (toggle the row above the prompt), `/ebd-sidebar clear`. In `/config` you can turn off opening on start (`autoOpenPane`) or point it at another data folder (`dataDir`).

### Manual / standalone CLI

You still need this path if you want to use the `ebd` command directly — `ebd x`, `ebd gate`, `ebd quiz`, `ebd review`, `ebd feynman`, `ebd web`, etc. work outside of Claude Code entirely, and the plugin install above does not put an `ebd` binary on your `PATH`.

```bash
git clone https://github.com/s546126/english-by-default.git
cd english-by-default
npm link                  # gives you the global `ebd` command
ebd install claude-code    # skip this line if you installed the plugin; adds the hook to ~/.claude/settings.json and the slash commands to ~/.claude/commands/
```

Use the plugin or `ebd install claude-code`, not both: each one registers the same hook, so every rewrite would be judged and logged twice. `ebd install claude-code` does nothing when the plugin is already enabled in `~/.claude/settings.json`.

`ebd uninstall claude-code` removes the hook and the slash commands. Your other Claude Code settings are kept, and a command file of the same name that `ebd` did not write is neither overwritten nor deleted. If you installed the hook with an earlier version, run `ebd install claude-code` again to add the commands.

### LLM backend

Translation, judging, and naturalness scoring all go through one of three providers, set in `~/.english-by-default/config.json` (or with `ebd provider`, see below):

- **`cli`** (default) — shells out to a local command. `llm.command` is an array where the last argument is the prompt and stdout is the answer, e.g. `["claude", "-p", "--model", "haiku"]` or `["codex", "exec"]`.
- **`openai`** — calls `POST {baseUrl}/chat/completions` directly (default `baseUrl`: `https://api.openai.com/v1`, default `model`: `gpt-4o-mini`). Works with any OpenAI-compatible endpoint (self-hosted gateways, proxies, etc.) by pointing `baseUrl` elsewhere.
- **`anthropic`** — calls `POST {baseUrl}/v1/messages` directly (default `baseUrl`: `https://api.anthropic.com`, default `model`: `claude-haiku-4-5-20251001`).

The `openai`/`anthropic` paths shell out to `curl` (still zero npm dependencies — this keeps every LLM call synchronous, matching the rest of the codebase, instead of forcing an async rewrite of the whole gate/hook pipeline just to use `fetch`).

Configure it with the CLI:

```bash
ebd provider                                          # show current provider config (keys are masked)
ebd provider openai --key sk-...  --model gpt-4o-mini   # stores the key in config.json (0600); prints a hint to prefer --key-env
ebd provider anthropic --key-env ANTHROPIC_API_KEY    # read the key from an env var instead of storing it in config.json
ebd provider cli                                      # back to the local-CLI default
```

API key resolution order: `llm.apiKeyEnv` (an env var name you point it at) → `llm.apiKey` (plaintext in `config.json`) → the provider's standard env var (`OPENAI_API_KEY` / `ANTHROPIC_API_KEY`), so if you've already exported the standard variable you don't need to configure anything. `ebd config` always masks `apiKey` when printing (`sk-t…1234`), it never dumps it in full.

### Model providers and purposes (like Persona; works with gateways such as CLIProxyAPI)

`llm` above is one global backend. To use different models per purpose, or to go through a gateway such as CLIProxyAPI, OpenRouter or Ollama, add **model providers**:

- A **provider** is a named connection with one protocol: `cli` (local command), `chat` (OpenAI Chat Completions), `responses` (OpenAI Responses) or `messages` (Anthropic Messages), plus an optional key (prefer `--key-env`, which stores only the variable name), custom headers (`--header`) and a default model.
- Each **purpose** binds a provider and model: `translate`, `judge` (meaning check and both scores), `refine` (stage-2 hint and more natural phrasing) and `review` (review grading). An unbound purpose follows `default` (`refine` follows `judge` first); with no `default`, the old `llm` config is used, so existing configs keep working.
- Presets: `claude-cli`, `cliproxyapi` (`http://127.0.0.1:8317/v1`, key from `CLIPROXY_API_KEY`), `openai`, `anthropic`, `openrouter`, `deepseek`, `ollama`.

```bash
ebd provider presets                                         # list presets
ebd provider add cliproxy --preset cliproxyapi               # local CLIProxyAPI (the first provider becomes default)
ebd provider models cliproxy --save                          # fetch the gateway's model list
ebd model default cliproxy gemini-2.5-flash                  # default model
ebd provider add claude --api messages --base-url http://127.0.0.1:8317 --key-env CLIPROXY_API_KEY --model claude-sonnet-4-5
ebd model judge claude                                       # judging on Claude (refine follows it)
ebd provider test claude                                     # one call: reachability and latency
ebd model                                                    # what each purpose resolves to
ebd model judge --follow                                     # follow default again
```

A provider you bound explicitly is never silently swapped for another one: if it is missing or fails, the gate fails open as before. A provider in use needs `--force` to be removed. `ebd config` masks keys and header values.

### Judge backend (optional: decision models)

The "does your English rewrite mean the same thing?" check can run on a decision model instead of the LLM. Decision models return a probability in one forward pass instead of generating text, so they answer in milliseconds (local) to a few hundred milliseconds (hosted). Anything that speaks TypeSafe's `/v1/systemone` wire format works:

```bash
ebd judge                                                          # show current judge (default: llm)
ebd judge systemone --base-url http://localhost:11435 --model laya # local Ollaya (data stays on your machine)
ebd judge systemone --key-env TYPESAFE_API_KEY                     # hosted Jev (sends the original and your rewrite to TypeSafe)
ebd judge llm                                                      # back to the default
```

- The rewrite passes when the model's probability is at least `judge.threshold` (default `0.5`, `--threshold`).
- **Two stages**: stage 1, the decision model only scores (accuracy + naturalness). Stage 2 calls the LLM to write text only for a score below its threshold: a "what's missing" hint when accuracy fails (`judge.hintFromLLM`), and a more natural phrasing when naturalness is under `judge.naturalThreshold` (default 70; `judge.naturalFromLLM`). Both are merged into one call when both fail. When both pass, the LLM is not called at all.
- On any error, a missing key, or a timeout (`judge.timeoutMs`, default 3000), the judge falls back to the LLM, so enabling it never blocks you harder than before.
- Accuracy varies a lot by model and language. Measure before switching: `ebd eval --judge llm,systemone` runs the 60 labeled multilingual cases in `test/eval/cases.json` and reports accuracy, false passes, false blocks and P50/P95 latency. Use `--model kev` (etc.) to compare local models without changing your config, and `--lang zh` to focus on one language.

#### Fast presets (Apple Neural Engine / Jev-style)

`ebd judge presets` lists the built-in presets; `--preset` sets the URL, model, question length and timeout in one go:

| Preset | Server | Notes |
| --- | --- | --- |
| `laya-coreml-ane` | local `laya-coreml-serve`, model `ane` | Apple Neural Engine, ~5 ms per call; 96-token limit, uses compact questions |
| `laya-coreml` | local `laya-coreml-serve`, model `multilingual` | Core ML CPU+GPU, 1024 tokens; the general default |
| `ollaya` | local Ollaya on `:11435` | |
| `jev` | TypeSafe hosted | sends the original and your rewrite to TypeSafe |

Running the ANE model on Apple Silicon (macOS 15+, Python 3.11–3.13):

```bash
pip install laya-coreml
LAYA_EXTRA_MODELS='{"ane":"aac6fef/laya-multilingual-coreml-ane"}' laya-coreml-serve   # listens on :8000
ebd judge systemone --preset laya-coreml-ane
ebd eval --judge llm,systemone --preset laya-coreml-ane   # compare accuracy and latency first; the preset applies to this run only
```

- The ANE model fits question, options and input into 96 tokens; the server truncates anything longer and reports it in `usage`. When ebd sees truncation, that round falls back to the LLM judge (`judge.onTruncate`, default `fallback`; `keep` uses the truncated score anyway). `ebd eval` reports how many cases were truncated.
- `--questions compact|full`, `--on-truncate` and `--timeout-ms` can also be set on their own.

## Usage

### Switch modes inside Claude Code

```
/english-by-default                # show the current mode and the options
/english-by-default block          # strongest: block non-English input until you rewrite it
/english-by-default warn           # let it through with an English translation
/english-by-default log            # weakest: let it through, only log it
/english-by-default status         # current mode plus queue and review counts
```

`/ebd` is a short alias. If another command already uses one of these names, use the full form `/english-by-default:english-by-default` (plugin install only).

- The mode is saved to `~/.english-by-default/config.json`, the same setting `ebd mode` changes, so it applies to every session. It takes effect from your next prompt, with no restart.
- If a prompt was just blocked and you switch to `warn` or `log`, the pending rewrite is dropped: send the prompt again and it goes through.
- An invalid argument changes nothing and lists the valid ones. If `config.json` is not valid JSON, the switch is refused instead of overwriting the file.
- Claude relays the result, so each use takes one short model turn.

### The `ebd` command

```bash
ebd mode block|warn|log     # strength: block | warn | log-and-pass (default: block)
ebd stopwords list|add <w>|rm <w>   # emergency words: matching one skips the block entirely
ebd list [n]                 # show the last n original/English pairs (default 10)
ebd stats                    # queue + review stats

ebd quiz [n]                 # pop quiz: see the original, write the English from memory, LLM scores it (default 5)
ebd review                   # spaced-repetition review: only due entries, pass promotes the interval, fail demotes it
ebd feynman                  # Feynman technique: explain the idea in the simplest English you can, LLM probes for gaps
```

### Other CLIs (Codex / Grok / anything)

Claude Code gets a native hook. Everything else runs through a wrapper that gates non-English arguments before invoking the real tool:

```bash
ebd x codex exec "帮我把这个接口改成分页的"
ebd x grok "解释一下这段代码"
ebd gate "帮我写个爬虫"     # non-interactive: prints the English version and logs the pair, good for scripts; if translation fails it prints the original and says so on stderr
```

`ebd x` only inspects text passed to it *as command-line arguments* — it cannot see anything you type into an interactive REPL/TUI after the wrapped tool starts (that input goes straight to the child process's stdin). See [`docs/ADAPTERS.md`](../ADAPTERS.md) for per-tool details, including which CLIs have their own native `UserPromptSubmit`-style hook you can point at `hooks/claude-code-hook.js` directly instead of using the wrapper.

## Multi-language input

Language detection is intentionally **Unicode-script-based**, not a general language classifier. `src/detect.js` asks which language you wrote the sentence in, not whether the text contains non-Latin characters. It first sets aside what you quoted rather than wrote: code (fenced, inline, or code lines pasted without a fence), quoted strings, XML-style tags such as `<selection>…</selection>`, `>` block quotes, the material after an English line that ends in a colon ("Translate this into English:"), pasted error messages, code comments, links, paths and e-mail addresses. Then it weighs what is left: text in a non-Latin script (CJK, Kana, Hangul, Cyrillic, Hebrew, Arabic, Devanagari, Thai) against Latin words, with identifiers and acronyms counting half. With no English function words ("the", "to", "why", …) any such text counts as non-English ("开 PR", "好"); with them, the non-Latin text has to make up at least 40% of the words. So `Change the label "登录" to Login` passes, and `把 handleRequest 的 timeout 改成 30s` is blocked. The labeled corpus in `test/detect-corpus.jsonl` keeps the rules honest.

For text that does trigger the gate, `src/detect.js`'s `detectLanguage()` further narrows down *which* language it is, purely from the Unicode script involved, and `src/i18n.js` uses that to localize the block/warn/hint messages themselves (the prompt still gets translated to English by the LLM regardless — this only affects what language the tool's own messages are shown in). Supported languages:

| Code | Language | Script used to detect it |
|---|---|---|
| `zh` | Chinese | CJK ideographs, no Kana present |
| `ja` | Japanese | Presence of Hiragana/Katakana (disambiguates from `zh`, since Kanji overlaps with Chinese) |
| `ko` | Korean | Hangul |
| `ru` | Russian | Cyrillic |
| `he` | Hebrew | Hebrew script |
| `ar` | Arabic | Arabic script |
| `hi` | Hindi | Devanagari |
| `th` | Thai | Thai script |

**Latin-alphabet languages are deliberately not detected or blocked.** Spanish, French, German, Portuguese, Italian, Dutch, and similar languages use the same Latin letters as English, so a script-range check can't tell them apart from English (or from an accented English loanword like "café"). Distinguishing them would need a wordlist or statistical heuristic, which is out of scope for this function by design — it is a known, intentional limitation, not a bug. Prompts in those languages currently pass through ungated.

## Web dashboard

```bash
ebd web [port]   # default port 4173
```

Starts a local read-only dashboard (plain Node `http`, no dependencies) showing:

- Total pairs logged, average recall/review score, how many entries are due for review, and a breakdown by mode (`rewrite` / `warn` / `log` / `giveup` / `stopword` / ...).
- Frequent words/phrases pulled from your logged originals (word-based for Latin-script text, character-bigram-based for CJK-ish text, since it has no natural word boundaries without a dictionary).
- Recent expressions the naturalness judge flagged as **not** idiomatic (`natural: false`), with the LLM's suggested more-native phrasing.

**Security note:** the server binds to `127.0.0.1` only and has no authentication. It is meant to be viewed from the same machine. Do not put it behind a public port, a tunnel, or any kind of reverse proxy that exposes it to the network — anyone who can reach it can read your entire prompt history.

## Details

- **Semantic judging** — in `block` mode, your English rewrite is compared to the original by the LLM for meaning, not just language (default threshold: score ≥ 70, configurable via `judgeThreshold` in `config.json`). A mismatch gets a hint, never the full translation, so you have to work it out yourself.
- **Two scores every round** — each English rewrite is scored twice, 0–100: **accuracy** (how fully it keeps the original's meaning; this is what decides pass/block) and **naturalness** (how idiomatic it sounds to a native speaker; it never blocks you). Both show on every round, e.g. `accuracy 95 · naturalness 55`. When a rewrite passes but isn't natural, you also get a more natural phrasing. Every round's text and scores are saved with the entry (`rounds`), and `ebd stats` and the dashboard show your averages.
- **giveup** — type `giveup` at any block/rewrite prompt to bail out; you're shown the English translation and it's sent through, and the pair is still logged for review.
- **cancel** — while a prompt is blocked, type `cancel` (or `取消`) to drop it: nothing is translated or logged, and you can send a fresh request. Slash commands (`/help`, `/clear`, ...) and `!` shell commands still pass straight through while a prompt is blocked, and the pending rewrite is kept. A rewrite that contains a stopword lifts the block and is logged like any other stopword hit.
- **warn / log** — in `warn` mode the machine translation is given to the model for reference only; your original prompt stays authoritative. In `log` mode nothing is translated at submit time and nothing is injected into the conversation: the original is logged with an empty English side, filled in lazily the next time you review or quiz that entry. This describes the Claude Code hook; the `ebd x` wrapper still translates non-English arguments at submit time in `warn` / `log` mode and passes the English translation to the wrapped command (see `docs/ADAPTERS.md`).
- **Timeout** — each LLM call times out after 20 s by default (`llm.timeoutMs` in `config.json`), and the prompt is then let through (fail-open).
- **What gets inspected** — fenced blocks (```` ``` ````, `~~~`, and 4+-backtick fences wrapping a nested ```` ``` ````) and inline code are ignored when detecting non-English. English stopwords match whole words only (`asap` does not fire on `pasapalabra`). `ebd x` passes existing files, flags (`-x`, `--opt=...`) and path-like arguments (`./`, `../`, `/`, `~/`) through untouched.
- **Local safety** — `config.json` is written with `0600` permissions; prefer `ebd provider ... --key-env NAME` over `--key` so the key itself never lands in the file. The dashboard rejects any request whose `Host` header is not `127.0.0.1` / `localhost` / `[::1]` (DNS-rebinding protection).
- **Queue** — stored at `~/.english-by-default/queue.jsonl`, one JSON object per line, capped at the most recent 1000 entries by default (`queueSize` in `config.json`).
- **Stopwords** — entries let through via a stopword match are logged without a synchronous translation (so nothing slows down a real emergency); the English version is filled in lazily the next time you review or quiz that entry.
- **Fail-open** — any LLM call failure, timeout, or hook exception allows the prompt through unmodified. This tool must never be the reason legitimate work gets blocked.
- **Zero dependencies**, Node.js >= 18.

## Test

```bash
npm test
```

Runs the zero-dependency unit test suite (`node --test`: the modules in `src/`, the slash commands, and the `ebd` command itself) followed by the smoke test (`test/smoke.sh`), which drives the full hook pipeline end-to-end against a fake LLM stub (`test/fake-llm.js`) — no real LLM calls are made.

## License

MIT
