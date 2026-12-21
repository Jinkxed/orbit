// @vitest-environment node
import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import { expect, it, vi } from 'vitest'
import { compileProfile } from '../../../src/main/plugins/projection'
import { draftBuilder, redeemDraft } from '../../../src/main/plugins/drafts'
import { referenceAdapter } from '../../../src/main/plugins/references'
import { referenceEvidence } from '../../../src/main/plugins/homeReferences'
import { parseConnector, lookupRequest } from '../../../src/shared/plugins/connector'
import { openDb } from '../../../src/main/store/db'
import { connector } from './sampleConnector'

const revision = vi.hoisted(() => vi.fn(() => 'original'))
vi.mock('../../../src/main/plugins/repositoryTrust', () => ({ requireApproval: revision }))

const account = { workspaceId: randomUUID(), userId: randomUUID(), workspaceSlug: 'team' }
const id = randomUUID()
const request = lookupRequest(connector, id)
const item = { id: 'AB-2', uuid: id, url: 'https://example.org/team/item/AB-2' }

it('rejects mutations, duplicate tools, unrestricted selectors and alternate user probes', () => {
  const extra = (name: string, format: string) => ({ ...connector, operations: [...connector.operations,
    { name, variants: [{ args: { query: { format } }, fields: ['id'] }] }] })
  expect(() => parseConnector(extra('update_item','uuid'))).toThrow()
  expect(() => parseConnector(extra('get_user','uuid'))).toThrow()
  expect(() => parseConnector(extra('get_other','text'))).toThrow()
  expect(() => parseConnector({ ...connector, user: 'get_item', lookup: 'get_user' })).toThrow()
  const profile = compileProfile(connector)
  expect(() => profile.request({ operation:'get_user', args:{query:'anyone'} })).toThrow()
  expect(() => profile.request({ operation:'get_item', args:{id,secret:true} })).toThrow()
  expect(profile.projectResponse(profile.request(request), { ...item, private:'secret' }, account)).toEqual(item)
})

it('projects nested results, restricts membership to self and exchanges each cursor once', () => {
  const profile = compileProfile(parseConnector({ ...connector, operations: [...connector.operations,
    { name:'list_items', rows:'items', variants:[{args:{}, fields:['details.title'], self:['people']}] }] }))
  const first = profile.request({operation:'list_items',args:{}})
  const page = profile.projectResponse(first, {
    items:[{details:{title:'Name',private:'secret'},people:[{id:account.userId,email:'secret'},{id}]}],
    hasNextPage:true, cursor:'provider-token',
  },account) as Record<string,unknown>
  expect(page.items).toEqual([{details:{title:'Name'},people:[{id:account.userId}]}])
  expect(page.cursor).not.toEqual('provider-token')
  const next = {operation:'list_items',args:{cursor:page.cursor}}
  expect(profile.request(next).args.cursor).toEqual('provider-token')
  expect(() => profile.request(next)).toThrow()
})

function fixture() {
  const db = openDb(':memory:')
  const read = vi.fn(async (_input: unknown) => item)
  const connect = vi.fn(async () => account)
  const host = { db, rows: () => [], binary: async () => null, connector: () => ({read,connect,contextReader: () => read,verify:async () => {}}) }
  return { db, host, connect, read }
}

it('only publishes a verified link for the current account and invalidates replaced evidence', async () => {
  const { db, host } = fixture()
  try {
    const adapter = referenceAdapter(host,connector,()=>{})
    const proof = referenceEvidence()
    proof.remember(adapter.fromRead!(item,account),1)
    expect(proof.verify({ key:item.id, url:item.url })).toMatchObject({ id })
    expect(await adapter.resolve(account,id,new AbortController().signal)).toMatchObject({id})
    proof.remember(adapter.fromRead!({...item,url:'https://example.org/other/item/AB-2'},account),2)
    expect(() => proof.verify({key:item.id,url:item.url})).toThrow()
  } finally { db.close() }
})

it.each(['success','data','account','permission','renderer'])('checks draft replay and single use on %s', async change => {
  revision.mockReturnValue('original')
  const { db, host, read, connect } = fixture()
  const owner = {} as WebContents
  let current = true
  try {
    const drafts = draftBuilder(owner,()=>current,host,connector,'1:2:fixture','original',account)
    const proposal = { title:'Example', context:'User-visible text', primary:id, directProjectId:null }
    expect(() => drafts.finish(proposal)).toThrow()
    drafts.begin(async () => item)
    await drafts.read(request)
    expect(() => drafts.finish({ ...proposal, primary: randomUUID() })).toThrow()
    const draft = drafts.finish(proposal)
    if (change === 'permission') revision.mockReturnValue('revoked')
    if (change === 'data') read.mockResolvedValue({...item,id:'AB-3'})
    if (change === 'account') connect.mockResolvedValue({...account,userId:randomUUID()})
    if (change === 'renderer') current = false
    await expect(redeemDraft({} as WebContents,draft.id)).rejects.toThrow()
    if (change === 'success') {
      const result = await redeemDraft(owner,draft.id)
      expect(result.context).toEqual(proposal.context)
      expect(read).toHaveBeenCalledWith(request)
      revision.mockReturnValue('revoked')
      expect(result.check).toThrow()
    }
    await expect(redeemDraft(owner,draft.id)).rejects.toThrow()
  } finally { db.close() }
})

it.each([null, {}, { name: 'missing ID' }, { id: 'invalid' }])('omits malformed self-only fields even if selected (%j)', bad => {
  const profile = compileProfile(parseConnector({ ...connector, operations: [...connector.operations,
    { name: 'get_team', variants: [{ args: {}, fields: ['title', 'people.id', 'people.name', 'lead.name'], self: ['people', 'lead'] }] }] }))
  const request = profile.request({ operation: 'get_team', args: {} })
  const other = { id, name: 'Other user' }
  const response = profile.projectResponse(request, { title: 'Team', people: [other, bad], lead: bad }, account)
  expect(response).toEqual({ title: 'Team', ...(bad === null && { lead: null }) })
})
