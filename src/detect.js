// 非英文检测:判断"用户自己是用哪种语言写的这句话",而不是"这段文字里有没有非拉丁字符"。
//
// 写中文的开发者会夹英文术语、路径和链接("把 handleRequest 的 timeout 改成 30s");
// 写英文的开发者会引用别的语言的字符串、文件名和粘贴的段落("Change the label "登录" to …",
// "Translate this into English:" 后面跟一段中文)。所以检测分三步:
//
//  1. 先剥掉用户"引用"而非"自己写"的内容:代码(围栏/行内/没加围栏的代码行)、引号里的
//     字符串、XML 式标签块(选中文本常这样带进来)、> 引用块、以冒号结尾的英文行之后的材料、
//     日志报错、代码注释、链接、路径和邮箱;
//  2. 给剩下的称重:非拉丁文字的"词量"对比拉丁单词,代码标识符和缩写只算半个词
//     (中文句子里常夹英文术语);
//  3. 看语法:有英文虚词("the"、"to"、"why")说明句子是用英文写的,这时非拉丁文字要占到
//     一定比例才算非英文;一个英文虚词都没有时,只要有非拉丁文字就是非英文("开 PR"、"好")。
//
// 规则和阈值移植自 persona-extensions 里同名扩展的 Go 版,用那边带标注的语料调过。
// 仍然只识别 SCRIPTS 里这 8 种文字系统;拉丁字母语系(西班牙语/法语/...)不检测,是文档化的取舍。

// 每种非拉丁文字值多少个"词":汉字、假名、谚文按字计(一个字算零点几个词);
// 有空格分词的字母文字按"一串连续字母 = 一个词"计。
const SCRIPTS = [
  { lang: "zh", lo: 0x3400, hi: 0x4dbf, weight: 0.6 }, // CJK 扩展 A
  { lang: "zh", lo: 0x4e00, hi: 0x9fff, weight: 0.6 }, // CJK 统一汉字
  { lang: "zh", lo: 0xf900, hi: 0xfaff, weight: 0.6 }, // CJK 兼容
  { lang: "ja", lo: 0x3040, hi: 0x309f, weight: 0.4 }, // 平假名
  { lang: "ja", lo: 0x30a0, hi: 0x30ff, weight: 0.4 }, // 片假名
  { lang: "ko", lo: 0xac00, hi: 0xd7af, weight: 0.4 }, // 谚文
  { lang: "ru", lo: 0x0400, hi: 0x04ff, perRun: true }, // 西里尔
  { lang: "he", lo: 0x0590, hi: 0x05ff, perRun: true }, // 希伯来
  { lang: "ar", lo: 0x0600, hi: 0x06ff, perRun: true }, // 阿拉伯
  { lang: "hi", lo: 0x0900, hi: 0x097f, perRun: true }, // 天城文
  { lang: "th", lo: 0x0e00, hi: 0x0e7f, perRun: true }  // 泰文
];

function scriptOf(cp) {
  for (let i = 0; i < SCRIPTS.length; i++) {
    if (cp >= SCRIPTS[i].lo && cp <= SCRIPTS[i].hi) return i;
  }
  return -1;
}

// 句子里有英文虚词时,非拉丁文字至少要占到这个比例才算非英文
const FOREIGN_SHARE = 0.4;

// 英文虚词和请求里最常见的动词:有它们,说明句子本身是英文写的
const ENGLISH_WORDS = new Set([
  "the", "a", "an", "to", "of", "and", "or", "in", "on", "for", "with", "from", "by", "at", "into", "about",
  "is", "are", "was", "were", "be", "been", "it", "its", "this", "that", "these", "those", "there", "here",
  "what", "why", "how", "when", "where", "which", "who", "whether",
  "can", "could", "should", "would", "will", "do", "does", "did", "don't", "doesn't", "can't", "isn't", "won't",
  "not", "no", "yes", "please", "you", "your", "i", "i'm", "me", "my", "we", "our", "us", "they", "them", "their",
  "if", "then", "so", "but", "as", "than", "too", "very", "just", "also", "only", "all", "any", "some", "every",
  "have", "has", "had", "need", "needs", "want", "let", "let's", "after", "before", "instead", "again", "still",
  "make", "add", "fix", "use", "run", "check", "change", "show", "tell", "find", "write", "explain", "remove",
  "thanks", "thank", "looks", "good", "ok", "okay", "sure", "it's", "that's", "what's", "here's", "there's"
]);

