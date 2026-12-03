import { StringDecoder } from 'node:string_decoder'

/** A chunk handler that calls its line callback for each complete line; `flush` hands over a final partial line. */
export interface LineSplitter {
  (chunk: Buffer | string): void
  /** Calls the line callback with what is left after the last newline, if it is not blank. */
  flush(): void
}

/**
 * Splits a stream's chunks into lines for `onLine`, skipping blank ones. A partial line (and a character split across
 * chunks) is held until the rest arrives; each chunk is searched for newlines once, and a line that spans chunks is
 * joined once, when its newline comes.
 */
export function lineSplitter(onLine: (line: string) => void): LineSplitter {
  const decoder = new StringDecoder('utf8')
  let partial: string[] = []
  const take = (line: string) => {
    if (line.trim()) onLine(line)
  }
  const split = (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
    let start = 0
    for (let nl = text.indexOf('\n'); nl !== -1; nl = text.indexOf('\n', start)) {
      const tail = text.slice(start, nl)
      start = nl + 1
      if (partial.length === 0) {
        take(tail)
        continue
      }
      partial.push(tail)
      const line = partial.join('')
      partial = []
      take(line)
    }
    if (start < text.length) partial.push(text.slice(start))
  }
  return Object.assign(split, {
    flush: () => {
      partial.push(decoder.end())
      const line = partial.join('')
      partial = []
      take(line)
    },
  })
}
