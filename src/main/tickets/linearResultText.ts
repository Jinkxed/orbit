const FIELD = /^( *)([A-Za-z]+):[ \t]*(\S[^\r\n]*)$/
const FIELD_NAMES = new Map(['id', 'uuid', 'identifier', 'title', 'url', 'entityName', 'type', 'status',
  'statusType', 'createdAt', 'updatedAt'].map((key) => [key.toLowerCase(), key]))

function fields(lines: string[], indent: number): Record<string, string> | null {
  if (!lines.length) return null
  const record: Record<string, string> = {}
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    // Ignore additional selected fields and their indented children. They cannot supply issue identity.
    if (indent === 2 && /^  (?:archivedAt|team|creator|assignee|priority|projectMilestone|project|parentIssue|description|attachments|relations|labels|previousIdentifiers):(?: |$)/.test(line)) {
      while (lines[i + 1]?.startsWith('   ')) i++
      continue
    }
    if (indent === 2 && line === '  trashed: false') continue
    const match = FIELD.exec(line)
    if (!match || match[1].length !== indent) return null
    const key = FIELD_NAMES.get(match[2].toLowerCase())
    if (!key || Object.hasOwn(record, key)) return null
    record[key] = match[3].trimEnd()
  }
  return record
}

/** Only the connector's two indented envelopes and flat, field-only results. Values stay on one line. */
export function linearResultText(text: string): Record<string, unknown> | null | undefined {
  // Large entity descriptions are skipped above. Their input already fits the record scan budget.
  if (text.length > 16_384 && !/^entities:\r?\n/.test(text)) return null
  if (!/^(?: *(?:issue|entities|id|identifier|uuid|url|title):|\s*[\[{])/im.test(text)) return undefined
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/)
  if (lines[0] === 'issue:') {
    const issue = fields(lines.slice(1), 1)
    return issue && { issue }
  }
  if (lines[0] !== 'entities:') return text.length <= 4096 ? fields(text.trim().split(/\r?\n/), 0) : null
  if (lines[1] !== ' -') return null

  const entities = []
  let start = 2
  for (let i = start; i <= lines.length; i++) {
    if (i !== lines.length && lines[i] !== ' -') continue
    const entity = fields(lines.slice(start, i), 2)
    if (!entity) return null
    entities.push(entity)
    start = i + 1
  }
  return { entities }
}
