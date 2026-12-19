// @vitest-environment node
import { connector } from './sampleConnector'
import { expect, it } from 'vitest'
import { openDb } from '../../../src/main/store/db'
import { projectRecords, rekeyRecords } from '../../../src/main/plugins/records'
import { publicRef } from '../../../src/main/plugins/cards'
import { PluginStore } from '../../../src/main/store/plugins'
import { parseManifest, PROJECT_GRANTS } from '../../../src/shared/plugins/manifest'
import sample from '../../../examples/session-shortcut/manifest.json'

it('requires the complete declared read grant on API 1.0 and keeps unprivileged plugins unchanged', () => {
  const manifest = { ...sample, orbitApi:'^1.0.0', connector, grants: PROJECT_GRANTS }
  expect(parseManifest(manifest, '1.0.0')).toEqual(manifest)
  expect(() => parseManifest(manifest, '0.9.0')).toThrow()
  expect(() => parseManifest({ ...manifest, grants:[...PROJECT_GRANTS, 'background'] }, '1.0.0')).toThrow()
  expect(parseManifest(sample,'1.0.0').grants).toBeUndefined()
})

it('separates accounts, refuses stale writes and rekeys old decisions while disabled', () => {
  const db = openDb(':memory:')
  const source = '123:456:plugin'
  const ref = publicRef(source, 'run:1')
  const next = publicRef(source, 'codex:1')
  db.exec("INSERT INTO plugin_installations VALUES('123:456:plugin','{}')")
  const records = projectRecords(db, source, { workspaceId:'w',userId:'me' })
  const entry = { primary:null,directProjectId:null,related:[],source:'manual',order:10,revision:1 }
  const input = { revision:0,book:{entries:{[ref]:entry}},anchor:{ref} }
  const save = () => records.save(input, new Set([ref]), new Map())
  expect(save()).toBe(1)
  expect(save).toThrow('conflict')
  const other = projectRecords(db, source, {workspaceId:'w',userId:'different'})
  expect(other.current().book.entries).toEqual({})
  expect(() => other.save(input,new Set([ref]), new Map())).toThrow()
  rekeyRecords(db, 'run:1', 'codex:1')
  expect(records.current()).toMatchObject({revision:2,book:{entries:{[next]:entry}},anchor:{ref:next}})
  new PluginStore(db,'unused').remove(source)
  expect(records.current().revision).toBe(0)
  expect(db.prepare('SELECT source FROM plugin_erased').get()?.source).toBe(source)
  db.close()
})

it('restores retained records only for the approved source and rekeys while uninstalled', () => {
  const db = openDb(':memory:')
  const store = new PluginStore(db,'unused')
  const source = '123:456:plugin'
  const ref = publicRef(source,'run:1')
  const updated = publicRef(source,'codex:1')
  const install = (ownerId: string) => store.save({
    active: { source:{repositoryId:'123',ownerId,pluginId:'plugin'}, publisher:'demo', repository:'demo/plugin',
      tag:'v1.0.0', digest:'a'.repeat(64), url:'https://github.com/demo/plugin',
      manifest:parseManifest({...sample, id:'plugin',orbitApi:'^1.0.0',connector, grants: PROJECT_GRANTS},'1.0.0') },
    previous:null, enabled:true, working:true,
  })
  install('456')
  const records = projectRecords(db,source,{workspaceId:'w', userId:'u'})
  records.save({revision:0,book:{entries:{}},anchor:{ref}},new Set(),new Map())
  store.remove(source, true)
  expect(records.current().revision).toBe(0)
  rekeyRecords(db,'run:1','codex:1')
  install('789')
  expect(records.current().revision).toBe(0)
  store.remove('123:789:plugin')
  install('456')
  expect(records.current()).toMatchObject({revision:2,anchor:{ref:updated}})
  store.remove(source)
  install('456')
  expect(records.current().revision).toBe(0)
  db.close()
})

it('requires the saved launch to match the host receipt, including order and destination', () => {
  const db = openDb(':memory:')
  try {
    db.exec("INSERT INTO plugin_installations VALUES('123:456:plugin','{}')")
    const records = projectRecords(db,'123:456:plugin',{workspaceId:'w',userId:'me'})
    const origin = {primary:'00000111-1234-4000-8000-000000000001',directProjectId:null,order:12}
    const origins = new Map([['root', origin]])
    const entry = {...origin,source:'launch',revision:0,related:[]}
    const save = (root: unknown) => records.save({revision:0, book:{entries:{root}}},new Set(['root']),origins)
    expect(() => save({...entry,order:13})).toThrow('conflict')
    expect(() => save({...entry,primary:'00000111-1234-4000-8000-000000000002'})).toThrow('conflict')
    expect(() => save({...entry,related:[entry.primary]})).toThrow('conflict')
    expect(save(entry)).toBe(1)
  } finally { db.close() }
})
