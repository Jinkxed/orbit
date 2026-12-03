import { describe, it, expect } from 'vitest'
import { highlight, type Token } from '../../src/renderer/thread/highlight'

const kinds = (code: string, lang: string): Token[] => highlight(code, lang).filter((t) => t.k !== null)
const join = (tokens: Token[]): string => tokens.map((t) => t.v).join('')

const LANGS = ['js', 'json', 'bash', 'python', 'diff', 'css', 'html', 'nope', undefined]

const WEIRD = [
  'const s = "unterminated',
  "const s = 'unterminated\nnext line",
  'const t = `never closed ${x',
  '/* never closed',
  'x = "a\\',
  '\\',
  '\\\\\\',
  '"""never closed python',
  "'''x",
  '<!-- never closed',
  '<div class="x',
  'a { color: red; /* c',
  '日本語 const é = "ü" // 🎉 emoji \u{1F600}',
  'line one\r\nline two\r\n"str\r\n# c\r\n+added\r\n-removed\r\n',
  '\n\n\n',
  '   ',
  '$ ${ $( ${unterminated',
  '@@ -1 +1 @@\n+++ b\n--- a\n',
  '&amp; &#x1F; &bogus <!DOCTYPE html',
  '\0  \ud800',
]

describe('highlight invariants', () => {
  it('returns [] for empty input', () => {
    for (const lang of LANGS) expect(highlight('', lang)).toEqual([])
  })

  it('returns one plain token for unknown or missing languages', () => {
    expect(highlight('const x = 1', undefined)).toEqual([{ k: null, v: 'const x = 1' }])
    expect(highlight('const x = 1', 'cobol')).toEqual([{ k: null, v: 'const x = 1' }])
    expect(highlight('x', 'constructor')).toEqual([{ k: null, v: 'x' }])
    expect(highlight('x', '')).toEqual([{ k: null, v: 'x' }])
  })

  it('matches language names case-insensitively, trimmed, with aliases', () => {
    const groups: Record<string, string[]> = {
      'const x = 1': ['ts', 'tsx', 'typescript', 'js', 'jsx', 'javascript', 'mjs', 'cjs', ' TS ', 'JavaScript'],
      '{"a": true}': ['json', 'jsonc'],
      'echo $HOME': ['bash', 'sh', 'shell', 'zsh', 'console'],
      'def f(): pass': ['python', 'py'],
      '+a\n': ['diff', 'patch'],
      'a { color: red }': ['css', 'scss'],
      '<b>x</b>': ['html', 'xml', 'svg'],
    }
    for (const [code, names] of Object.entries(groups)) {
      const first = names[0] as string
      const expected = highlight(code, first)
      expect(expected.some((t) => t.k !== null)).toBe(true)
      for (const n of names) expect(highlight(code, n)).toEqual(expected)
    }
  })

  it('reconstructs the input exactly for every language, including weird input', () => {
    for (const lang of LANGS) {
      for (const code of WEIRD) expect(join(highlight(code, lang))).toBe(code)
    }
  })

  it('reconstructs random strings and never emits empty or same-kind adjacent tokens', () => {
    const alphabet = ['"', "'", '`', '\\', '/', '*', '#', '$', '{', '}', '(', ')', '<', '>', '=', '&', ';', '@', '+', '-', '.', ':', '!', '\n', '\r\n', ' ', 'a', 'Z', '9', 'const', 'def', 'if', '0x', '日', '🎉']
    let seed = 12345
    const next = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed
    }
    for (let i = 0; i < 300; i++) {
      let code = ''
      const n = 1 + (next() % 40)
      for (let j = 0; j < n; j++) code += alphabet[next() % alphabet.length]
      for (const lang of LANGS) {
        const tokens = highlight(code, lang)
        expect(join(tokens)).toBe(code)
        tokens.forEach((t, idx) => {
          expect(t.v.length).toBeGreaterThan(0)
          if (idx > 0) expect(t.k).not.toBe((tokens[idx - 1] as Token).k)
        })
      }
    }
  })

  it('merges adjacent same-kind tokens', () => {
    expect(highlight('"a""b"', 'js')).toEqual([{ k: 'string', v: '"a""b"' }])
    expect(highlight('a + b', 'js')).toEqual([{ k: null, v: 'a + b' }])
  })

  it('stays fast on large and hostile input', () => {
    const samples: Record<string, string> = {
      js: 'const x = "a\\"b" // c\nfunction Foo(a, b) { return a.b(1_000) + `t` }\n',
      json: '{"key": [1, 2.5e3, true, null], "s": "v"}\n',
      bash: 'if [ -f "$FILE" ]; then echo ${HOME} --flag # c\nfi\n',
      python: '@dec\ndef f(a):\n    """doc"""\n    return f"x{a}" # c\n',
      diff: '@@ -1 +1 @@\n-old line\n+new line\n context\n',
      css: '.a:hover { color: #fff; margin: 10px !important; width: calc(1px) } /* c */\n',
      html: '<div class="a" id=\'b\'>text &amp; more<!-- c --></div>\n',
    }
    // Just under the size cap, so every input is really scanned.
    const SIZE = 99_000
    const big = (s: string): string => s.repeat(Math.floor(SIZE / s.length))
    const hostile = ['"', "'", '`', '\\', '/*', '"""', '<!--', '${', '<a ', '=\'', '@', '=/[', '(/[', '(/[\\', '(/\\\n']
    // A long run of one character class ended by another: a rule that backtracks over the run at every position
    // turns quadratic here.
    const runs = ['1', 'a', '-'].flatMap((c) => ['a', '1', '"', '='].map((end) => c.repeat(SIZE - 1) + end))
    const inputs: [string, string][] = [
      ...runs.flatMap((r): [string, string][] => ['js', 'json', 'bash', 'python', 'css', 'html'].map((lang) => [lang, r])),
      ...Object.entries(samples).map(([lang, s]): [string, string] => [lang, big(s)]),
      ...hostile.flatMap((h): [string, string][] =>
        ['js', 'json', 'bash', 'python', 'css', 'html'].map((lang): [string, string] => [lang, h.repeat(Math.floor(SIZE / h.length))]),
      ),
    ]
    for (const [lang, code] of inputs) {
      const start = performance.now()
      const tokens = highlight(code, lang)
      const ms = performance.now() - start
      expect(code.length).toBeGreaterThan(90_000)
      expect(join(tokens)).toBe(code)
      expect(ms).toBeLessThan(1000)
    }
    // Inputs this large are scanned in full (the token limit applies after); a smaller realistic one comes back colored.
    for (const [lang, sample] of Object.entries(samples)) expect(highlight(sample.repeat(20), lang).length, lang).toBeGreaterThan(1)
    // The per-input bound above is the claim; this budget covers the hundred-odd inputs together, which pass vitest's
    // 5 s default on a loaded machine (it timed out at a load average of 50 with every input under its bound).
  }, 30_000)

  it('leaves a block that would color too many tokens plain, so a minified file never stalls a render', () => {
    const code = '1+'.repeat(6_000)
    expect(code.length).toBeLessThan(100_000)
    expect(highlight(code, 'js')).toEqual([{ k: null, v: code }])
    // Under the limit it is colored.
    expect(highlight('1+'.repeat(100), 'js').length).toBe(200)
  })

  it('leaves a block past the size cap plain, so a pasted log never stalls a render', () => {
    const code = 'const x = 1\n'.repeat(10_000)
    expect(code.length).toBeGreaterThan(100_000)
    expect(highlight(code, 'ts')).toEqual([{ k: null, v: code }])
  })
})

