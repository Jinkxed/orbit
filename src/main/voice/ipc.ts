import { BrowserWindow, ipcMain } from 'electron'
import type { VoiceEvent } from '../../shared/voice'
import { parseSessionRef } from '../sessions'
import type { CodexLiveVoice } from './live'
import type { DeviceSpeech } from './speech'

const VOICE_CHANNEL = 'orbit:voice'

/** Sends a voice event to every window. */
export function sendVoice(event: VoiceEvent): void {
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send(VOICE_CHANNEL, event)
}

/** Registers the orbit:voice:* handlers; every invoke waits for `ready` like the rest of IPC. */
export function registerVoiceIpc(
  live: Pick<CodexLiveVoice, 'availability' | 'voices' | 'start' | 'stop'>,
  speech: Pick<DeviceSpeech, 'start' | 'audio' | 'finish' | 'cancel'>,
  ready: Promise<unknown>,
): void {
  const handle = (channel: string, fn: (...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, async (_e, ...args) => {
      await ready
      return fn(...args)
    })
  handle('orbit:voice:availability', (ref) => live.availability(parseSessionRef(ref)))
  handle('orbit:voice:liveVoices', () => live.voices())
  handle('orbit:voice:startLive', (ref, sdp) => {
    if (typeof sdp !== 'string' || !sdp) throw new Error('Invalid offer')
    return live.start(parseSessionRef(ref), sdp)
  })
  handle('orbit:voice:stopLive', (ref) => live.stop(parseSessionRef(ref)))
  handle('orbit:voice:sttStart', () => speech.start())
  handle('orbit:voice:sttFinish', (id) => speech.finish(utteranceId(id)))
  ipcMain.on('orbit:voice:sttAudio', (_e, id: unknown, pcm: unknown) => {
    if (typeof id !== 'string' || !(pcm instanceof Uint8Array)) return
    speech.audio(id, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength))
  })
  ipcMain.on('orbit:voice:sttCancel', (_e, id: unknown) => {
    if (typeof id === 'string') speech.cancel(id)
  })
}

function utteranceId(v: unknown): string {
  if (typeof v !== 'string' || !v) throw new Error('Invalid utterance')
  return v
}
