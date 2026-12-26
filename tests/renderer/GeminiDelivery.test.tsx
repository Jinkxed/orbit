import { existsSync } from 'node:fs'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { acceptMessage, sendOrDiscard } from '../../src/main/attachments'
import { macOSBlocks } from '../../src/main/folderGrant'
import { FakeAdapter } from '../../src/main/providers/fake'
import { GeminiAdapter } from '../../src/main/providers/gemini/adapter'
import { MessageNotDispatchedError, StoppedBeforeSendError } from '../../src/main/providers/types'
import { RecordedReplyError, replyToSession, savedReply, sessionThread, type SessionsDeps } from '../../src/main/sessions'
import { openDb } from '../../src/main/store/db'
import { getRun, listEventsForRun, openDeliveryMessage } from '../../src/main/store/runs'
import { RunSupervisor } from '../../src/main/supervisor'
import { newDraft, updateDraft } from '../../src/renderer/composer/drafts'
import { ThreadView } from '../../src/renderer/thread/ThreadView'
import { geminiModelId } from '../../src/shared/models'
import { sessionKey } from '../../src/shared/thread'
import type { ChangeEvent, OrbitBridge } from '../../src/shared/types'
import { deferred } from '../deferred'
import { useTempOrbitHome } from '../processes'
import { FakeAcpAgent, HOLD } from '../main/providers/fakeAcpAgent'
import { memorySettings } from './helpers'

useTempOrbitHome()

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='
const message = (text: string) => ({ text, images: [] })

async function harness(sessionTools = false) {
  const folder = process.env['ORBIT_HOME']!
  const db = openDb(':memory:')
  const peer = new FakeAcpAgent([{ id: 99, result: { sessionId: 'synthetic-session' } }], { holdAfter: () => true })
  peer.handlers.set('initialize', () => ({ protocolVersion: 1, agentCapabilities: {} }))
  peer.handlers.set('session/new', () => ({ sessionId: 'synthetic-session' }))
  peer.handlers.set('session/resume', () => ({}))
  peer.handlers.set('session/prompt', () => HOLD)
  let pause: (() => Promise<void>) | undefined
  const adapter = new GeminiAdapter({
    binPath: '/fake/agy', env: {}, spawn: () => peer.spawn(), readHistory: async () => null,
    injectSkills: async () => {
      await pause?.()
      return { dir: folder, skills: [] }
    },
  })
  const listeners = new Set<(event: ChangeEvent) => void>()
  const supervisor = new RunSupervisor(db, {
    claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), dot: new FakeAdapter('dot'), gemini: adapter, copilot: new FakeAdapter('copilot'),
  }, (id) => listeners.forEach((listen) => listen({ kind: 'thread', key: sessionKey({ type: 'run', id }) })), {}, { sessionTools: () => sessionTools })
  onTestFinished(async () => {
    await adapter.dispose()
    db.close()
  })
  const run = await supervisor.startRun('gemini', message('First prompt'), {
    folder, model: geminiModelId('gemini-4-hydrogen'), permissionProfile: 'auto',
  })
  const ref = { type: 'run', id: run.id } as const
  const deps: SessionsDeps = { db, supervisor, folderChecks: macOSBlocks(), home: folder, sources: [] }
  return {
    adapter, db, folder, peer, ref, run, supervisor, deps, listeners,
    holdPreparation(fail = false) {
      const entered = deferred()
      const release = deferred()
      pause = async () => {
        entered.resolve()
        await release.promise
        if (fail) throw new Error('Skills unavailable')
      }
      return { entered: entered.promise, release: () => { pause = undefined; release.resolve() } }
    },
    rejectPrompt(index = 0) {
      peer.emitLine({ jsonrpc: '2.0', id: peer.sent('session/prompt')[index]!.id, error: { code: -32603, message: 'Synthetic prompt failure' } })
    },
  }
}

it('never consumes the draft on the strength of provider error text', () => {
  const err = new RecordedReplyError('Gemini saved this unsent reply for Send again.\nSynthetic refusal')
  expect(() => savedReply({ type: 'run', id: 'fixture' }, err)).toThrow(err)
})