describe('js', () => {
  it('reads a regex literal as one string, and division as division', () => {
    expect(kinds('s.replace(/"/g, "")', 'js')).toContainEqual({ k: 'string', v: '/"/g' })
    expect(kinds('const re = /\\/\\/[/]/; // c', 'js')).toEqual([
      { k: 'keyword', v: 'const' },
      { k: 'string', v: '/\\/\\/[/]/' },
      { k: 'comment', v: '// c' },
    ])
    expect(kinds('const r = a / b / c', 'js')).toEqual([{ k: 'keyword', v: 'const' }])
  })

  it('colors keywords, strings and comments but not keywords inside identifiers', () => {
    const t = kinds('const x = "a" // c', 'js')
    expect(t).toContainEqual({ k: 'keyword', v: 'const' })
    expect(t).toContainEqual({ k: 'string', v: '"a"' })
    expect(t).toContainEqual({ k: 'comment', v: '// c' })
    expect(kinds('constant = ifx + inner', 'js').filter((x) => x.k === 'keyword')).toEqual([])
    expect(kinds('const_a = 1', 'js').some((x) => x.k === 'keyword')).toBe(false)
  })

  it('handles all string quote styles, escapes and unterminated strings', () => {
    expect(kinds(`'it\\'s' "q\\"q" \`t\``, 'js').map((x) => x.v)).toEqual([`'it\\'s'`, '"q\\"q"', '`t`'])
    const unterminated = highlight('"abc\nconst', 'js')
    expect(unterminated[0]).toEqual({ k: 'string', v: '"abc' })
    expect(unterminated.at(-1)).toEqual({ k: 'keyword', v: 'const' })
  })

  it('handles block comments, including unterminated ones', () => {
    expect(kinds('a /* x\ny */ b', 'js')).toEqual([{ k: 'comment', v: '/* x\ny */' }])
    expect(kinds('a /* never', 'js')).toEqual([{ k: 'comment', v: '/* never' }])
  })

  it('colors numbers in the supported forms', () => {
    const nums = kinds('0xFF 1_000 1.5e3 10n .5 0b101', 'js').map((t) => t.v)
    expect(nums).toEqual(['0xFF', '1_000', '1.5e3', '10n', '.5', '0b101'])
    expect(kinds('a1 = 2', 'js')).toEqual([{ k: 'number', v: '2' }])
  })

  it('colors types, functions and properties', () => {
    expect(kinds('new Map()', 'js')).toEqual([
      { k: 'keyword', v: 'new' },
      { k: 'type', v: 'Map' },
    ])
    expect(kinds('foo (1)', 'js')).toContainEqual({ k: 'function', v: 'foo' })
    expect(kinds('console.log(x)', 'js')).toEqual([{ k: 'function', v: 'log' }])
    expect(kinds('a.b + a.c', 'js')).toEqual([
      { k: 'property', v: 'b' },
      { k: 'property', v: 'c' },
    ])
    expect(kinds('if (x) {}', 'js')).toEqual([{ k: 'keyword', v: 'if' }])
    expect(kinds('[...rest]', 'js')).toEqual([])
  })
})

