import type { Attachment } from '../../shared/attachments'
import type { ChildDefaults, NewSession, SessionRef } from '../../shared/thread'
import type { OrbitBridge, Provider } from '../../shared/types'
import type { CostChipProps } from '../usage/CostChip'
import type { VoiceStart } from '../views'
import type { VoiceAnswer } from '../voice/useTurnVoice'
import type { Draft } from './drafts'
import { ReplyComposer } from './ReplyComposer'
import type { RunAgent } from './RunSettings'
import { StartComposer } from './StartComposer'
import { TellComposer } from './TellComposer'

export { readHomeFolder, readPermission } from './StartComposer'

/**
 * Add to a shift in a prompt box (Home's, Tasks', a thread's, Tell Tasks'): the box's words go to Night shift through
 * `shifts`, and "Added to Night shift" with Open Shifts shows under the box.
 */
export interface ShiftTarget {
  shifts: Pick<OrbitBridge['shifts'], 'add'>
  onOpenShifts(): void
  /** The run Orbit drives whose thread the box is in (a new child session's), which the work links back to. */
  sourceRunId?: string
}

/** Tell Tasks' Add to a shift: its folder is the one `folder` resolves to when pressed, its box having none of its own. */
export type TellShift = ShiftTarget & { folder(): Promise<string | null> }

/**
 * Starting a session (the board): model, folder and permission pickers. Replying (a thread view): the session's model
 * and folder are fixed, so they show as words. Telling (Tasks): talks to the Tasks session, with no pickers or menus.
 */