it.each([false, true])('gives the stored reply one retry and preserves subsequent draft edits (%s)', async (edit) => {
  const h = await harness(edit)
  const gate = h.holdPreparation()
  const draft = newDraft()
  draft.files = [{ id: 1, mediaType: 'image/png', data: PNG }]
  const onReply = vi.fn(async (text: string, images: Parameters<typeof acceptMessage>[1]) => {
    const accepted = await acceptMessage(text, images)
    return sendOrDiscard(accepted, () => replyToSession(h.deps, h.ref, accepted), (err) => err instanceof RecordedReplyError)
      .catch(err => savedReply(h.ref, err))
  })
  const resend = vi.fn(h.supervisor.resolveDelivery.bind(h.supervisor))
  const bridge = {
    settings: memorySettings(),
    sessions: {
      thread: () => sessionThread(h.deps, h.ref, { probe: false }),
      watch: async () => {},
      unwatch: async () => {},
      reply: (_ref: unknown, text: string, images: Parameters<typeof acceptMessage>[1]) => onReply(text, images),
      previews: async () => [],
    },
    runs: { resolveDelivery: resend, proposals: async () => [], markSeen: async () => {} },
    attachments: { url: (path: string) => `orbit-attachment://${path}` },
    onChange: (listener: (event: ChangeEvent) => void) => {
      h.listeners.add(listener)
      return () => h.listeners.delete(listener)
    },
  } as unknown as OrbitBridge
  render(<ThreadView bridge={bridge} sessionRef={h.ref} onShow={() => {}} drafts={new Map([[sessionKey(h.ref), draft]])} />)
  const box = await screen.findByRole('combobox', { name: 'Message' })
  fireEvent.change(box, { target: { value: 'Second prompt' } })
  fireEvent.keyDown(box, { key: 'Enter' })
  await gate.entered
  const added = { id: 2, mediaType: 'image/png' as const, data: PNG }
  if (edit) {
    fireEvent.change(box, { target: { value: 'Edited while sending' } })
    act(() => updateDraft(draft, { files: [...draft.files, added] }))
  }
  h.rejectPrompt()
  await waitFor(() => expect(getRun(h.db, h.run.id)?.status).toBe('failed'))
  gate.release()
  await waitFor(() => expect(draft.sending).toBe(false))

  expect(draft.text).toBe(edit ? 'Edited while sending' : '')
  expect(draft.files).toEqual(edit ? [added] : [])
  expect(onReply).toHaveBeenCalledTimes(1)
  expect(h.peer.sent('session/prompt')).toHaveLength(1)
  const open = openDeliveryMessage(h.db, h.run.id)
  expect(open?.message).toMatchObject({ text: 'Second prompt', images: [expect.objectContaining({ mediaType: 'image/png' })] })
  expect(existsSync(open!.message!.images![0]!.path)).toBe(true)
  expect(listEventsForRun(h.db, h.run.id).filter((e) => e.type === 'delivery.uncertain')).toHaveLength(1)

  const card = await screen.findByRole('region', { name: 'Not sent' })
  expect(within(card).getByRole('img', { name: 'Attached image 1' })).toBeInTheDocument()
  const again = within(card).getByRole('button', { name: 'Send again' })
  fireEvent.click(again)
  fireEvent.click(again)
  await waitFor(() => expect(h.peer.sent('session/prompt')).toHaveLength(2))
  expect(resend).toHaveBeenCalledWith(h.run.id, 'resend', open!.seq)
  expect(h.peer.sent('session/prompt')[1]?.['params']).toMatchObject({
    prompt: expect.arrayContaining([{ type: 'image', mimeType: 'image/png', data: PNG }, expect.objectContaining({ type: 'text', text: expect.stringContaining('Second prompt') })]),
  })
  expect(draft.text).toBe(edit ? 'Edited while sending' : '')
  expect(draft.files).toEqual(edit ? [added] : [])
  if (!edit) fireEvent.keyDown(box, { key: 'Enter' })
  expect(onReply).toHaveBeenCalledTimes(1)
  // The retry reached the peer. Its RPC failure cannot reopen the original Send again.
  h.rejectPrompt(1)
  await waitFor(() => expect(getRun(h.db, h.run.id)?.status).toBe('failed'))
  expect(openDeliveryMessage(h.db, h.run.id)).toBeNull()
  expect(await h.supervisor.resolveDelivery(h.run.id, 'resend', open!.seq)).toEqual({ ok: false })
  expect(h.peer.sent('session/prompt')).toHaveLength(2)
  if (edit) {
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(h.peer.sent('session/prompt')).toHaveLength(3))
    expect(onReply).toHaveBeenLastCalledWith('Edited while sending', [{ mediaType: 'image/png', data: PNG }])
  }
})