describe('json', () => {
  it('colors keys as properties and other strings as strings', () => {
    const t = kinds('{"a": "b", "c" : 1}', 'json')
    expect(t).toContainEqual({ k: 'property', v: '"a"' })
    expect(t).toContainEqual({ k: 'string', v: '"b"' })
    expect(t).toContainEqual({ k: 'property', v: '"c"' })
  })

  it('colors numbers and literals', () => {
    expect(kinds('[-1.5e2, true, false, null]', 'json')).toEqual([
      { k: 'number', v: '-1.5e2' },
      { k: 'keyword', v: 'true' },
      { k: 'keyword', v: 'false' },
      { k: 'keyword', v: 'null' },
    ])
  })

  it('treats escaped quotes inside keys and strings correctly', () => {
    expect(kinds('{"a\\"b": "c"}', 'json')).toEqual([
      { k: 'property', v: '"a\\"b"' },
      { k: 'string', v: '"c"' },
    ])
  })
})

describe('bash', () => {
  it('colors comments only at a word boundary', () => {
    expect(kinds('echo hi # note', 'bash')).toEqual([{ k: 'function', v: 'echo' }, { k: 'comment', v: '# note' }])
    expect(kinds('echo a#b', 'bash')).toEqual([{ k: 'function', v: 'echo' }])
    expect(kinds('# top\nls', 'bash')).toEqual([{ k: 'comment', v: '# top' }, { k: 'function', v: 'ls' }])
  })

  it('colors variables, flags and keywords', () => {
    expect(kinds('for f in $FILES ${HOME} $1; do ls -la --all; done', 'bash')).toEqual([
      { k: 'keyword', v: 'for' },
      { k: 'keyword', v: 'in' },
      { k: 'variable', v: '$FILES' },
      { k: 'variable', v: '${HOME}' },
      { k: 'variable', v: '$1' },
      { k: 'keyword', v: 'do' },
      { k: 'function', v: 'ls' },
      { k: 'attr', v: '-la' },
      { k: 'attr', v: '--all' },
      { k: 'keyword', v: 'done' },
    ])
  })

  it('colors strings and numbers, and does not treat hyphenated words as flags', () => {
    expect(kinds(`echo 'a b' "c $X" 42 pre-fix`, 'bash')).toEqual([
      { k: 'function', v: 'echo' },
      { k: 'string', v: "'a b'" },
      { k: 'string', v: '"c $X"' },
      { k: 'number', v: '42' },
    ])
  })

  it("colors each command's name where a command starts, not its arguments", () => {
    expect(kinds('cd ~/repo && pnpm build | grep ok; npx electron .\nsudo ./run.sh arg', 'bash')).toEqual([
      { k: 'function', v: 'cd' },
      { k: 'function', v: 'pnpm' },
      { k: 'function', v: 'grep' },
      { k: 'function', v: 'npx' },
      { k: 'function', v: 'sudo' },
      { k: 'function', v: './run.sh' },
    ])
    // A redirect's `>&` starts no command, an assignment's name is not one, and ordinary words stay plain.
    const names = (code: string) => kinds(code, 'bash').filter((t) => t.k === 'function').map((t) => t.v)
    expect(names('npm test 2>&1 | tee log')).toEqual(['npm', 'tee'])
    expect(names('FOO=1 make')).toEqual([])
    expect(names('echo the time is now')).toEqual(['echo'])
  })
})

