import type { TokenKind } from '../../shared/textTheme'
export interface Token {
  k: TokenKind | null
  v: string
}

// Every rule is sticky and either fails or matches at least one character. String rules accept
// an unterminated string (to end of line or input) so they never fail late and backtrack, which
// keeps the scan linear on hostile input.
type Rule = readonly [RegExp, TokenKind | null]

const WS: Rule = [/\s+/y, null]
/** A one-line quoted string with escapes, optionally after a prefix; unterminated runs to the line's end. */
const lineString = (q: string, prefix = ''): RegExp => new RegExp(`${prefix}${q}(?:[^${q}\\\\\\r\\n]|\\\\[\\s\\S]|\\\\$)*(?:${q}|(?=[\\r\\n])|$)`, 'y')
const SQ_LINE = lineString("'")
const DQ_LINE = lineString('"')
const BACKTICK = /`(?:[^`\\]|\\[\s\S]|\\$)*(?:`|$)/y
const LINE_COMMENT = /\/\/[^\r\n]*/y
const BLOCK_COMMENT = /\/\*[\s\S]*?(?:\*\/|$)/y

const words = (list: string, tail: string): RegExp => new RegExp(`(?:${list})(?!${tail})`, 'y')

const JS_KEYWORDS =
  'const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|class|extends|import|export|from|as|default|async|await|yield|try|catch|finally|throw|typeof|instanceof|in|of|interface|type|enum|implements|readonly|public|private|protected|static|void|delete|this|super|null|undefined|true|false'

// The lookbehind keeps `...spread` and `1..x` from reading as member access.
const AFTER_DOT = '(?<=(?:^|[^.])\\.)[A-Za-z_$][\\w$]*(?![\\w$])'

// A regex literal starts only where a value can (after `=`, `(`, `,`, an operator or `return`), never after an
// operand, so `a / b / c` stays division. Character classes and escapes may hold a `/`. Like the string rules, an
// unterminated class or literal runs to the line's end rather than failing late, and an escape always takes its
// backslash (with the next character unless that is a line break), which keeps the scan linear.
const REGEX_LITERAL =
  /(?<=(?:^|[=(,:;!&|?{}[\]+\-*%~^<>]|\breturn|\btypeof)\s*)\/(?![/*])(?:[^/\\\r\n[]|\\[^\r\n]?|\[(?:[^\]\\\r\n]|\\[^\r\n]?)*(?:\]|(?=[\r\n])|$))+(?:\/[dgimsuyv]*|(?=[\r\n])|$)/y

const JS: Rule[] = [
  WS,
  [LINE_COMMENT, 'comment'],
  [BLOCK_COMMENT, 'comment'],
  [REGEX_LITERAL, 'string'],
  [SQ_LINE, 'string'],
  [DQ_LINE, 'string'],
  [BACKTICK, 'string'],
  [
    /0[xX][\da-fA-F_]+n?|0[bB][01_]+n?|0[oO][0-7_]+n?|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?n?/y,
    'number',
  ],
  [new RegExp(`${AFTER_DOT}(?=\\s*\\()`, 'y'), 'function'],
  [new RegExp(AFTER_DOT, 'y'), 'property'],
  [words(JS_KEYWORDS, '[\\w$]'), 'keyword'],
  [/[A-Z][\w$]*/y, 'type'],
  [/[A-Za-z_$][\w$]*(?![\w$])(?=\s*\()/y, 'function'],
  [/[A-Za-z_$][\w$]*/y, null],
]

const JSON_RULES: Rule[] = [
  WS,
  [LINE_COMMENT, 'comment'],
  [BLOCK_COMMENT, 'comment'],
  [/"(?:[^"\\\r\n]|\\[\s\S]|\\$)*"(?=\s*:)/y, 'property'],
  [DQ_LINE, 'string'],
  [/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y, 'number'],
  [words('true|false|null', '[\\w$]'), 'keyword'],
  [/[A-Za-z_$][\w$]*/y, null],
]

const BASH: Rule[] = [
  WS,
  // `#` only starts a comment at a word boundary, so `a#b` and `$#` stay literal.
  [/(?<=^|\s)#[^\r\n]*/y, 'comment'],
  [/'[^']*(?:'|$)/y, 'string'],
  [/"(?:[^"\\]|\\[\s\S]|\\$)*(?:"|$)/y, 'string'],
  [/\$(?:\{[^}\r\n]*\}?|[A-Za-z_]\w*|[0-9@#?!$*-])/y, 'variable'],
  [/(?<=^|\s)--?[A-Za-z][\w-]*/y, 'attr'],
  [
    words(
      'if|then|else|elif|fi|for|in|do|done|while|until|case|esac|function|return|export|local|source',
      '[\\w.-]',
    ),
    'keyword',
  ],
  // A command's name where a command starts (a line's start, after `;`, `&&`, `||`, `|`, `(`, `then`, `do`, `else`,
  // `sudo`; not a redirect's `>&` or an assignment's name), as Claude colors `cd` and `pnpm`; keywords matched above
  // keep theirs. The lookbehind reads back over one run of blanks only, and the word is captured atomically, so a name
  // followed by `=` fails once rather than rescanning at every shorter length.
  [/(?<=(?:^|[\r\n;|(]|(?<![<>])&|\b(?:then|do|else|sudo))[ \t]*)(?=([\w.~/][\w.~/+-]*))\1(?!=)/y, 'function'],
  // The lookahead captures the number atomically, so a digit run followed by a letter fails once, not at every
  // shorter length; the plain rule below then takes the whole word (`2fa`, `0x1f`) in one step.
  [/(?=(\d+(?:\.\d+)?))\1(?![\w.-])/y, 'number'],
  [/[\w][\w.-]*/y, null],
]

const PY_KEYWORDS =
  'def|class|return|if|elif|else|for|while|in|not|and|or|is|import|from|as|with|try|except|finally|raise|lambda|yield|pass|break|continue|global|nonlocal|async|await|None|True|False|self'

const PY_PREFIX = '[rRbBfFuU]{0,2}'

const PYTHON: Rule[] = [
  WS,
  [/#[^\r\n]*/y, 'comment'],
  [new RegExp(`${PY_PREFIX}"""[\\s\\S]*?(?:"""|$)`, 'y'), 'string'],
  [new RegExp(`${PY_PREFIX}'''[\\s\\S]*?(?:'''|$)`, 'y'), 'string'],
  [lineString('"', PY_PREFIX), 'string'],
  [lineString("'", PY_PREFIX), 'string'],
  [/(?<=^|[\r\n][ \t]*)@[A-Za-z_][\w.]*/y, 'meta'],
  [
    /0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?[jJ]?/y,
    'number',
  ],
  [/(?<=\bdef\s+)[A-Za-z_]\w*/y, 'function'],
  [/(?<=\bclass\s+)[A-Za-z_]\w*/y, 'type'],
  [words(PY_KEYWORDS, '\\w'), 'keyword'],
  [/[A-Za-z_]\w*(?!\w)(?=\s*\()/y, 'function'],
  [/[A-Za-z_]\w*/y, null],
]

const CSS: Rule[] = [
  WS,
  [BLOCK_COMMENT, 'comment'],
  [SQ_LINE, 'string'],
  [DQ_LINE, 'string'],
  [/@[\w-]+/y, 'keyword'],
  [/!\s*important(?![\w-])/y, 'keyword'],
  [/#[0-9a-fA-F]{3,8}(?![\w-])/y, 'number'],
  [/-?(?:\d+\.?\d*|\.\d+)(?:%|[a-zA-Z]+)?/y, 'number'],
  [/[A-Za-z_-][\w-]*(?![\w-])(?=\()/y, 'function'],
  // Also colors `a:hover` selectors; telling them apart needs brace tracking, not worth it here.
  [/[A-Za-z_-][\w-]*(?![\w-])(?=\s*:(?!:))/y, 'property'],
  [/[A-Za-z_-][\w-]*/y, null],
]

const HTML: Rule[] = [
  WS,
  [/<!--[\s\S]*?(?:-->|$)/y, 'comment'],
  [/<!(?:DOCTYPE|doctype)[^>]*>?/y, 'meta'],
  [/(?<=<\/?)[A-Za-z][\w:.-]*/y, 'tag'],
  [/&(?:#\d+|#[xX][\da-fA-F]+|[A-Za-z][A-Za-z\d]*);/y, 'number'],
  // Values are only strings right after `=`, so apostrophes in text content stay plain.
  [/(?<==\s*)(?:"[^"]*(?:"|$)|'[^']*(?:'|$))/y, 'string'],
  [/[A-Za-z_:@][\w:.@-]*(?=\s*=)/y, 'attr'],
  // Consumes the whole run so a failed attr lookahead is not retried from every later character.
  [/[A-Za-z_:@][\w:.@-]*/y, null],
]

/** Null when the block has more tokens than a render should draw. */
type Scanner = (code: string) => Token[] | null
const rules = (r: readonly Rule[]): Scanner => (code) => scan(code, r)

/** Each language's scanner under every name a fence may give it. */
const LANGUAGES: Record<string, Scanner> = Object.fromEntries(
  (
    [
      [['js', 'jsx', 'ts', 'tsx', 'javascript', 'typescript', 'mjs', 'cjs'], rules(JS)],
      [['json', 'jsonc'], rules(JSON_RULES)],
      [['bash', 'sh', 'shell', 'zsh', 'console'], rules(BASH)],
      [['python', 'py'], rules(PYTHON)],
      [['diff', 'patch'], scanDiff],
      [['css', 'scss'], rules(CSS)],
      [['html', 'xml', 'svg'], rules(HTML)],
    ] as const
  ).flatMap(([names, scanner]) => names.map((n) => [n, scanner])),
)

/**
 * Past either limit a block stays plain: highlighting runs in render and each colored token is an element, so a pasted
 * log or minified file should not stall it. The scanners stop as soon as they pass the token limit.
 */
const MAX_HIGHLIGHT = 100_000
const MAX_TOKENS = 10_000

/** Appends a run, merging it into the last token of the same kind; false once there are too many tokens. */
function pushMerged(out: Token[], k: TokenKind | null, v: string): boolean {
  const last = out[out.length - 1]
  if (last && last.k === k) last.v += v
  else out.push({ k, v })
  return out.length <= MAX_TOKENS
}

function scan(code: string, rules: readonly Rule[]): Token[] | null {
  const out: Token[] = []
  let pos = 0
  while (pos < code.length) {
    let len = 0
    let kind: TokenKind | null = null
    for (const [re, k] of rules) {
      re.lastIndex = pos
      const m = re.exec(code)
      if (m && m[0].length > 0) {
        len = m[0].length
        kind = k
        break
      }
    }
    if (len === 0) len = 1
    if (!pushMerged(out, kind, code.slice(pos, pos + len))) return null
    pos += len
  }
  return out
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/

/**
 * Lines inside a hunk are context, removed or added, even one starting `---` or `+++`; the hunk header's counts say
 * where it ends, so the next file's `---` / `+++` header reads as one again. A bare `@@` (no counts) keeps the hunk
 * open to the next `diff ` line.
 */
function scanDiff(code: string): Token[] | null {
  const out: Token[] = []
  let oldLeft = 0
  let newLeft = 0
  let open = false
  for (const [line] of code.matchAll(/[^\n]*\n|[^\n]+/g)) {
    let kind: TokenKind | null
    if (line.startsWith('@@')) {
      const hunk = HUNK.exec(line)
      kind = 'meta'
      open = !hunk
      oldLeft = hunk ? Number(hunk[1] ?? 1) : 0
      newLeft = hunk ? Number(hunk[2] ?? 1) : 0
    } else if (open || oldLeft > 0 || newLeft > 0) {
      if (open && line.startsWith('diff ')) {
        open = false
        kind = 'meta'
      } else if (line.startsWith('+')) {
        kind = 'added'
        newLeft--
      } else if (line.startsWith('-')) {
        kind = 'removed'
        oldLeft--
      } else {
        kind = null
        // A context line counts on both sides; `\ No newline at end of file` counts on neither.
        if (!line.startsWith('\\')) {
          oldLeft--
          newLeft--
        }
      }
    } else {
      kind = /^(?:\+\+\+|---|diff |index )/.test(line) ? 'meta' : line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : null
    }
    if (!pushMerged(out, kind, line)) return null
  }
  return out
}

/** Splits code into colored tokens for its language; unknown languages, and very large blocks, come back as one plain token. */
export function highlight(code: string, lang: string | undefined): Token[] {
  if (code === '') return []
  const key = lang?.trim().toLowerCase() ?? ''
  // hasOwn keeps a fence labelled `constructor` from resolving through the prototype.
  const scanner = Object.hasOwn(LANGUAGES, key) ? LANGUAGES[key] : undefined
  return (scanner && code.length <= MAX_HIGHLIGHT && scanner(code)) || [{ k: null, v: code }]
}