it('saves the steer when both the preceding prompt and skill preparation fail', async () => {
  const h = await harness(true)
  const gate = h.holdPreparation(true)
  const refused = expect(h.supervisor.continueRun(h.run.id, message('Keep this steer'))).rejects.toThrow('Skills unavailable')
  await gate.entered
  h.rejectPrompt()
  await waitFor(() => expect(getRun(h.db, h.run.id)?.status).toBe('failed'))
  gate.release()
  await refused
  expect(h.peer.sent('session/prompt')).toHaveLength(1)
  const saved = openDeliveryMessage(h.db, h.run.id)!
  expect(saved.message?.text).toBe('Keep this steer')
  expect(saved.event.savedForRetry).toBe(true)
  expect(await h.supervisor.resolveDelivery(h.run.id, 'resend', saved.seq)).toEqual({ ok: true })
  expect(h.peer.sent('session/prompt')).toHaveLength(2)
  expect(openDeliveryMessage(h.db, h.run.id)).toBeNull()
})

it('keeps a held command recoverable in the run when the preceding RPC fails', async () => {
  const h = await harness()
  await h.supervisor.continueRun(h.run.id, { ...message('/compact'), command: { name: 'compact', args: '' } })
  expect(h.supervisor.heldFor(h.run.id)).toHaveLength(1)
  h.rejectPrompt()
  await waitFor(() => expect(h.supervisor.heldFor(h.run.id)).toEqual([]))
  expect(h.peer.sent('session/prompt')).toHaveLength(1)
  const open = openDeliveryMessage(h.db, h.run.id)
  expect(open?.message).toMatchObject({ text: '/compact', command: { name: 'compact' } })
  const results = await Promise.all([
    h.supervisor.resolveDelivery(h.run.id, 'resend', open!.seq),
    h.supervisor.resolveDelivery(h.run.id, 'resend', open!.seq),
  ])
  expect(results.filter((result) => result.ok)).toHaveLength(1)
  expect(h.peer.sent('session/prompt')).toHaveLength(2)
  expect(openDeliveryMessage(h.db, h.run.id)).toBeNull()
})

it('keeps a Gemini steer for deliberate retry when the first prompt fails before the steer is recorded', async () => {
  const h = await harness()
  const send = expect(h.supervisor.continueRun(h.run.id, message('Early steer'))).rejects.toBeInstanceOf(MessageNotDispatchedError)
  h.rejectPrompt()
  await send
  const events = listEventsForRun(h.db, h.run.id)
  const failure = events.findIndex(e => e.type === 'run.failed')
  expect(failure).toBeGreaterThan(-1)
  expect(events.findIndex(e => e.type === 'message' && e.text === 'Early steer')).toBeGreaterThan(failure)
  expect(getRun(h.db, h.run.id)?.status).toBe('failed')
  expect(h.peer.sent('session/prompt')).toHaveLength(1)
  const saved = openDeliveryMessage(h.db, h.run.id)!
  expect(saved.message?.text).toBe('Early steer')
  expect(await h.supervisor.resolveDelivery(h.run.id, 'resend', saved.seq)).toEqual({ ok: true })
  expect(h.peer.sent('session/prompt')).toHaveLength(2)
  expect(openDeliveryMessage(h.db, h.run.id)).toBeNull()
})

it('refuses an intended steer when the prior RPC fails while the supervisor resumes the session', async () => {
  const h = await harness()
  const resume = h.adapter.resume.bind(h.adapter)
  const entered = deferred()
  const release = deferred()
  vi.spyOn(h.adapter, 'resume').mockImplementationOnce(async (...args) => {
    entered.resolve()
    await release.promise
    return resume(...args)
  })
  const result = expect(h.supervisor.continueRun(h.run.id, message('Intended steer'))).rejects.toBeInstanceOf(MessageNotDispatchedError)
  await entered.promise
  h.rejectPrompt()
  await waitFor(() => expect(getRun(h.db, h.run.id)?.status).toBe('failed'))
  release.resolve()
  await result
  expect(h.peer.sent('session/prompt')).toHaveLength(1)
  expect(openDeliveryMessage(h.db, h.run.id)?.message?.text).toBe('Intended steer')
})

it.each(['stop', 'replace'] as const)('reports %s during preparation without a second native prompt', async (action) => {
  const h = await harness()
  const gate = h.holdPreparation()
  const refusal = expect(h.supervisor.continueRun(h.run.id, message('Prepared prompt')))
    .rejects.toBeInstanceOf(action === 'stop' ? StoppedBeforeSendError : MessageNotDispatchedError)
  await gate.entered
  if (action === 'stop') await h.supervisor.interrupt(h.run.id)
  else await h.adapter.stop(h.run.id)
  const first = h.peer.sent('session/prompt')[0]!
  h.peer.emitLine({ jsonrpc: '2.0', id: first.id, result: { stopReason: 'cancelled' } })
  gate.release()
  await refusal
  expect(h.peer.sent('session/prompt')).toHaveLength(1)
  expect(openDeliveryMessage(h.db, h.run.id)?.message?.text).toBe('Prepared prompt')
})
