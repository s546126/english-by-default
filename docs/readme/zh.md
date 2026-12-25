返回 [README.md](../../README.md)

**阅读其他语言版本:**

- [en](en.md) — 英语
- [zh](zh.md) — 中文(当前页面)
- [ja](ja.md) — 日语
- [ko](ko.md) — 韩语
- [ru](ru.md) — 俄语
- [ar](ar.md) — 阿拉伯语
- [es](es.md) — 西班牙语
- [pt](pt.md) — 葡萄牙语
- [fr](fr.md) — 法语
- [de](de.md) — 德语
- [it](it.md) — 意大利语
- [nl](nl.md) — 荷兰语
- [he](he.md) — 希伯来语
- [hi](hi.md) — 印地语
- [th](th.md) — 泰语

# English by Default

一个面向 AI CLI 的"英语关卡"。它会在非英语提示词抵达模型之前将其拦截,强制你用英语重写(或者选择放弃并直接看翻译),并把每一次收集到的原文/英文对,变成间隔重复和费曼技巧的练习素材。

原生支持 Claude Code,也可以通过一个小巧的包装命令,配合任何其他 AI CLI(Codex、Grok……)使用。

## 工作原理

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

每一条被拦截的提示词,都会经过同一套流程:

1. **检测(Detect)** — 判断文本是不是非英语。(`src/detect.js`,具体什么才算"非英语"见下文的[多语言输入](#多语言输入)一节。)
2. **判断(Decide)** — 根据当前模式(`block` / `warn` / `log`),要么拦截并要求你用英语重写,要么翻译后附带提示放行。
3. **评判(Judge)** — 在 `block` 模式下,你写的英语重写版本会由 LLM 与原文比对语义是否等价(不只是判断"这是不是英语",而是判断"意思是否一致")。如果重写丢掉了某个要求或改变了范围,你得到的是一个提示和再试一次的机会,而不是完整译文——目的就是逼你自己把它写出来。
4. **记录(Log)** — 原文/英文对会被追加写入本地 JSONL 队列,供之后复习使用。

设计上采用"失败即放行(fail-open)"策略:如果 LLM 调用失败、超时,或者钩子本身抛出异常,输入都会原样放行。这个工具绝不应该成为你正经工作被卡住的原因。

## 安装

### 推荐方式:Claude Code 插件

本仓库本身就是一个原生的 Claude Code 插件(`.claude-plugin/marketplace.json` + `.claude-plugin/plugin.json` + `hooks/hooks.json`),所以不需要克隆仓库,也不需要 `npm link`:

```
/plugin marketplace add s546126/english-by-default
/plugin install english-by-default@english-by-default
```

就这么简单——`UserPromptSubmit` 钩子会自动接好,并以 `block` 模式(默认模式)开始对你的提示词进行拦截。

**侧边栏(可选,做法同 [termwise](https://github.com/nwverse/termwise))**:一个单独的 mod(需要支持 mods / function hooks 的 Claude Code 版本),读 `~/.english-by-default/turns.jsonl`,只显示本会话的轮次:

- **侧边 pane「英文重写」**:每一轮的准确性和地道性两个分数、原文、你的英文、没过线时的提示、更地道的说法,顶部是均分和通过率。
- **提示栏上方一行**:还没改对时显示最新一轮的提示,改对了但不够地道时显示更地道的说法;`x` 隐藏。

```
/plugin install ebd-sidebar@english-by-default
```

命令:`/ebd-sidebar`(打开 pane)、`/ebd-sidebar close`、`/ebd-sidebar band`(切换提示栏上方那一行)、`/ebd-sidebar clear`。在 `/config` 里可以关掉启动时自动打开(`autoOpenPane`),或改数据目录(`dataDir`)。

### 手动安装 / 独立 CLI

如果你想直接使用 `ebd` 命令——`ebd x`、`ebd gate`、`ebd quiz`、`ebd review`、`ebd feynman`、`ebd web` 等等——这些命令完全可以脱离 Claude Code 独立运行,但前面的插件安装方式并不会把 `ebd` 这个可执行文件放进你的 `PATH`,所以这种情况下你仍然需要走这条路径。

```bash
git clone https://github.com/s546126/english-by-default.git
cd english-by-default
npm link                  # gives you the global `ebd` command
ebd install claude-code    # 把 hook 写进 ~/.claude/settings.json,把斜杠命令写进 ~/.claude/commands/
```

`ebd uninstall claude-code` 会移除 hook 和斜杠命令。你的其他 Claude Code 设置会保留;同名但不是 `ebd` 写的命令文件,不会覆盖也不会删除。以前用旧版装过 hook 的,重新运行一次 `ebd install claude-code` 就会补上命令。

### LLM 后端

翻译和评判默认使用本地的 `claude -p --model haiku` CLI。你可以把 `~/.english-by-default/config.json` 里的 `llm.command` 指向任何 CLI,只要它的最后一个参数是提示词、标准输出是回答即可(比如 `codex exec`)。

### 模型提供方与用途(参考 Persona,支持 CLIProxyAPI 这类网关)

上面的 `llm` 是一个全局后端。需要按用途分开、或者接 CLIProxyAPI / OpenRouter / Ollama 这类网关时,用**模型提供方**:

- **提供方**是具名连接,每个定好协议:`cli`(本机命令)、`chat`(OpenAI Chat Completions)、`responses`(OpenAI Responses)、`messages`(Anthropic Messages)。可带 key(推荐 `--key-env` 只记环境变量名)、自定义请求头(`--header`)、默认模型。
- **用途**各自绑定「提供方 + 模型」:`translate` 翻译、`judge` 语义判定和两个分数、`refine` 第二阶段的提示和更地道的说法、`review` 复习打分。没绑的跟随 `default`(`refine` 先跟随 `judge`);`default` 也没设时用旧版 `llm` 配置,老配置不用改。
- 内置预设:`claude-cli`、`cliproxyapi`(`http://127.0.0.1:8317/v1`,key 读 `CLIPROXY_API_KEY`)、`openai`、`anthropic`、`openrouter`、`deepseek`、`ollama`。

```bash
ebd provider presets                                         # 看有哪些预设
ebd provider add cliproxy --preset cliproxyapi               # 接本机 CLIProxyAPI(第一个加的自动成为 default)
ebd provider models cliproxy --save                          # 拉取网关的模型列表
ebd model default cliproxy gemini-2.5-flash                  # 默认用这个模型
ebd provider add claude --api messages --base-url http://127.0.0.1:8317 --key-env CLIPROXY_API_KEY --model claude-sonnet-4-5
ebd model judge claude                                       # 判定单独用 Claude(refine 跟着它)
ebd provider test claude                                     # 发一句话测连通和延迟
ebd model                                                    # 查看每个用途最终用的是谁
ebd model judge --follow                                     # 改回跟随 default
```

显式绑定的提供方不存在或调用失败时不会悄悄换成别的提供方,而是照常 fail-open 放行;正在被用途使用的提供方要加 `--force` 才能删。`ebd config` 打印时 key 和请求头的值都会打码。

### 判官后端(可选:决策模型)

"英文重写和原文意思是否一致"这一步,可以换成决策模型来判。决策模型一次前向计算直接给出概率,不生成文字,所以本机几毫秒、云端几百毫秒就能出结果。任何兼容 TypeSafe `/v1/systemone` 协议的服务都能用:

```bash
ebd judge                                                          # 查看当前判官(默认 llm)
ebd judge systemone --base-url http://localhost:11435 --model laya # 本机 Ollaya(数据不出本机)
ebd judge systemone --key-env TYPESAFE_API_KEY                     # Jev 云端(原文和你的重写会发给 TypeSafe)
ebd judge llm                                                      # 改回默认
```

- 概率不低于 `judge.threshold`(默认 `0.5`,用 `--threshold` 改)才算一致。
- **两阶段**:第一阶段决策模型只打分(准确性 + 地道性);第二阶段只在分数没过线时才调一次 LLM 写文字 —— 准确性不够写"缺了什么"的提示(`judge.hintFromLLM`),地道性低于 `judge.naturalThreshold`(默认 70)写更地道的说法(`judge.naturalFromLLM`),两项都没过线时合成一次调用。两项都过线就不调 LLM。
- 出错、没配 key 或超时(`judge.timeoutMs`,默认 3000)都会自动退回 LLM 判定,开了也不会比原来更容易卡住。
- 不同模型、不同语言的准确率差别很大,换之前先测:`ebd eval --judge llm,systemone` 会跑 `test/eval/cases.json` 里 60 条多语言标注用例,报告准确率、误放行、误拦截和 P50/P95 延迟。加 `--model kev` 等可以不改配置直接对比本机其他模型,`--lang zh` 只测一种语言。

#### 快模型预设(Apple Neural Engine / Jev 类)

`ebd judge presets` 列出内置预设,`--preset` 一次填好地址、模型、问题长度和超时:

| 预设 | 服务 | 说明 |
| --- | --- | --- |
| `laya-coreml-ane` | 本机 `laya-coreml-serve`,模型 `ane` | Apple Neural Engine,约 5 ms/次;96 token 上限,自动用短问题 |
| `laya-coreml` | 本机 `laya-coreml-serve`,模型 `multilingual` | Core ML CPU+GPU,1024 token,通用首选 |
| `ollaya` | 本机 Ollaya `:11435` | |
| `jev` | TypeSafe 云端 | 原文和重写会发给 TypeSafe |

在 Apple Silicon(macOS 15+,Python 3.11–3.13)上跑 ANE 版:

```bash
pip install laya-coreml
LAYA_EXTRA_MODELS='{"ane":"aac6fef/laya-multilingual-coreml-ane"}' laya-coreml-serve   # 监听 :8000
ebd judge systemone --preset laya-coreml-ane
ebd eval --judge llm,systemone --preset laya-coreml-ane   # 先对比准确率和延迟,预设只对这次评测生效
```

- ANE 版把问题、选项和原文一起限制在 96 token 内,超长的部分会被服务端截掉并在 `usage` 里报告。ebd 检测到截断时,这一轮自动改用 LLM 判(`judge.onTruncate`,默认 `fallback`;设为 `keep` 则照用截断后的分数)。`ebd eval` 会列出被截断的用例数。
- `--questions compact|full` 可单独切换短问题/完整问题;`--on-truncate`、`--timeout-ms` 同理。

## 使用方法

### 在 Claude Code 里切换模式

```
/english-by-default                # 查看当前模式和可选项
/english-by-default block          # 最强:拦下非英文输入,直到你用英文重写
/english-by-default warn           # 放行,并附上英文翻译
/english-by-default log            # 最弱:放行,只做记录
/english-by-default status         # 当前模式,加上队列和复习统计
```

`/ebd` 是简写。如果这两个名字已被别的命令占用,用完整写法 `/english-by-default:english-by-default`(仅限插件安装)。

- 模式保存在 `~/.english-by-default/config.json`,和 `ebd mode` 改的是同一项,所以对所有会话生效。从下一条输入起生效,不用重启。
- 输入刚被拦下时切到 `warn` 或 `log`,那条待重写的记录会作废:重新发送原文即可放行。
- 参数无效时不改任何设置,并列出可用的值。`config.json` 不是合法 JSON 时会拒绝切换,不会覆盖文件。
- 结果由 Claude 转述,所以每次使用会占用一轮简短的模型调用。

### `ebd` 命令

```bash
ebd mode block|warn|log     # strength: block | warn | log-and-pass (default: block)
ebd stopwords list|add <w>|rm <w>   # emergency words: matching one skips the block entirely
ebd list [n]                 # show the last n original/English pairs (default 10)
ebd stats                    # queue + review stats

ebd quiz [n]                 # pop quiz: see the original, write the English from memory, LLM scores it (default 5)
ebd review                   # spaced-repetition review: only due entries, pass promotes the interval, fail demotes it
ebd feynman                  # Feynman technique: explain the idea in the simplest English you can, LLM probes for gaps
```

### 其他 CLI(Codex / Grok / 任意工具)

Claude Code 有原生钩子。其他所有工具都通过一个包装命令来运行,它会在调用真正的工具之前,先对非英语参数进行拦截:

```bash
ebd x codex exec "帮我把这个接口改成分页的"
ebd x grok "解释一下这段代码"
ebd gate "帮我写个爬虫"     # non-interactive: prints the English version and logs the pair, good for scripts
```

`ebd x` 只会检查以*命令行参数*形式传给它的文本——它没法看到被包装的工具启动后,你在交互式 REPL/TUI 里输入的任何内容(那部分输入是直接进到子进程的 stdin 的)。每个工具的具体细节参见 [`docs/ADAPTERS.md`](../ADAPTERS.md),包括哪些 CLI 自带原生的、类似 `UserPromptSubmit` 的钩子,可以直接指向 `hooks/claude-code-hook.js`,而不必使用这个包装命令。

## 多语言输入

语言检测有意采用**基于 Unicode 文字范围**的方式,而不是一个通用的语言分类器。当文本中包含两个或以上来自非拉丁 Unicode 范围(CJK、假名、谚文、西里尔字母、希伯来文、阿拉伯文、天城文、泰文)的字符时,`src/detect.js` 判断的是"这句话是用哪种语言写的",而不是"文本里有没有非拉丁字符"。它先剥掉你引用而非自己写的内容:代码(围栏、行内,或没加围栏直接贴的代码行)、引号里的字符串、`<selection>…</selection>` 这类 XML 式标签、`>` 引用块、以冒号结尾的英文行之后的材料("Translate this into English:")、粘贴的报错、代码注释、链接、路径和邮箱。再给剩下的称重:非拉丁文字(CJK、假名、谚文、西里尔字母、希伯来文、阿拉伯文、天城文、泰文)对比拉丁单词,标识符和缩写只算半个词。句子里一个英文虚词("the"、"to"、"why"……)都没有时,只要有非拉丁文字就算非英文("开 PR"、"好");有英文虚词时,非拉丁文字至少要占四成。所以 `Change the label "登录" to Login` 会放行,`把 handleRequest 的 timeout 改成 30s` 会被拦。`test/detect-corpus.jsonl` 里的标注语料用来守住这些规则。

对于确实触发了拦截的文本,`src/detect.js` 里的 `detectLanguage()` 会进一步根据所涉及的 Unicode 文字,判断出这具体*是哪种语言*,`src/i18n.js` 则据此把拦截/警告/提示消息本地化(不管怎样,提示词本身依然会由 LLM 翻译成英语——这里只影响工具自身消息展示所用的语言)。目前支持的语言:

| 代码 | 语言 | 用于检测的文字 |
|---|---|---|
| `zh` | 中文 | CJK 表意文字,且不含假名 |
| `ja` | 日语 | 出现平假名/片假名(用来与 `zh` 区分,因为汉字和中文有重叠) |
| `ko` | 韩语 | 谚文(Hangul) |
| `ru` | 俄语 | 西里尔字母 |
| `he` | 希伯来语 | 希伯来文字 |
| `ar` | 阿拉伯语 | 阿拉伯文字 |
| `hi` | 印地语 | 天城文 |
| `th` | 泰语 | 泰文字母 |

**使用拉丁字母的语言被有意排除在检测和拦截范围之外。** 西班牙语、法语、德语、葡萄牙语、意大利语、荷兰语等语言,用的都是和英语一样的拉丁字母,所以单纯按文字范围检查,没法把它们和英语区分开(也没法和像 "café" 这样带重音符号的英语外来词区分开)。要区分这些语言,需要词表或者统计式的启发式方法,而这在设计上超出了这个函数的范围——这是一个已知且有意为之的限制,不是 bug。这些语言的提示词目前会不受拦截地直接通过。

## Web 仪表盘

```bash
ebd web [port]   # default port 4173
```

启动一个本地的只读仪表盘(纯 Node `http` 实现,没有任何依赖),展示:

- 已记录的原文/英文对总数、平均回忆/复习得分、有多少条目到了复习时间,以及按模式(`rewrite` / `warn` / `log` / `giveup` / `stopword` / ……)划分的统计。
- 从你记录的原文中提取的高频词/短语(拉丁字母文本按单词统计,CJK 类文本按字符二元组统计,因为没有词典就没有天然的分词边界)。
- 最近被"地道性判定"标记为**不**地道(`natural: false`)的表达,以及 LLM 建议的更地道说法。

**安全提示:** 该服务只绑定 `127.0.0.1`,没有任何身份验证机制,只适合在本机查看。不要把它挂在公网端口、隧道,或任何会把它暴露到网络上的反向代理后面——任何能访问到它的人都能读到你完整的提示词历史。

## 详情

- **语义评判** — 在 `block` 模式下,你的英语重写版本会由 LLM 与原文比对语义,而不只是比对语言本身(默认阈值:得分 ≥ 70,可通过 `config.json` 中的 `judgeThreshold` 配置)。语义不匹配只会得到提示,永远不会拿到完整译文,所以你必须自己把它想明白。
- **每一轮两个分数** — 每次英文重写都会打两个 0–100 的分:**准确性**(原文的意思保留得多完整,决定放行还是拦截)和**地道性**(像不像母语者写的,只提示、不拦截)。每一轮都会显示,比如 `准确性 95 · 地道性 55`。意思对了但不够地道时,还会给出更地道的说法。每一轮的英文和分数都随条目保存(`rounds`),`ebd stats` 和仪表盘会显示两个分数的平均值。
- **giveup(放弃)** — 在任何拦截/重写提示中输入 `giveup` 即可退出;你会看到英语译文并被直接放行,这一对原文/英文依然会被记录下来供复习。
- **cancel(取消)** — 消息被拦截时输入 `cancel` 或 `取消`,就会丢弃这条消息:不翻译、不入队,你可以直接发新请求。拦截期间斜杠命令(`/help`、`/clear` ……)和 `!` 开头的 shell 命令照常直通,待重写的原文保留。重写里带紧急词时会解除拦截,并像普通紧急词一样记录。
- **warn / log** — `warn` 模式下机器译文只作为参考交给模型,你的原文才是准的。`log` 模式提交时不翻译、也不往对话里注入任何内容:原文入队、英文留空,下次复习或测验到这条时再惰性补上。 以上是 Claude Code hook 的行为;`ebd x` 包装器在 `warn` / `log` 模式下仍会在提交时翻译非英文参数,并把英文译文作为参数传给被包装的命令(见 `docs/ADAPTERS.md`)。
- **超时** — 每次 LLM 调用默认 20 秒超时(`config.json` 里的 `llm.timeoutMs`),超时后直接放行(fail-open)。
- **哪些内容会被检查** — 围栏代码块(```` ``` ````、`~~~`,以及包着内层 ```` ``` ```` 的 4 个以上反引号围栏)和行内代码不参与非英文判定。英文紧急词按整词匹配(`asap` 不会命中 `pasapalabra`)。`ebd x` 对已存在的文件、flag(`-x`、`--opt=...`)和路径形态的参数(`./`、`../`、`/`、`~/` 开头)原样透传,不进关卡。
- **本地安全** — `config.json` 以 `0600` 权限写入;推荐用 `ebd provider ... --key-env 变量名` 代替 `--key`,这样 key 本身不会落进文件。仪表盘会拒绝 `Host` 头不是 `127.0.0.1` / `localhost` / `[::1]` 的请求(防 DNS rebinding)。
- **队列** — 存储在 `~/.english-by-default/queue.jsonl`,每行一个 JSON 对象,默认最多保留最近 1000 条(对应 `config.json` 中的 `queueSize`)。
- **紧急词(Stopwords)** — 通过紧急词匹配放行的条目,不会同步做翻译(这样真正紧急的情况就不会被拖慢);它的英文版本会在你下次复习或测验到这条时才惰性补上。
- **失败即放行(Fail-open)** — 任何 LLM 调用失败、超时,或钩子异常,都会让提示词原样通过。这个工具绝不能成为正当工作被卡住的原因。
- **零依赖**,Node.js >= 18。

## 测试

```bash
npm test
```

会运行零依赖的单元测试套件(`node --test test/unit.test.js`,覆盖 `detect.js`、`queue.js`、`state.js`、`llm.js` 里的 `extractJSON`,以及 `i18n.js`),然后再运行冒烟测试(`test/smoke.sh`),后者会针对一个假的 LLM 桩(`test/fake-llm.js`)端到端地跑通整条钩子流程——不会产生任何真实的 LLM 调用。

## 许可证

MIT
