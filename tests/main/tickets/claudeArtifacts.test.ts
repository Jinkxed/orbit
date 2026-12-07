// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { artifactCall, artifactUrl } from '../../../src/main/tickets/claudeArtifacts'
import { ToolCallLineReader } from '../../../src/main/tickets/parse'
import { artifactResult, artifactUse, NOW, PAGE, PAGE_2, SESSION, T1, T2 } from './artifactFixtures'

function feedAll(reader: ToolCallLineReader, lines: string[]): void {
  let at = 0
  for (const line of lines) {
    reader.feed(line, at)
    at += Buffer.byteLength(line) + 1
  }
}

const reader = () => new ToolCallLineReader('claude', () => NOW, SESSION)
const finds = (lines: string[]) => {
  const r = reader()
  feedAll(r, lines)
  return r.artifactFinds()
}

describe('ToolCallLineReader: Claude artifact calls', () => {
  it('a create yields the page at its result line time, titled by the call, by the session, and nothing of its files', () => {
    const f = finds([
      artifactUse('toolu_1', 'Artifact', { action: 'publish', type_url: 'https://claude.ai/artifact/TypeTypeType', title: 'Quarterly plan', auto_open: true }, T1),
      artifactResult('toolu_1', `Created a new Artifact at ${PAGE} (version 17946-6aae) from the Artifact type https://claude.ai/artifact/TypeTypeType.\nFILE BODY NEVER KEPT`, T2),
    ])
    expect(f).toEqual({ published: [{ url: PAGE, title: 'Quarterly plan', at: Date.parse(T2), by: SESSION }], titles: [], deleted: [] })
    expect(JSON.stringify(f)).not.toContain('NEVER KEPT')
  })

  it('an update with no action names the page with no title; a published file takes its description as the title', () => {
    const f = finds([
      artifactUse('toolu_1', 'Artifact', { url: PAGE, root: '/tmp/x', file_path: '/tmp/x/index.html', files: [], label: 'Slide 3 rework' }, T1),
      artifactResult('toolu_1', `Updated the Artifact at ${PAGE} (Version 21, version id 1796-e4bd) with /tmp/x/index.html`, T2),
      artifactUse('toolu_2', 'Artifact', { action: 'publish', file_path: '/tmp/y.html', description: 'Board brief\nfor December: give agents defined work. Then more.', icon: 'chart' }, T1),
      artifactResult('toolu_2', `Published /private/tmp/y.html at ${PAGE_2} (Version 1, version id 1794-9c44) Icon: "chart".`, T2),
    ])
    expect(f.published).toEqual([
      { url: PAGE, title: null, at: Date.parse(T2), by: SESSION },
      { url: PAGE_2, title: 'Board brief for December', at: Date.parse(T2), by: SESSION },
    ])
  })

  it('an asset upload, an asset delete, a failed publish and a read publish nothing', () => {
    const f = finds([
      artifactUse('toolu_1', 'Artifact', { action: 'publish', url: PAGE, asset: true, file_path: '/tmp/d.json' }, T1),
      artifactResult('toolu_1', `Asset uploaded: "d.json" (12 bytes) is now stored in the artifact as "/_blob/abc"`, T2),
      artifactUse('toolu_2', 'Artifact', { action: 'delete', url: PAGE, path: '_blob/abc' }, T1),
      artifactResult('toolu_2', 'Asset deleted: _blob/abc is gone from the artifact\'s asset store.', T2),
      artifactUse('toolu_3', 'Artifact', { action: 'publish', url: PAGE, root: '/tmp/x', file_path: '/tmp/x/a.html' }, T1),
      artifactResult('toolu_3', `<tool_use_error>File not found: /tmp/x/a.html at ${PAGE}</tool_use_error>`, T2),
      artifactUse('toolu_4', 'Artifact', { action: 'open', url: PAGE }, T1),
      artifactResult('toolu_4', `Opened the Artifact at ${PAGE} for the user.`, T2),
    ])
    expect(f).toEqual({ published: [], titles: [], deleted: [] })
  })

  it('a delete naming only the page deletes it when its answer says so, and not when it failed', () => {
    expect(
      finds([artifactUse('toolu_1', 'Artifact', { action: 'delete', url: PAGE }, T1), artifactResult('toolu_1', `Deleted the Artifact at ${PAGE}.`, T2)]),
    ).toEqual({ published: [], titles: [], deleted: [{ url: PAGE, at: Date.parse(T2) }] })
    expect(
      finds([
        artifactUse('toolu_1', 'Artifact', { action: 'delete', url: PAGE }, T1),
        artifactResult('toolu_1', '<tool_use_error>Could not delete: not the owner</tool_use_error>', T2),
        artifactUse('toolu_2', 'Artifact', { action: 'delete', url: PAGE }, T1),
        artifactResult('toolu_2', `Error: the Artifact at ${PAGE} could not be deleted (permission denied)`, T2),
      ]).deleted,
    ).toEqual([])
  })

  it('publish_files names the page in its JSON answer; get_artifact gives a title, never a publish', () => {
    const answer = `{"authorship_notice":"<artifact-content-authored-by-others/>","url":"${PAGE}","version":"1796-454e","files_kept":"TEXT NEVER KEPT"}`
    const f = finds([
      artifactUse('toolu_1', 'mcp__claude-artifacts__publish_files', { slug: 'daad9fc5', files: [], label: 'v2' }, T1),
      artifactResult('toolu_1', answer, T2),
      artifactUse('toolu_2', 'mcp__claude-artifacts__get_artifact', { slug: PAGE_2 }, T1),
      artifactResult('toolu_2', JSON.stringify({ slug: 'c918', title: 'How we build', url: PAGE_2, version: '1796-b515', read: 'owner' }), T2),
    ])
    expect(f).toEqual({
      published: [{ url: PAGE, title: null, at: Date.parse(T2), by: SESSION }],
      titles: [{ url: PAGE_2, title: 'How we build', at: Date.parse(T2) }],
      deleted: [],
    })
    expect(JSON.stringify(f)).not.toContain('NEVER KEPT')
  })

  it('a result Claude marks failed publishes, retitles and deletes nothing, whatever it names', () => {
    const answer = `{"error":"conflict: base_version is stale","url":"${PAGE}"}`
    expect(
      finds([
        artifactUse('toolu_1', 'mcp__claude-artifacts__publish_files', { slug: 'x', files: [] }, T1),
        artifactResult('toolu_1', answer, T2, SESSION, true),
        artifactUse('toolu_2', 'Artifact', { action: 'delete', url: PAGE }, T1),
        artifactResult('toolu_2', `Deleted the Artifact at ${PAGE}.`, T2, SESSION, true),
      ]),
    ).toEqual({ published: [], titles: [], deleted: [] })
  })

  it('reads an address the answer ends a sentence with', () => {
    const f = finds([
      artifactUse('toolu_1', 'Artifact', { action: 'publish', title: 'Plan' }, T1),
      artifactResult('toolu_1', `Updated the Artifact at ${PAGE}.`, T2),
    ])
    expect(f.published.map((p) => p.url)).toEqual([PAGE])
  })

  it('titles a page from its description by its first clause, not at an abbreviation, and keeps it short', () => {
    const titleOf = (description: string) =>
      finds([
        artifactUse('toolu_1', 'Artifact', { action: 'publish', file_path: '/tmp/a.html', description }, T1),
        artifactResult('toolu_1', `Published /tmp/a.html at ${PAGE} (Version 1)`, T2),
      ]).published[0]!.title
    expect(titleOf('Acme Inc. board deck for Q4')).toBe('Acme Inc. board deck for Q4')
    expect(titleOf('December board brief: give agents defined work.')).toBe('December board brief')
    expect(titleOf('A plan. With more after it')).toBe('A plan')
    expect(titleOf('Revenue by day. Includes forecasts.')).toBe('Revenue by day')
    expect(titleOf("Dr. Smith's review: notes")).toBe("Dr. Smith's review")
    expect(titleOf('U.S. revenue by region: Q4 results')).toBe('U.S. revenue by region')
    expect(titleOf('x'.repeat(150))!.length).toBeLessThanOrEqual(80)
  })

  it("a fork's inherited line credits the session that made it", () => {
    const f = finds([
      artifactUse('toolu_1', 'Artifact', { action: 'publish', title: 'Plan' }, T1, 'parent-session'),
      artifactResult('toolu_1', `Created a new Artifact at ${PAGE} (version 1)`, T2, 'parent-session'),
    ])
    expect(f.published.map((p) => p.by)).toEqual(['parent-session'])
  })

  it('keeps only pages on claude.ai', () => {
    expect(artifactUrl(PAGE)).toBe(PAGE)
    expect(artifactUrl('https://claude.ai/code/artifact/6c9a9a81-42b2-4cee-8837-7a1c646200c6')).toBe('https://claude.ai/code/artifact/6c9a9a81-42b2-4cee-8837-7a1c646200c6')
    expect(artifactUrl('http://claude.ai/artifact/abc')).toBeNull()
    expect(artifactUrl('https://evil.example/artifact/abc')).toBeNull()
    expect(artifactUrl('https://claude.ai/artifact/abc/../../settings')).toBeNull()
    expect(artifactUrl('https://claude.ai/artifact/abc?x=1')).toBeNull()
    const f = finds([
      artifactUse('toolu_1', 'Artifact', { action: 'publish', title: 'Plan' }, T1),
      artifactResult('toolu_1', 'Created a new Artifact at https://claude.ai.evil.example/artifact/abc (version 1)', T2),
    ])
    expect(f.published).toEqual([])
  })

  it('reads only the calls that publish, delete or read an artifact', () => {
    expect(artifactCall('ArtifactData', { action: 'set', url: PAGE })).toBeNull()
    expect(artifactCall('Artifact', { action: 'list', scope: 'mine' })).toBeNull()
    expect(artifactCall('mcp__claude-artifacts__upload_asset', { slug: 'x' })).toBeNull()
    expect(artifactCall('Artifact', 'not an object')).toBeNull()
  })
})