// 围栏支持 ``` / ~~~ 和 4+ 个反引号(用来在围栏里再嵌套 ``` 的写法):反向引用 \1 要求闭合序列
// 与开头同字符同长度,```` 包住的内层 ``` 不会被当成闭合。没闭合的围栏不剥(见 test)。
const INLINE_CODE = /`[^`\n]*`/g;
// <tag …> 或 </tag>:成对的同名标签块(选中文本常这样带进来)由 removeTagBlocks 用栈配对
const TAG = /<(\/?)([A-Za-z][\w-]*)(?:\s[^<>]*)?>/g;
// 成对的引号:开引号 → 闭引号。引号对必须在同一行里闭合。
const QUOTE_PAIRS = new Map([
  ['"', '"'],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
  ["«", "»"],
  ["‹", "›"],
  ["《", "》"],
]);
// 链接、邮箱和路径按"空白分隔的词"逐个处理(见 stripLinksAndPaths):直接写成全局正则
// (如 \S+@\S+)遇到粘贴进来的一大段没有空格的文本(base64、长日志)会退化成平方复杂度,
// 十几万字符就要卡几十秒,而 hook 是同步挡在用户输入前面的。
const PATH_END = new Set(" \t\n\r,，。;；:：)）'\"");
// 代码注释:"// …" 或 "/* …" 到行尾
const CODE_COMMENT = /(?:^|\s)(?:\/\/|\/\*)\s.*$/gm;
// 粘贴的报错:"error: …"、"panic: …" 到行尾,或到下一段非拉丁文字为止
// ("error: failed to push some refs 这个怎么办" 里的中文仍然算用户写的)
const LOG_MESSAGE = /\b(?:error|fatal|warning|panic|exception|traceback|caused by)\s*[:(][^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\n]*/giu;

// 去掉围栏代码块:三个以上的 ` 或 ~ 开头,到下一串三个以上的同一个字符为止,换成 rep。
// 没有闭合的围栏原样留下。手写扫描而不是用 /(`{3,}|~{3,})[\s\S]*?\1/g:那条正则遇到
// 一长串 ~~~~ 会反复回溯,十万个字符要几秒。
function stripFences(s, rep) {
  const next = new Map();
  const find = (fence, from) => {
    let at = next.get(fence);
    if (at === undefined || (at !== -1 && at < from)) {
      at = s.indexOf(fence, from);
      next.set(fence, at);
    }
    return at;
  };
  let out = "";
  let copied = 0;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch !== "`" && ch !== "~") {
      i++;
      continue;
    }
    let e = i;
    while (e < s.length && s[e] === ch) e++;
    if (e - i < 3) {
      i = e;
      continue;
    }
    const close = find(ch.repeat(3), e);
    if (close === -1) {
      i = e;
      continue;
    }
    let ce = close;
    while (ce < s.length && s[ce] === ch) ce++;
    out += s.slice(copied, i) + rep;
    copied = i = ce;
  }
  return copied === 0 ? s : out + s.slice(copied);
}

// 剥掉围栏代码块和行内代码。保留给 web 等只需要去掉代码的调用方。
function stripQuoted(text) {
  return stripFences(String(text || ""), " ").replace(INLINE_CODE, " ");
}

// 去掉开闭标签同名的 <tag …>…</tag> 块。用栈配对,一遍扫描:嵌套的块随外层一起去掉,
// 没有配对的标签原样留下。
function removeTagBlocks(s) {
  const stack = [];
  const spans = [];
  for (const m of s.matchAll(TAG)) {
    const name = m[2].toLowerCase();
    if (!m[1]) {
      stack.push({ name, start: m.index });
      continue;
    }
    for (let k = stack.length - 1; k >= 0; k--) {
      if (stack[k].name !== name) continue;
      const start = stack[k].start;
      stack.length = k;
      // 新块包住了之前记下的内层块:内层的丢掉,只留最外层
      while (spans.length && spans[spans.length - 1][0] >= start) spans.pop();
      spans.push([start, m.index + m[0].length]);
      break;
    }
  }
  if (!spans.length) return s;
  let out = "";
  let at = 0;
  for (const [a, b] of spans) {
    out += s.slice(at, a) + " ";
    at = b;
  }
  return out + s.slice(at);
}

