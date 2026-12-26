import { describe, expect, it } from 'vitest'
import { httpUrl, isEvidenceUrl, linkKind } from '../../src/shared/urls'

describe('isEvidenceUrl', () => {
  it('keeps only https URLs on the connector hosts', () => {
    const keep = [
      'https://example-workspace.slack.com/archives/C1/p2',
      'https://slack.com/x',
      'https://linear.app/example-workspace/issue/SAMPLE-5001',
      'https://mail.google.com/mail/u/0/#inbox/1',
      'https://docs.google.com/document/d/1',
      'https://drive.google.com/file/d/1',
      'https://calendar.google.com/x',
      'https://granola.ai/n/1',
      'https://notes.granola.ai/d/1',
    ]
    const drop = [
      'http://wiki.test/page',
      'https://evil.example/?q=liability-cap-12-months',
      'https://slack.com.evil.example/x',
      'https://evilslack.com/x',
      'https://linear.app.evil.example/x',
      'https://sub.linear.app.evil.example/x',
      'http://linear.app/example-workspace/issue/SAMPLE-5001',
      'https://user:pw@evil.example@docs.google.com.evil.example/',
      // Google hosts beyond the four connector apps can run code or redirect anywhere.
      'https://script.google.com/macros/s/abc/exec?q=leak',
      'https://www.google.com/url?q=https://evil.example',
      'https://google.com/x',
      'https://sites.google.com/view/x',
      'https://user@docs.google.com/document/d/1',
      'mcp__claude_ai_Linear__list_teams',
      'file:///etc/hosts',
      'javascript:alert(1)',
      '',
    ]
    expect(keep.filter(isEvidenceUrl)).toEqual(keep)
    expect(drop.filter(isEvidenceUrl)).toEqual([])
  })
})

describe('httpUrl', () => {
  it('parses http and https only', () => {
    expect(httpUrl('https://example.com/a')?.href).toBe('https://example.com/a')
    expect(httpUrl('http://localhost:3000/')?.host).toBe('localhost:3000')
    for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'mailto:a@b.c', 'not a url', '', 42, null]) {
      expect(httpUrl(bad)).toBeNull()
    }
  })
})

describe('linkKind', () => {
  it('recognizes sessions separately from other supported Orbit places', () => {
    expect(linkKind('orbit://session/codex/019a7c3e-55d1')).toBe('session')
    expect(linkKind(' orbit://session/claude/abc ')).toBe('session')
    for (const kind of ['task', 'site', 'agent', 'group', 'meeting', 'shift', 'reminder']) {
      expect(linkKind(`orbit://${kind}/local-object`)).toBe('orbit-object')
    }
    for (const href of ['orbit://project/local-project', 'orbit://unknown/local-object', 'orbit://site/id/extra', 'orbit://settings', 'orbit://session/claude', 'orbit://session/claude/abc#x', 'orbit://session/x/abc']) expect(linkKind(href), href).toBeNull()
  })

  it('refuses protocol-relative, backslash authority-relative and C0 control-char URLs so they never render or open as local files', () => {
    for (const href of [
      '//example.org/data',
      '  //server/share/notes.md  ',
      '/\\example.org/data',
      '\\/example.org/data',
      '\\\\server\\share\\notes.md',
      '/\t/example.org/data',
      '\u0001//evil.example/leak',
      'file\t://server/share/a.md',
      'java\tscript:alert(1)',
      '\u0001mailto:user@example.com',
      'or\tbit://session/claude/00000002-0000',
    ]) {
      expect(linkKind(href), href).toBeNull()
    }
  })
})