export type ComposerMode =
  | {
      kind: 'start'
      pluginDraft?: boolean
      /**
       * Resolves once started; a rejection keeps the text and shows the error. `voice` when it was started by voice: its
       * thread opens whatever Settings say, and its voice carries on there.
       */
      onStart(input: NewSession, voice?: VoiceStart): Promise<unknown>
      /** A local draft interview starts in Scratch and keeps folder choices separate from Home. */
      interview?: boolean
      /** Recent working folders, newest first. */
      folders(): Promise<string[]>
      /** The native folder dialog; null when cancelled. */
      chooseFolder(): Promise<string | null>
      /**
       * The recent folder a first message confidently belongs in when it is not the one picked, else null: such a
       * start is held until Chad switches or keeps. No check without it.
       */
      checkFolder?(folder: string, text: string): Promise<string | null>
      /** Where the last folder and permission picked are remembered. */
      settings: OrbitBridge['settings']
      /**
       * A new session under a board card (from its thread view): starts on the card's top session's model and folder,
       * offers Fresh or Fork, sends with the parent, and Cancel goes back to replying. The folder picked here is not
       * remembered as the board's.
       */
      child?: { defaults: ChildDefaults; originalParent?: string | null; onCancel(): void }
      /**
       * Add to a shift beside Send: the box's words, in its folder, on the model picked in it (none picked: the shift
       * model). Not offered without it, nor on a provider that runs nowhere on this Mac (the dot).
       */
      shift?: ShiftTarget
    }
  | {
      kind: 'reply'
      /** The session's model; null when unknown (an outside session), and then its provider shows instead. */
      model: string | null
      provider: Provider
      /** Home-relative or absolute; null when unknown. */
      folder: string | null
      /** Sends the reply with any attached files (empty when none), naming the `/` menu command it completed, if any. */
      onReply(text: string, images: Attachment[], command?: string): Promise<unknown>
      /**
       * Runs a `!` message's command in the session's folder, starting no turn; the next reply carries it and its
       * output. Without it, a `!` message is sent as typed.
       */
      onShell?(command: string, watched?: boolean): Promise<unknown>
      /** A `!` was typed: gets the shell ready, so the command does not wait when sent. */
      warmShell?(): void
      /** The session the mic talks to; without it the mic dictates into the box. */
      session?: SessionRef
      /** The session's latest final answer (null while it works): turn-by-turn voice speaks the next new one. */
      answer?: VoiceAnswer | null
      /** A draft from housekeeping for this completed turn. */
      contextualReply?: { id: string; text: string } | null
      /**
       * The run's effort and speed, which can change mid-session (a run Orbit drives on a catalog model, controllable):
       * its effort menu and, on a model that offers fast mode, a Fast toggle then show beside the model's words
       * (RunSettings). Absent: the model's words alone.
       */
      agent?: RunAgent
      /** A card or shift lead whose delegation strategy can change here. */
      delegationRunId?: string
      /** The session's earlier prompts, oldest first, read when Up is pressed: what Up and Down step through. */
      prompts?(): readonly string[]
      /** What the session's work cost, its own and its side sessions', shown with the send controls; none without it. */
      cost?: Pick<CostChipProps, 'own' | 'sides'>
      /** The session's extra folders, absolute, as saved; none when absent. They show as chips. */
      extraFolders?: string[]
      /**
       * Where the session's extra folders can change (a session Orbit runs; never the dot). Absent: the chips cannot
       * be removed and the `+` menu has no Add folder.
       */
      editFolders?: {
        /** The run's main folder, absolute as main holds it (`folder` is written from ~): Add folder never offers it. */
        runFolder: string
        /** Saves a new list, resolving to the list saved (main's cleaned paths); a rejection is the refusal, shown under the box. */
        save(folders: string[]): Promise<string[]>
        /** Recent working folders, newest first, offered by Add folder. */
        recent(): Promise<string[]>
        /** The native folder dialog behind Add folder's Choose folder…; null when cancelled. */
        choose(): Promise<string | null>
      }
      /** `/clear` is offered, and runs this (a fresh session in the same card). Not offered without it. */
      onClear?(): void
      /** Offer a managed-agent draft prompt from the Add menu in a started local Orbit session. */
      canDraftSchedule?: boolean
      /**
       * Add to a shift beside Send (and Stop): the box's words (or, empty, "Continue the work in this session") on the
       * shift model, in the run's folder (absolute), linked to its run. Not offered without it, nor on the dot.
       */
      shift?: ShiftTarget & { folder: string; sourceRunId: string }
    }
  | {
      kind: 'tell'
      /** Sends a message, with any attached files (empty when none), to the Tasks session; resolves to its one-line reply. */
      onTell(text: string, images: Attachment[]): Promise<{ reply: string | null }>
      /**
       * The Tasks default extra folders (`tasks.extraFolders`), absolute, as saved. They show as chips. Null while they
       * are being read: no folder can be added or removed then, so a save never drops the saved ones. After a failed
       * read (the saved value is unreadable, so there is nothing to keep) it is empty and editable: the first save
       * writes exactly what Chad picked in its place.
       */
      extraFolders: string[] | null
      /** Saves a new list of them; a rejection is the refusal, shown under the box. */
      onSetExtraFolders(folders: string[]): Promise<unknown>
      /** Recent working folders, newest first, offered by Add folder. */
      folders(): Promise<string[]>
      /** The native folder dialog behind Add folder's Choose folder…; null when cancelled. */
      chooseFolder(): Promise<string | null>
      /**
       * Add to a shift beside Send: the box's words, on the shift model, in the folder `folder` resolves to when it is
       * pressed (the Shifts page's own default; this box has no folder of its own). Not offered without it.
       */
      shift?: TellShift
    }

export interface SessionComposerProps {
  mode: ComposerMode
  placeholder?: string
  /** The session works right now: an empty box offers Stop instead of Send. */
  working?: boolean
  onStop?(): void
  /** Chad's Stop is under way: an empty box shows it, disabled, until it is done. */
  stopping?: boolean
  /** Why it may not send now; shown under the box, and Send stays off. */
  blocked?: string | null
  /** A quiet line under the box, such as how a reply will be sent. */
  note?: string | null
  /** Voice through the mic button beside Send; no button without it. */
  voice?: Pick<OrbitBridge, 'voice' | 'settings'>
  /**
   * Keeps unsent text, attached files and a new session's extra folders when the box unmounts (Home's, while a card or
   * another page is open).
   */
  draft?: Draft
}

/** Picks the mode's composer (StartComposer, ReplyComposer, TellComposer); the shared box is ComposerShell. */
export function SessionComposer({ mode, ...shell }: SessionComposerProps) {
  if (mode.kind === 'start') return <StartComposer mode={mode} {...shell} />
  if (mode.kind === 'tell') return <TellComposer mode={mode} {...shell} />
  return <ReplyComposer mode={mode} {...shell} />
}