// 去掉引号里的内容(引号连同内容换成空格)。每种闭引号和换行各记一个"下一次出现的位置",
// 只往前移,所以没有闭合的引号再多也是线性的(写成全局正则会对每个开引号扫到文末)。
function removeQuoted(s) {
  const next = new Map(); // 字符 → 它在当前位置之后下一次出现的下标(-1 表示后面没有了)
  const find = (ch, from) => {
    let at = next.get(ch);
    if (at === undefined || (at !== -1 && at < from)) {
      at = s.indexOf(ch, from);
      next.set(ch, at);
    }
    return at;
  };
  let out = "";
  let copied = 0;
  let i = 0;
  while (i < s.length) {
    const close = QUOTE_PAIRS.get(s[i]);
    if (close === undefined) {
      i++;
      continue;
    }
    const j = find(close, i + 1);
    const nl = find("\n", i + 1);
    if (j === -1 || (nl !== -1 && nl < j)) {
      i++;
      continue;
    }
    out += s.slice(copied, i) + " ";
    copied = i = j + 1;
  }
  return copied === 0 ? s : out + s.slice(copied);
}

function isPathWordChar(ch) {
  return /[\w.~-]/.test(ch);
}

function isAsciiWord(ch) {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

// 链接的起点:"://" 前面的协议名([a-z][a-z0-9+.-]*),找不到返回 -1。
function urlStart(tok) {
  let from = 0;
  for (;;) {
    const sep = tok.indexOf("://", from);
    if (sep === -1) return -1;
    let a = sep;
    while (a > 0 && /[A-Za-z0-9+.-]/.test(tok[a - 1])) a--;
    while (a < sep && !/[A-Za-z]/.test(tok[a])) a++; // 协议名以字母开头
    if (a < sep) return a;
    from = sep + 3;
  }
}

// 去掉 name.ext 形式的文件名(扩展名是 1 到 6 个小写字母或数字,以字母开头)。
// 逐个看点号,每段只向回走到上一个点号为止,所以是线性的。
function stripFileNames(tok) {
  let out = "";
  let at = 0; // tok[at..] 还没写进 out
  for (let dot = tok.indexOf(".", at); dot !== -1; dot = tok.indexOf(".", dot + 1)) {
    if (dot < at) continue;
    let a = dot;
    while (a > at && /[\w-]/.test(tok[a - 1])) a--;
    while (a < dot && tok[a] === "-") a++; // \b 不会落在开头的连字符前
    if (a === dot) continue;
    if (a > 0 && isAsciiWord(tok[a - 1])) continue;
    let e = dot + 1;
    if (!/[a-z]/.test(tok[e] || "")) continue;
    while (e < tok.length && /[a-z0-9]/.test(tok[e])) e++;
    if (e - dot - 1 > 6 || isAsciiWord(tok[e])) continue;
    out += tok.slice(at, a) + " ";
    at = e;
    dot = e - 1;
  }
  return at === 0 ? tok : out + tok.slice(at);
}

// 一个词(不含空白)里的链接、邮箱和路径换成空格。粘贴进来的大段无空格文本(base64、
// 长日志)会成为一个很长的词,所以这里每一步都必须是线性的,不能用会回溯的全局正则。
function stripToken(tok) {
  const at = tok.indexOf("@");
  if (at > 0) {
    const rest = tok.slice(at + 1);
    const dot = rest.lastIndexOf(".");
    if (dot > 0 && dot < rest.length - 1 && !/[@.\s]/.test(rest[0])) return " "; // 邮箱(整个词)
  }
  const scheme = urlStart(tok);
  if (scheme !== -1) tok = tok.slice(0, scheme) + " ";
  else {
    const www = tok.search(/(?:^|\W)www\./i);
    if (www !== -1) tok = tok.slice(0, www === 0 && /^www\./i.test(tok) ? 0 : www + 1) + " ";
  }
  // 路径:斜杠或反斜杠,连同它前面的 [\w.~-] 和后面直到标点的部分
  const parts = [];
  let i = 0;
  let runStart = 0; // 当前 [\w.~-] 串的起点
  let segStart = 0; // tok[segStart..i) 还没放进 parts
  while (i < tok.length) {
    const ch = tok[i];
    if ((ch === "/" || ch === "\\") && i + 1 < tok.length && !PATH_END.has(tok[i + 1])) {
      let end = i + 1;
      while (end < tok.length && !PATH_END.has(tok[end])) end++;
      parts.push(tok.slice(segStart, runStart), " ");
      i = end;
      runStart = segStart = i;
      continue;
    }
    i++;
    if (!isPathWordChar(ch)) runStart = i;
  }
  parts.push(tok.slice(segStart));
  return stripFileNames(parts.join(""));
}

function stripLinksAndPaths(s) {
  return s.replace(/\S+/g, stripToken);
}

// 一行读起来像代码而不是文字:以语句/块结尾,或括号运算符很密。含非拉丁文字的行
// 永远不算代码 —— 那是用户在写字。
function isCodeLine(t) {
  if (!t) return false;
  let symbols = 0;
  let letters = 0;
  for (const ch of t) {
    if (scriptOf(ch.codePointAt(0)) !== -1) return false;
    if ("{}[]();=<>|&+*".includes(ch)) symbols++;
    else if (/\p{L}/u.test(ch)) letters++;
  }
  const last = t[t.length - 1];
  if (last === "{" || last === "}" || last === ";") return true;
  return symbols >= 2 && symbols >= 0.15 * letters;
}

// 用户自己写的部分:去掉引用的材料
function authored(text) {
  let s = stripFences(String(text || ""), "\n").replace(INLINE_CODE, " ");
  s = removeTagBlocks(s);
  s = removeQuoted(s);

  const keep = [];
  for (const line of s.split("\n")) {
    const t = line.trim();
    if (t.startsWith(">") || isCodeLine(t)) continue; // 引用块,或没加围栏的代码
    keep.push(line);
    // "Translate this into English:" 和它后面的内容:英文这行是用户写的,后面是材料
    if (t.endsWith(":") || t.endsWith("：")) {
      const a = weigh(t);
      if (a.foreign === 0 && a.grammar >= 1 && a.words >= 2) break;
    }
  }
  s = keep.join("\n");
  s = s.replace(CODE_COMMENT, " ").replace(LOG_MESSAGE, " ");
  return stripLinksAndPaths(s);
}

function isLatinLetter(ch) {
  const cp = ch.codePointAt(0);
  return (cp < 0x250 && /\p{L}/u.test(ch)) || (cp >= 0x1e00 && cp <= 0x1eff);
}

function isDigit(ch) {
  return /\p{Nd}/u.test(ch);
}

// 连接一个词两部分的字符:撇号、连字符、数字或下划线("can't"、"zh-Hans"、"de_id"、"utf8")
function isWordInner(chars, i) {
  const ch = chars[i];
  if (ch !== "'" && ch !== "’" && ch !== "-" && ch !== "_" && !isDigit(ch)) return false;
  const next = chars[i + 1];
  return next !== undefined && (isLatinLetter(next) || isDigit(next) || next === "_");
}

// 读起来像代码或缩写而不是文字:内部有大写(handleRequest)、含数字或下划线(utf8、de_id)、
// 或者 2 到 5 个全大写字母(PR、CI、LGTM)
function isIdentifier(w) {
  let upper = 0;
  let lower = 0;
  let inner = false;
  let i = 0;
  for (const ch of w) {
    if (isDigit(ch) || ch === "_") return true;
    if (/\p{Lu}/u.test(ch)) {
      upper++;
      if (i > 0 && lower > 0) inner = true;
    } else if (/\p{Ll}/u.test(ch)) {
      lower++;
    }
    i++;
  }
  return inner || (lower === 0 && upper >= 2 && upper <= 5);
}

// 给一段文字称重:{ foreign 非拉丁文字的词量, words 拉丁单词数(标识符算半个), grammar 英文虚词数, seen 各文字的词量 }
function weigh(s) {
  const a = { foreign: 0, words: 0, grammar: 0, seen: new Array(SCRIPTS.length).fill(0) };
  const chars = Array.from(s);
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    const k = scriptOf(ch.codePointAt(0));
    if (k !== -1) {
      let j = i;
      while (j < chars.length) {
        const k2 = scriptOf(chars[j].codePointAt(0));
        if (k2 === -1 || SCRIPTS[k2].lang !== SCRIPTS[k].lang) break;
        j++;
      }
      if (SCRIPTS[k].perRun) {
        a.seen[k]++;
        a.foreign++;
      } else {
        for (let x = i; x < j; x++) {
          const k2 = scriptOf(chars[x].codePointAt(0));
          a.seen[k2] += SCRIPTS[k2].weight;
          a.foreign += SCRIPTS[k2].weight;
        }
      }
      i = j;
      continue;
    }
    if (isLatinLetter(ch)) {
      let j = i;
      while (j < chars.length && (isLatinLetter(chars[j]) || isWordInner(chars, j))) j++;
      const w = chars.slice(i, j).join("");
      if (isIdentifier(w)) {
        a.words += 0.5;
      } else {
        a.words++;
        if (ENGLISH_WORDS.has(w.toLowerCase().replace(/’/g, "'"))) a.grammar++;
      }
      i = j;
      continue;
    }
    if (isDigit(ch) || ch === "_") {
      // 以数字或下划线开头的是数字或标识符,不是词
      let j = i;
      while (j < chars.length && (isLatinLetter(chars[j]) || isDigit(chars[j]) || chars[j] === "_")) j++;
      i = j;
      continue;
    }
    i++;
  }
  return a;
}

