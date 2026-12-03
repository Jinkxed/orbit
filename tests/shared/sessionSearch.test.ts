import { describe, expect, it } from 'vitest'
import { indexSessions, matchSessions } from '../../src/shared/sessionSearch'
import { outsideRow } from '../renderer/helpers'

const at = (day: number) => new Date(Date.UTC(2026, 10, day)).toISOString()

describe('matchSessions', () => {
  const login = outsideRow({ id: 'login', title: 'Fix the login bug', firstMessage: 'users cannot sign in', folder: '~/code/app', lastActivityAt: at(3) })
  const untitled = outsideRow({ id: 'untitled', title: null, firstMessage: 'Why does LOGIN redirect twice?', folder: '~/code/web', lastActivityAt: at(5) })
  const deploy = outsideRow({ id: 'deploy', title: 'Deploy pipeline', firstMessage: 'set up render', folder: '~/code/login-service', lastActivityAt: at(9) })
  const pricing = outsideRow({ id: 'pricing', title: 'Pricing page', firstMessage: 'copy edits', folder: '~/docs', lastActivityAt: at(10) })
  const rows = [login, untitled, deploy, pricing]
  const ids = (q: string, limit?: number) => matchSessions(indexSessions(rows), q, limit).map((r) => r.id)

  it('matches title, first message and folder, case-insensitively; title matches first, then newest', () => {
    // "untitled" names itself by its first message, so that is its title. "deploy" matches only by folder.
    expect(ids('login')).toEqual(['untitled', 'login', 'deploy'])
  })

  it('needs every word, each anywhere in the session', () => {
    expect(ids('login app')).toEqual(['login'])
    expect(ids('render code')).toEqual(['deploy'])
    expect(ids('login pricing')).toEqual([])
  })

  it('matches the worktree folder', () => {
    const wt = outsideRow({ id: 'wt', title: 'Spike', firstMessage: 'try it', folder: '~/code/app', worktree: { name: 'feat-x', path: '~/code/app/.claude/worktrees/feat-x' } })
    expect(matchSessions(indexSessions([wt]), 'feat-x').map((r) => r.id)).toEqual(['wt'])
  })

  it('a pasted absolute path under home matches the home-relative folder', () => {
    expect(ids('/Users/chad/code/login-service')).toEqual(['deploy'])
    expect(ids('/Users/chad/code/app')).toEqual(['login'])
    // Home itself, pasted with its slash, reads as ~/ (every session under home).
    expect(ids('/Users/chad/')).toEqual(['pricing', 'deploy', 'untitled', 'login'])
    // Another root is not home.
    expect(ids('/opt/code/app')).toEqual([])
  })

  it('a path still matches as typed, and a bare /users/<x> is not read as home', () => {
    const route = outsideRow({ id: 'route', title: 'API', firstMessage: 'GET /users/123 returns 500', folder: '/Users/Shared/api' })
    const index = indexSessions([...rows, route])
    expect(matchSessions(index, '/users/123').map((r) => r.id)).toEqual(['route'])
    // A folder outside home arrives absolute, and matches as typed.
    expect(matchSessions(index, '/Users/Shared/api').map((r) => r.id)).toEqual(['route'])
  })

  it('searches the whole first message when the shown one was cut short', () => {
    const long = outsideRow({ id: 'long', title: 'Long prompt', firstMessage: 'start of it…', fullFirstMessage: 'start of it and much later a zebracorn appears' })
    expect(matchSessions(indexSessions([long]), 'zebracorn').map((r) => r.id)).toEqual(['long'])
  })

  it('the shown first message stays searchable beside the whole one, even an empty whole one', () => {
    const replied = outsideRow({ id: 'replied', title: 'T', firstMessage: 'reconcile the ledger', fullFirstMessage: '' })
    expect(matchSessions(indexSessions([replied]), 'ledger').map((r) => r.id)).toEqual(['replied'])
  })

  it('a blank query matches nothing, and the limit caps the list', () => {
    expect(ids('   ')).toEqual([])
    expect(ids('code', 2)).toEqual(['deploy', 'untitled'])
  })

  it('treats regex and markup characters as plain text', () => {
    const odd = outsideRow({ id: 'odd', title: 'a.*b <i>x</i>', firstMessage: 'm' })
    expect(matchSessions(indexSessions([odd, login]), '.*').map((r) => r.id)).toEqual(['odd'])
    expect(matchSessions(indexSessions([odd]), '<i>').map((r) => r.id)).toEqual(['odd'])
  })
})
