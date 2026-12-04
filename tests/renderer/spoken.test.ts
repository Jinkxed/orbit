import { describe, expect, it } from 'vitest'
import { ANSWER_ON_SCREEN, REST_ON_SCREEN, SPOKEN_MAX, spokenSummary } from '../../src/renderer/voice/spoken'

describe('spokenSummary', () => {
  it('empty or blank input gives nothing', () => {
    expect(spokenSummary('')).toBe('')
    expect(spokenSummary('  \n\n ')).toBe('')
  })

  it('a short plain answer is spoken as it is, with nothing added', () => {
    expect(spokenSummary('The build passes.')).toBe('The build passes.')
    expect(spokenSummary('Renamed it. Tests pass.')).toBe('Renamed it. Tests pass.')
    expect(spokenSummary('No punctuation at all')).toBe('No punctuation at all')
  })

  it('keeps the first two sentences and says the rest is on screen', () => {
    expect(spokenSummary('One. Two! Three? Four.')).toBe(`One. Two! ${REST_ON_SCREEN}`)
  })

  it('does not split inside file names, versions or numbers', () => {
    expect(spokenSummary('I updated README.md to v2.1 and set the ratio to 3.5. Done.')).toBe(
      'I updated README.md to v2.1 and set the ratio to 3.5. Done.',
    )
  })

  it('leaves out fenced code blocks and says the rest is on screen', () => {
    const md = 'Here is the fix.\n\n```ts\nconst a = 1\nconsole.log(a)\n```\n'
    expect(spokenSummary(md)).toBe(`Here is the fix. ${REST_ON_SCREEN}`)
  })

  it('leaves out an unterminated fence to the end', () => {
    expect(spokenSummary('Run this.\n~~~\nrm -rf build\nmore')).toBe(`Run this. ${REST_ON_SCREEN}`)
  })

  it('an answer that is only code says the answer is on screen', () => {
    expect(spokenSummary('```\nfoo()\n```')).toBe(ANSWER_ON_SCREEN)
  })

  it('leaves out tables, with or without outer pipes', () => {
    const piped = 'Results below.\n\n| Name | Count |\n| --- | ---: |\n| a | 1 |\n| b | 2 |\n\nAll good.'
    expect(spokenSummary(piped)).toBe(`Results below. All good. ${REST_ON_SCREEN}`)
    const bare = 'Results.\n\nName | Count\n--- | ---\na | 1\n'
    expect(spokenSummary(bare)).toBe(`Results. ${REST_ON_SCREEN}`)
  })

  it('turns links into their text and drops images, HTML and bare URLs', () => {
    const md = 'See [the PR](https://github.com/x/y/pull/1) and ![chart](c.png) <b>now</b> at https://example.com today.'
    expect(spokenSummary(md)).toBe('See the PR and now at today.')
  })

  it('says a collapsible block as its summary, its folded body left on screen', () => {
    expect(spokenSummary('Done.\n\n<details><summary>Rulings I made</summary>\n\n1. Kept the cap\n</details>')).toBe(`Done. Rulings I made. ${REST_ON_SCREEN}`)
    // Without a summary, nothing of it is said.
    expect(spokenSummary('Done.\n\n<details>\nThe detail\n</details>')).toBe(`Done. ${REST_ON_SCREEN}`)
    // With nothing folded away, nothing is left on screen.
    expect(spokenSummary('<details><summary>No changes needed.</summary></details>')).toBe('No changes needed.')
    // One that shows open reads on into its body.
    expect(spokenSummary('<details open>\n<summary>Answer</summary>\n\nThe build passes.\n</details>')).toBe('Answer. The build passes.')
  })

  it('takes markdown syntax off: headings, emphasis, inline code, quotes, rules', () => {
    const md = '## Summary\n\n> **Bold** and *italic* and __strong__ and ~~gone~~ and `pnpm test` ran.\n\n---\n'
    expect(spokenSummary(md)).toBe('Summary. Bold and italic and strong and gone and pnpm test ran.')
  })

  it('a pipe in a sentence before a rule is not a table: the sentence is spoken', () => {
    expect(spokenSummary('Use a | b for the pipe.\n---\nDone.')).toBe('Use a | b for the pipe. Done.')
  })

  it('reads nested lists and quoted lists, and leaves code inside an item out', () => {
    expect(spokenSummary('- Fixed it\n  - in main\n\n  ```\nx\n  ```')).toBe(`Fixed it. in main. ${REST_ON_SCREEN}`)
    expect(spokenSummary('> 1. One')).toBe('One.')
  })

  it('keeps code spans that look like HTML', () => {
    expect(spokenSummary('It returns `Vec<String>` now.')).toBe('It returns Vec<String> now.')
  })

  it('keeps underscores inside identifiers', () => {
    expect(spokenSummary('Set max_retry_count to 3.')).toBe('Set max_retry_count to 3.')
  })

  it('reads list items as their own sentences', () => {
    const md = '- first item\n- second item\n- third item'
    expect(spokenSummary(md)).toBe(`first item. second item. ${REST_ON_SCREEN}`)
    expect(spokenSummary('1. Done already.\n2) [x] checked')).toBe('Done already. checked.')
  })

  it('collapses whitespace across wrapped lines', () => {
    expect(spokenSummary('This sentence\nwraps   across\n\tlines.')).toBe('This sentence wraps across lines.')
  })

  it('cuts a long answer at a word boundary near 300 characters and ends it as a sentence', () => {
    const words = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ')
    const out = spokenSummary(`${words}.`)
    expect(out.endsWith(`. ${REST_ON_SCREEN}`)).toBe(true)
    const body = out.slice(0, -(REST_ON_SCREEN.length + 2))
    expect(body.length).toBeLessThanOrEqual(SPOKEN_MAX)
    expect(body.length).toBeGreaterThan(SPOKEN_MAX - 10)
    // Whole words only: the last one is a complete wordN.
    expect(body).toMatch(/ word\d+$/)
    expect(words.startsWith(body)).toBe(true)
  })

  it('two long sentences are capped too', () => {
    const long = `${'a'.repeat(10)} ${'b '.repeat(200)}end.`
    const out = spokenSummary(long)
    expect(out.length).toBeLessThanOrEqual(SPOKEN_MAX + REST_ON_SCREEN.length + 2)
    expect(out.endsWith(REST_ON_SCREEN)).toBe(true)
  })

  it('a run longer than 300 characters with no space is cut at 300', () => {
    const run = 'x'.repeat(400)
    expect(spokenSummary(run)).toBe(`${'x'.repeat(SPOKEN_MAX)}. ${REST_ON_SCREEN}`)
  })

  it('a cut that lands after a comma, semicolon, colon, bracket or dash drops it', () => {
    for (const mark of [',', ';', ':', ' (', ' -']) {
      // The word that ends at the cut carries the mark; the cut keeps whole words up to 300 characters.
      const head = `${'a'.repeat(SPOKEN_MAX - 12)} last${mark}`
      const out = spokenSummary(`${head} ${'b'.repeat(20)} more words here`)
      expect(out).toBe(`${'a'.repeat(SPOKEN_MAX - 12)} last. ${REST_ON_SCREEN}`)
    }
  })

  it('a sentence ending in a quote or a bracket ends there', () => {
    expect(spokenSummary('He said "ship it." Then it shipped (all of it.) And more.')).toBe(
      `He said "ship it." Then it shipped (all of it.) ${REST_ON_SCREEN}`,
    )
  })

  it('an answer that is only a bare URL or an image says nothing', () => {
    expect(spokenSummary('https://example.com/report')).toBe('')
    expect(spokenSummary('![chart](chart.png)')).toBe('')
  })

  it('a Codex file citation is said as the file name', () => {
    expect(spokenSummary('Saved :codex-file-citation{path="/out/Marsh Responses.xlsx" purpose="output"}.')).toBe('Saved Marsh Responses.xlsx.')
  })
})