function analyze(text) {
  return weigh(authored(text));
}

// 用户是不是用非英文写的这句话
function isNonEnglish(text) {
  if (!text) return false;
  const a = analyze(text);
  if (a.foreign === 0) return false;
  // 一个英文虚词都没有("开 PR"、"跑 scripts/ci.sh"),或者非拉丁文字的比重压过英文
  // ("please 帮我看看 this function")
  return a.grammar === 0 || a.foreign / (a.foreign + a.words) >= FOREIGN_SHARE;
}

// 下面两个按字符计数的函数给 web 仪表盘分词用(判断原文"以谁为主")
function countNonLatin(text) {
  let n = 0;
  for (const ch of String(text || "")) {
    if (scriptOf(ch.codePointAt(0)) !== -1) n++;
  }
  return n;
}

function countLatinLetters(text) {
  const m = String(text || "").match(/[a-zA-Z]/g);
  return m ? m.length : 0;
}

// ASCII 紧急词按词边界匹配("asap" 不该命中 "pasapalabra","incident" 不该命中
// "incidentally");非 ASCII 词(中文等没有空格分词)保持子串包含匹配。
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasStopword(text, stopwords) {
  const lower = text.toLowerCase();
  return (stopwords || []).some((w) => {
    if (!w) return false;
    const lw = w.toLowerCase();
    if (/^[\x00-\x7f]+$/.test(lw)) {
      return new RegExp("(?<![a-z0-9_])" + escapeRegExp(lw) + "(?![a-z0-9_])").test(lower);
    }
    return lower.includes(lw);
  });
}

