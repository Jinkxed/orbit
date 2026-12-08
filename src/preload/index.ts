import { contextBridge, ipcRenderer } from 'electron'
import { attachmentUrl } from '../shared/attachments'
import { NAVIGATE_CHANNEL, NAVIGATE_PENDING_CHANNEL } from '../shared/navigate'
import { TERMINAL_DATA_CHANNEL } from '../shared/terminal'
import type { ChangeEvent, OrbitBridge } from '../shared/types'
import type { VoiceEvent } from '../shared/voice'

const orbit: OrbitBridge = {
  commands: {
    list: (target) => ipcRenderer.invoke('orbit:commands:list', target),
  },
  files: {
    list: (target) => ipcRenderer.invoke('orbit:files:list', target),
  },
  goals: {
    list: () => ipcRenderer.invoke('orbit:goals:list'),
    create: (input) => ipcRenderer.invoke('orbit:goals:create', input),
    update: (id, patch) => ipcRenderer.invoke('orbit:goals:update', id, patch),
    reorder: (ids) => ipcRenderer.invoke('orbit:goals:reorder', ids),
    setTabOpen: (id, open) => ipcRenderer.invoke('orbit:goals:setTabOpen', id, open),
    markDone: (id) => ipcRenderer.invoke('orbit:goals:markDone', id),
    reopen: (id) => ipcRenderer.invoke('orbit:goals:reopen', id),
  },
  pending: {
    list: (goalId) => ipcRenderer.invoke('orbit:pending:list', goalId),
    answer: (pendingId, answer) => ipcRenderer.invoke('orbit:pending:answer', pendingId, answer),
  },
  runs: {
    start: (goalId, provider, instruction, opts) => ipcRenderer.invoke('orbit:runs:start', goalId, provider, instruction, opts),
    continue: (runId, text, images, command) => ipcRenderer.invoke('orbit:runs:continue', runId, text, images, command),
    setFast: (runId, fast) => ipcRenderer.invoke('orbit:runs:setFast', runId, fast),
    setEffort: (runId, effort) => ipcRenderer.invoke('orbit:runs:setEffort', runId, effort),
    setModel: (runId, model) => ipcRenderer.invoke('orbit:runs:setModel', runId, model),
    interrupt: (runId) => ipcRenderer.invoke('orbit:runs:interrupt', runId),
    resolveDelivery: (runId, action, deliverySeq) => ipcRenderer.invoke('orbit:runs:resolveDelivery', runId, action, deliverySeq),
    listForGoal: (goalId) => ipcRenderer.invoke('orbit:runs:listForGoal', goalId),
    events: (goalId, afterCursor) => ipcRenderer.invoke('orbit:runs:events', goalId, afterCursor),
    markSeen: (runId) => ipcRenderer.invoke('orbit:runs:markSeen', runId),
    previewHandoff: (goalId, fromRunId) => ipcRenderer.invoke('orbit:runs:previewHandoff', goalId, fromRunId),
  },
  settings: {
    get: (key) => ipcRenderer.invoke('orbit:settings:get', key),
    set: (key, value) => ipcRenderer.invoke('orbit:settings:set', key, value),
  },
  agents: {
    detect: (fresh) => ipcRenderer.invoke('orbit:agents:detect', fresh === true),
  },
  themes: {
    list: () => ipcRenderer.invoke('orbit:themes:list'),
    setGround: (ground) => ipcRenderer.invoke('orbit:themes:setGround', ground),
  },
  remoteControl: {
    status: (provider) => ipcRenderer.invoke('orbit:remoteControl:status', provider),
    devices: () => ipcRenderer.invoke('orbit:remoteControl:devices'),
    pair: () => ipcRenderer.invoke('orbit:remoteControl:pair'),
  },
  approvalHook: {
    status: (provider) => ipcRenderer.invoke('orbit:approvalHook:status', provider),
    set: (provider, on) => ipcRenderer.invoke('orbit:approvalHook:set', provider, on),
  },
  chrome: {
    installed: () => ipcRenderer.invoke('orbit:chrome:installed'),
  },
  dot: {
    status: () => ipcRenderer.invoke('orbit:dot:status'),
    refresh: () => ipcRenderer.invoke('orbit:dot:refresh'),
  },
  storage: {
    locations: () => ipcRenderer.invoke('orbit:storage:locations'),
    reveal: (kind) => ipcRenderer.invoke('orbit:storage:reveal', kind),
  },
  approvals: {
    answer: (approvalId, answer, sawFull) => ipcRenderer.invoke('orbit:approvals:answer', approvalId, answer, sawFull === true),
    full: (approvalId) => ipcRenderer.invoke('orbit:approvals:full', approvalId),
  },
  decisions: {
    list: (goalId) => ipcRenderer.invoke('orbit:decisions:list', goalId),
    addOwn: (goalId, text) => ipcRenderer.invoke('orbit:decisions:addOwn', goalId, text),
    confirm: (id, text) => ipcRenderer.invoke('orbit:decisions:confirm', id, text),
    dismiss: (id) => ipcRenderer.invoke('orbit:decisions:dismiss', id),
  },
  comparisons: {
    previewOpinion: (goalId, runId) => ipcRenderer.invoke('orbit:comparisons:previewOpinion', goalId, runId),
    previewReview: (goalId, target) => ipcRenderer.invoke('orbit:comparisons:previewReview', goalId, target),
    start: (goalId, req) => ipcRenderer.invoke('orbit:comparisons:start', goalId, req),
    list: (goalId) => ipcRenderer.invoke('orbit:comparisons:list', goalId),
    adopt: (reviewRunId, findingIds, requestId) => ipcRenderer.invoke('orbit:comparisons:adopt', reviewRunId, findingIds, requestId),
    snapshotText: (comparisonId) => ipcRenderer.invoke('orbit:comparisons:snapshotText', comparisonId),
    revealSnapshot: (comparisonId) => ipcRenderer.invoke('orbit:comparisons:revealSnapshot', comparisonId),
  },
  artifacts: {
    current: (goalId) => ipcRenderer.invoke('orbit:artifacts:current', goalId),
  },
  outside: {
    list: () => ipcRenderer.invoke('orbit:outside:list'),
    file: (id, goalId) => ipcRenderer.invoke('orbit:outside:file', id, goalId),
    dismiss: (id) => ipcRenderer.invoke('orbit:outside:dismiss', id),
    setDone: (id, done) => ipcRenderer.invoke('orbit:outside:setDone', id, done),
    open: (id) => ipcRenderer.invoke('orbit:outside:open', id),
    scan: () => ipcRenderer.invoke('orbit:outside:scan'),
  },
  board: {
    layout: () => ipcRenderer.invoke('orbit:board:layout'),
    group: (cardKeys, label) => ipcRenderer.invoke('orbit:board:group', cardKeys, label),
    join: (cardKey, groupId) => ipcRenderer.invoke('orbit:board:join', cardKey, groupId),
    leave: (cardKey) => ipcRenderer.invoke('orbit:board:leave', cardKey),
    rename: (groupId, label) => ipcRenderer.invoke('orbit:board:rename', groupId, label),
    ungroup: (groupId) => ipcRenderer.invoke('orbit:board:ungroup', groupId),
    pin: (cardKey, pinned) => ipcRenderer.invoke('orbit:board:pin', cardKey, pinned),
    movePin: (cardKey, beforeKey) => ipcRenderer.invoke('orbit:board:movePin', cardKey, beforeKey),
    cleanUpWorktree: (row, force) => ipcRenderer.invoke('orbit:board:cleanUpWorktree', row.kind, row.id, force),
    worktreeOf: (row) => ipcRenderer.invoke('orbit:board:worktreeOf', row.kind, row.id),
  },
  attachments: {
    // No IPC: main serves the scheme, and only for a saved image's file name inside its attachments folder.
    url: attachmentUrl,
  },
  sessions: {
    list: () => ipcRenderer.invoke('orbit:sessions:list'),
    start: (input) => ipcRenderer.invoke('orbit:sessions:start', input),
    thread: (ref, opts) => ipcRenderer.invoke('orbit:sessions:thread', ref, opts),
    childDefaults: (ref) => ipcRenderer.invoke('orbit:sessions:childDefaults', ref),
    watch: (ref) => ipcRenderer.invoke('orbit:sessions:watch', ref),
    unwatch: (ref) => ipcRenderer.invoke('orbit:sessions:unwatch', ref),
    reply: (ref, text, images, command) => ipcRenderer.invoke('orbit:sessions:reply', ref, text, images, command),
    shell: (ref, command) => ipcRenderer.invoke('orbit:sessions:shell', ref, command),
    stopShell: (ref, runId) => ipcRenderer.invoke('orbit:sessions:stopShell', ref, runId),
    warmShell: () => ipcRenderer.invoke('orbit:sessions:warmShell'),
    retryHeld: (ref) => ipcRenderer.invoke('orbit:sessions:retryHeld', ref),
    rename: (ref, title) => ipcRenderer.invoke('orbit:sessions:rename', ref, title),
    setDone: (runId, done) => ipcRenderer.invoke('orbit:sessions:setDone', runId, done),
    file: (runId, goalId) => ipcRenderer.invoke('orbit:sessions:file', runId, goalId),
    folders: () => ipcRenderer.invoke('orbit:sessions:folders'),
    checkFolder: (folder: string, text: string) => ipcRenderer.invoke('orbit:sessions:checkFolder', folder, text),
    chooseFolder: () => ipcRenderer.invoke('orbit:sessions:chooseFolder'),
  },
  todos: {
    list: () => ipcRenderer.invoke('orbit:todos:list'),
    create: (input) => ipcRenderer.invoke('orbit:todos:create', input),
    update: (id, patch) => ipcRenderer.invoke('orbit:todos:update', id, patch),
    close: (id, kind) => ipcRenderer.invoke('orbit:todos:close', id, kind),
    reopen: (id) => ipcRenderer.invoke('orbit:todos:reopen', id),
    undo: (eventId) => ipcRenderer.invoke('orbit:todos:undo', eventId),
    remove: (id) => ipcRenderer.invoke('orbit:todos:remove', id),
    openSource: (id) => ipcRenderer.invoke('orbit:todos:openSource', id),
    acceptSuggestion: (id) => ipcRenderer.invoke('orbit:todos:suggestions:accept', id),
    dismissSuggestion: (id) => ipcRenderer.invoke('orbit:todos:suggestions:dismiss', id),
  },
  tasks: {
    groups: () => ipcRenderer.invoke('orbit:tasks:groups'),
    createGroup: (name, todoIds) => ipcRenderer.invoke('orbit:tasks:createGroup', name, todoIds),
    renameGroup: (id, name) => ipcRenderer.invoke('orbit:tasks:renameGroup', id, name),
    setGroupFolder: (id, folder) => ipcRenderer.invoke('orbit:tasks:setGroupFolder', id, folder),
    dissolveGroup: (id) => ipcRenderer.invoke('orbit:tasks:dissolveGroup', id),
    move: (todoId, groupId) => ipcRenderer.invoke('orbit:tasks:move', todoId, groupId),
    groupSimilar: () => ipcRenderer.invoke('orbit:tasks:groupSimilar'),
    undoBatch: (batchId) => ipcRenderer.invoke('orbit:tasks:undoBatch', batchId),
    screen: (groupId) => ipcRenderer.invoke('orbit:tasks:screen', groupId),
    sendPreview: (groupId) => ipcRenderer.invoke('orbit:tasks:sendPreview', groupId),
    send: (req) => ipcRenderer.invoke('orbit:tasks:send', req),
  },
  standing: {
    list: () => ipcRenderer.invoke('orbit:standing:list'),
    refresh: (force) => ipcRenderer.invoke('orbit:standing:refresh', force),
    open: (key, runId) => ipcRenderer.invoke('orbit:standing:open', key, runId),
    goalJobs: () => ipcRenderer.invoke('orbit:standing:goalJobs'),
  },
  sites: {
    list: () => ipcRenderer.invoke('orbit:sites:list'),
    refresh: (force) => ipcRenderer.invoke('orbit:sites:refresh', force),
    open: (key) => ipcRenderer.invoke('orbit:sites:open', key),
    changeTitle: (collectionKey, id, title) => ipcRenderer.invoke('orbit:sites:changeTitle', collectionKey, id, title),
    changeAddress: (collectionKey, id, name, confirmed) => ipcRenderer.invoke('orbit:sites:changeAddress', collectionKey, id, name, confirmed),
  },
  foryou: {
    tell: (text) => ipcRenderer.invoke('orbit:foryou:tell', text),
    status: () => ipcRenderer.invoke('orbit:foryou:status'),
    resume: () => ipcRenderer.invoke('orbit:foryou:resume'),
  },
  voice: {
    availability: (ref) => ipcRenderer.invoke('orbit:voice:availability', ref),
    liveVoices: () => ipcRenderer.invoke('orbit:voice:liveVoices'),
    startLive: (ref, sdpOffer) => ipcRenderer.invoke('orbit:voice:startLive', ref, sdpOffer),
    stopLive: (ref) => ipcRenderer.invoke('orbit:voice:stopLive', ref),
    sttStart: () => ipcRenderer.invoke('orbit:voice:sttStart'),
    sttAudio: (id, pcm) => ipcRenderer.send('orbit:voice:sttAudio', id, new Uint8Array(pcm)),
    sttFinish: (id) => ipcRenderer.invoke('orbit:voice:sttFinish', id),
    sttCancel: (id) => ipcRenderer.send('orbit:voice:sttCancel', id),
    onEvent(cb) {
      const listener = (_e: unknown, event: VoiceEvent): void => cb(event)
      ipcRenderer.on('orbit:voice', listener)
      return () => {
        ipcRenderer.removeListener('orbit:voice', listener)
      }
    },
  },
  search: (query) => ipcRenderer.invoke('orbit:search', query),
  openExternal: (url) => ipcRenderer.invoke('orbit:openExternal', url),
  openLink: (href, folder) => ipcRenderer.invoke('orbit:openLink', href, folder),
  revealLink: (href, folder) => ipcRenderer.invoke('orbit:revealLink', href, folder),
  openPrivacySettings: () => ipcRenderer.invoke('orbit:openPrivacySettings'),
  updates: {
    version: () => ipcRenderer.invoke('orbit:update:version'),
    state: () => ipcRenderer.invoke('orbit:update:state'),
    check: () => ipcRenderer.invoke('orbit:update:check'),
    install: () => ipcRenderer.invoke('orbit:update:install'),
  },
  claudeVersion: () => ipcRenderer.invoke('orbit:claude:version'),
  launched: () => ipcRenderer.invoke('orbit:launched'),
  usage: {
    get: () => ipcRenderer.invoke('orbit:usage:get'),
  },
  models: {
    get: () => ipcRenderer.invoke('orbit:models:get'),
  },
  hours: {
    get: () => ipcRenderer.invoke('orbit:hours:get'),
  },
  terminals: {
    list: (ref) => ipcRenderer.invoke('orbit:terminals:list', ref),
    open: (ref, kind, cols, rows) => ipcRenderer.invoke('orbit:terminals:open', ref, kind, cols, rows),
    replay: (id) => ipcRenderer.invoke('orbit:terminals:replay', id),
    close: (id) => ipcRenderer.invoke('orbit:terminals:close', id),
    input: (id, data) => ipcRenderer.send('orbit:terminals:input', id, data),
    resize: (id, cols, rows) => ipcRenderer.send('orbit:terminals:resize', id, cols, rows),
    flow: (id, paused) => ipcRenderer.send('orbit:terminals:flow', id, paused),
    onData(cb) {
      const listener = (_e: unknown, id: string, data: string): void => cb(id, data)
      ipcRenderer.on(TERMINAL_DATA_CHANNEL, listener)
      return () => {
        ipcRenderer.removeListener(TERMINAL_DATA_CHANNEL, listener)
      }
    },
  },
  onChange(cb) {
    const listener = (_e: unknown, event: ChangeEvent): void => cb(event)
    ipcRenderer.on('orbit:change', listener)
    return () => {
      ipcRenderer.removeListener('orbit:change', listener)
    }
  },
  pendingNavigate: () => ipcRenderer.invoke(NAVIGATE_PENDING_CHANNEL),
  onNavigate(cb) {
    const listener = (): void => cb()
    ipcRenderer.on(NAVIGATE_CHANNEL, listener)
    return () => {
      ipcRenderer.removeListener(NAVIGATE_CHANNEL, listener)
    }
  },
}

contextBridge.exposeInMainWorld('orbit', orbit)

declare global {
  interface Window {
    orbit: OrbitBridge
  }
}
