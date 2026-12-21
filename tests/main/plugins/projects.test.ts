// @vitest-environment node
import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import { expect, it, vi } from 'vitest'
import { openDb } from '../../../src/main/store/db'
import { homePublications } from '../../../src/main/plugins/homeReferences'
import { projectActivation, type ProjectNavigation } from '../../../src/main/plugins/projects'
import { redeemDraft } from '../../../src/main/plugins/drafts'
import { parseConnector } from '../../../src/shared/plugins/connector'
import type { ProjectNotice } from '../../../src/shared/plugins/projects'
import { outsideRow } from '../../renderer/helpers'
import { connector } from './sampleConnector'

vi.mock('electron', () => ({ shell: {} }))
vi.mock('../../../src/main/plugins/repositoryTrust', () => ({ requireApproval: () => 'revision' }))
vi.mock('../../../src/main/sites/chatgptSites', () => ({ CODEX_APPS_SERVER: 'apps', configuredMcpServers: async () => [] }))
vi.mock('../../../src/main/providers/codex/appServer', () => ({
  startEphemeralThread: async () => 'thread',
  openAppServer: async () => ({ rpc, cwd: '/', close: async () => {} }),
}))

const profile = parseConnector({ ...connector, operations: [
  ...connector.operations,
  { name: 'get_name', variants: [{ args: {}, fields: ['name'], remember: 'name' }] },
  { name: 'get_match', variants: [{ args: { query: { format: 'observed' } }, fields: ['uuid'] }] },
] })
const tools = Object.fromEntries(profile.operations.map(op => {
  const name = 'sample.' + op.name
  return [name, { name, _meta: { connector_id: 'sample', link_id: 'link' },
    annotations: { readOnlyHint: true, destructiveHint: false } }]
}))
const item = randomUUID()
const account = { workspaceId: randomUUID(), userId: randomUUID() }
let identity = account
async function rpc(method: string, { tool }: { tool: string }) {
  if (method === 'mcpServerStatus/list') return { data: [{ name: 'apps', tools }] }
  switch (tool) {
    case 'sample.get_workspace': return { structuredContent: { id: identity.workspaceId } }
    case 'sample.get_user': return { structuredContent: { id: identity.userId } }
    case 'sample.get_name': return { structuredContent: { name: 'Harbor' } }
    case 'sample.get_match': return { structuredContent: { uuid: item } }
    default: throw new Error('Unexpected tool')
  }
}

function fixture() {
  identity = account
  const db = openDb(':memory:')
  const owner = {} as WebContents
  const host = { db, rows: () => [outsideRow({ id: 'conversation' })], binary: async () => 'fixture' }
  const navigation: ProjectNavigation = new Map()
  const home = homePublications(undefined, () => true, () => {})
  const notices: ProjectNotice[] = []
  const activate = () => projectActivation(host, '1:2:sample', null, notice => notices.push(notice),
    navigation, home.activate(owner, () => true), profile, owner, () => true)
  return { db, activate, notices, owner }
}

it.each(['userId', 'workspaceId', 'unchanged'])('returns a navigation key once, scoped to the verified account (%s)', async change => {
  const { db, activate } = fixture()
  try {
    const first = activate()
    const result = await first.call('connect', undefined) as { sessions: { families: { root: string }[] } }
    await first.call('open', { ref: result.sessions.families[0].root, returnKey: 'private anchor' })
    first.dispose()
    if (change !== 'unchanged') identity = { ...account, [change]: randomUUID() }
    const second = activate()
    const reply = await second.call('connect', undefined) as { returnKey?: string }
    expect(reply.returnKey).toBe(change === 'unchanged' ? 'private anchor' : undefined)
    second.dispose()
    identity = account
    const third = activate()
    expect((await third.call('connect', undefined) as { returnKey?: string }).returnKey).toBeUndefined()
    third.dispose()
  } finally { db.close() }
})

it('requires selector evidence inside each draft before preview and replays it at Send', async () => {
  const { db, activate, notices, owner } = fixture()
  const view = activate()
  const name = { operation: 'get_name', args: {} }
  const match = { operation: 'get_match', args: { query: 'Harbor' } }
  try {
    await view.call('connect', undefined)
    await view.call('read', name)
    await view.call('beginContext', undefined)
    await expect(view.call('contextRead', match)).rejects.toThrow(/contextRead.*beginContext/)
    expect(notices).toEqual([])
    await view.call('contextRead', name)
    await view.call('beginContext', undefined)
    await expect(view.call('contextRead', match)).rejects.toThrow(/contextRead.*beginContext/)
    await view.call('contextRead', name)
    await view.call('contextRead', match)
    await view.call('compose', { title: 'Item', context: 'Harbor', primary: item, directProjectId: null })
    const preview = notices.find(n => n.kind === 'compose')
    expect(preview).toBeDefined()
    await expect(redeemDraft(owner, preview!.id)).resolves.toMatchObject({ context: 'Harbor' })
  } finally { view.dispose(); db.close() }
})