// 整句精确匹配(忽略首尾空白和大小写),giveup/cancel 共用
function matchesWord(text, words) {
  const t = text.trim().toLowerCase();
  return (words || []).some((w) => t === w.toLowerCase());
}

function isGiveup(text, giveupWords) {
  return matchesWord(text, giveupWords);
}

function isCancel(text, cancelWords) {
  return matchesWord(text, cancelWords);
}

// 用 Unicode 脚本区间猜测非英文文本使用的语言,只覆盖"文字系统本身就能近乎零误判地
// 标识语言"的情况:汉字中日共用,靠平假名/片假名消歧;其余各是单一语言专用的文字系统。
// 优先看用户自己写的部分(引用的材料可能是另一种语言),那部分没有非拉丁文字时再看全文。
// 刻意不做拉丁字母语系的识别:这些语言返回 null,是已知且刻意的局限,不是 bug。
function scriptLanguage(text) {
  const found = new Set();
  for (const ch of text) {
    const k = scriptOf(ch.codePointAt(0));
    if (k !== -1) found.add(SCRIPTS[k].lang);
  }
  if (found.has("zh") || found.has("ja")) return found.has("ja") ? "ja" : "zh";
  for (const lang of ["ko", "ru", "he", "ar", "hi", "th"]) {
    if (found.has(lang)) return lang;
  }
  return null;
}

function detectLanguage(text) {
  if (!text) return null;
  return scriptLanguage(authored(text)) || scriptLanguage(String(text));
}

module.exports = {
  isNonEnglish, countNonLatin, countLatinLetters, hasStopword, isGiveup, isCancel, detectLanguage,
  stripQuoted, authored, analyze, isIdentifier, isCodeLine
};