describe('python', () => {
  it('colors def and class names, decorators and keywords', () => {
    const t = kinds('@app.route\ndef run(self):\n    pass\nclass Foo:\n    pass', 'python')
    expect(t).toContainEqual({ k: 'meta', v: '@app.route' })
    expect(t).toContainEqual({ k: 'function', v: 'run' })
    expect(t).toContainEqual({ k: 'type', v: 'Foo' })
    expect(t).toContainEqual({ k: 'keyword', v: 'def' })
    expect(t).toContainEqual({ k: 'keyword', v: 'self' })
    expect(t).toContainEqual({ k: 'keyword', v: 'pass' })
  })

  it('colors comments, prefixed strings, triple-quoted strings and numbers', () => {
    expect(kinds('x = f"a{b}" # hi', 'python')).toEqual([
      { k: 'string', v: 'f"a{b}"' },
      { k: 'comment', v: '# hi' },
    ])
    expect(kinds('"""a\nb""" 1_0 0x1F 2.5', 'python')).toEqual([
      { k: 'string', v: '"""a\nb"""' },
      { k: 'number', v: '1_0' },
      { k: 'number', v: '0x1F' },
      { k: 'number', v: '2.5' },
    ])
    expect(kinds('x = y @ z', 'python')).toEqual([])
  })

  it('colors call names but not keywords', () => {
    expect(kinds('print(x)\nif (x): pass', 'python')).toEqual([
      { k: 'function', v: 'print' },
      { k: 'keyword', v: 'if' },
      { k: 'keyword', v: 'pass' },
    ])
  })
})

