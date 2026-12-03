import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { claudeConfigDir } from '../../../src/main/providers/claude/configDir'
import { claudeProjectsDir } from '../../../src/main/providers/claude/history'

describe('claudeProjectsDir', () => {
  it('is CLAUDE_PROJECTS_DIR when set, over CLAUDE_CONFIG_DIR', () => {
    expect(claudeProjectsDir({ CLAUDE_PROJECTS_DIR: '/tmp/projects', CLAUDE_CONFIG_DIR: '/tmp/config' })).toBe('/tmp/projects')
  })

  it("is the projects folder in CLAUDE_CONFIG_DIR, where the CLI keeps it", () => {
    expect(claudeProjectsDir({ CLAUDE_CONFIG_DIR: '/tmp/config' })).toBe('/tmp/config/projects')
  })

  it('is ~/.claude/projects with neither set, or either empty', () => {
    const home = join(homedir(), '.claude', 'projects')
    expect(claudeProjectsDir({})).toBe(home)
    expect(claudeProjectsDir({ CLAUDE_PROJECTS_DIR: '', CLAUDE_CONFIG_DIR: '' })).toBe(home)
  })
})

describe('claudeConfigDir', () => {
  it('is CLAUDE_CONFIG_DIR when set, else ~/.claude, an empty one counting as unset', () => {
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: '/tmp/config' })).toBe('/tmp/config')
    expect(claudeConfigDir({})).toBe(join(homedir(), '.claude'))
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: '' })).toBe(join(homedir(), '.claude'))
  })
})