describe('diff', () => {
  const text = 'diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n context\n-old\n+new\n'

  it('classifies lines and keeps newlines with their line', () => {
    expect(highlight(text, 'diff')).toEqual([
      { k: 'meta', v: 'diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n' },
      { k: null, v: ' context\n' },
      { k: 'removed', v: '-old\n' },
      { k: 'added', v: '+new\n' },
    ])
  })

  it('inside a hunk, a line starting --- or +++ is a removed or added line, not a header', () => {
    expect(highlight('@@ -1 +1 @@\n--- SQL comment\n+++ counter\ndiff --git a/y b/y\n--- a/y\n', 'diff')).toEqual([
      { k: 'meta', v: '@@ -1 +1 @@\n' },
      { k: 'removed', v: '--- SQL comment\n' },
      { k: 'added', v: '+++ counter\n' },
      { k: 'meta', v: 'diff --git a/y b/y\n--- a/y\n' },
    ])
  })

  it('ends a hunk by its line counts, so the next file header reads as a header', () => {
    const two = '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n--- a/y\n+++ b/y\n@@ -1,2 +1 @@\n ctx\n-gone\n'
    expect(highlight(two, 'diff')).toEqual([
      { k: 'meta', v: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n' },
      { k: 'removed', v: '-a\n' },
      { k: 'added', v: '+b\n' },
      { k: 'meta', v: '--- a/y\n+++ b/y\n@@ -1,2 +1 @@\n' },
      { k: null, v: ' ctx\n' },
      { k: 'removed', v: '-gone\n' },
    ])
  })

  it('handles a last line without a newline and CRLF', () => {
    expect(highlight('+a\r\n-b', 'patch')).toEqual([
      { k: 'added', v: '+a\r\n' },
      { k: 'removed', v: '-b' },
    ])
  })
})

describe('css', () => {
  it('colors properties, numbers with units, colors, at-rules and !important', () => {
    const t = kinds('@media (min-width: 10px) { a { color: #fff; margin: -2.5rem 0 !important } }', 'css')
    expect(t).toContainEqual({ k: 'keyword', v: '@media' })
    expect(t).toContainEqual({ k: 'property', v: 'min-width' })
    expect(t).toContainEqual({ k: 'number', v: '10px' })
    expect(t).toContainEqual({ k: 'property', v: 'color' })
    expect(t).toContainEqual({ k: 'number', v: '#fff' })
    expect(t).toContainEqual({ k: 'number', v: '-2.5rem' })
    expect(t).toContainEqual({ k: 'keyword', v: '!important' })
  })

  it('colors comments, strings and function names', () => {
    expect(kinds('/* c */ a { content: "x"; width: calc(1px) }', 'css')).toEqual([
      { k: 'comment', v: '/* c */' },
      { k: 'property', v: 'content' },
      { k: 'string', v: '"x"' },
      { k: 'property', v: 'width' },
      { k: 'function', v: 'calc' },
      { k: 'number', v: '1px' },
    ])
  })
})

describe('html', () => {
  it('colors tags, attributes and quoted values', () => {
    expect(kinds('<a href="/x" data-id=\'7\'>hi</a>', 'html')).toEqual([
      { k: 'tag', v: 'a' },
      { k: 'attr', v: 'href' },
      { k: 'string', v: '"/x"' },
      { k: 'attr', v: 'data-id' },
      { k: 'string', v: "'7'" },
      { k: 'tag', v: 'a' },
    ])
  })

  it('colors comments, doctype and entities', () => {
    expect(kinds('<!DOCTYPE html><!-- c --><p>a &amp; b &#169;</p>', 'html')).toEqual([
      { k: 'meta', v: '<!DOCTYPE html>' },
      { k: 'comment', v: '<!-- c -->' },
      { k: 'tag', v: 'p' },
      { k: 'number', v: '&amp;' },
      { k: 'number', v: '&#169;' },
      { k: 'tag', v: 'p' },
    ])
  })

  it('leaves apostrophes in text content alone', () => {
    expect(kinds("<p>don't panic</p>", 'html').filter((t) => t.k === 'string')).toEqual([])
  })
})
