import { contextBridge, ipcRenderer } from 'electron'
import { attachmentUrl } from '../shared/attachments'
import { NAVIGATE_CHANNEL, NAVIGATE_PENDING_CHANNEL } from '../shared/navigate'
import { TERMINAL_ACTION_CHANNEL, TERMINAL_DATA_CHANNEL, type TerminalMenuAction } from '../shared/terminal'
import type { ChangeEvent, OrbitBridge } from '../shared/types'
import type { VoiceEvent } from '../shared/voice'

const orbit: OrbitBridge = {
  links: {
    address: (kind, key) => ipcRenderer.invoke('orbit:links:address', kind, key),
    key: url => ipcRenderer.invoke('orbit:links:key', url),
    task: id => ipcRenderer.invoke('orbit:links:task', id),
    site: key => ipcRenderer.invoke('orbit:links:site', key),
    list: url => ipcRenderer.invoke('orbit:links:list', url),
    change: (from, to, action) => ipcRenderer.invoke('orbit:links:change', from, to, action),
    reminders: ids => ipcRenderer.invoke('orbit:links:reminders', ids),
  },
  pluginSurface: {
    onProjects(cb) {
      const listener = (_e: unknown, notice: import('../shared/plugins/projects').ProjectNotice) => cb(notice)
      ipcRenderer.on('orbit:projects', listener)
      return () => { ipcRenderer.removeListener('orbit:projects', listener) }
    },
    open: (id, plugin, theme, session) => ipcRenderer.invoke('orbit:pluginSurface:open', id, plugin, theme, session),
    openReference: (reference) => ipcRenderer.invoke('orbit:pluginSurface:openReference', reference),
    layout: (id, bounds) => ipcRenderer.invoke('orbit:pluginSurface:layout', id, bounds),
    close: (id) => ipcRenderer.invoke('orbit:pluginSurface:close', id),
    returnToConversation: (id) => ipcRenderer.invoke('orbit:pluginSurface:return', id),
  },
  plugins: {
    catalog: (check, privateKey) => ipcRenderer.invoke('orbit:plugins:catalog', check, privateKey),
    preview: (key, version) => ipcRenderer.invoke('orbit:plugins:preview', key, version),
    list: () => ipcRenderer.invoke('orbit:plugins:list'),
    inspectRelease: (url, id, useCli) => ipcRenderer.invoke('orbit:plugins:inspect', url, id, useCli),
    cancel: () => ipcRenderer.invoke('orbit:plugins:cancel'),
    reviewInstalled: (id) => ipcRenderer.invoke('orbit:plugins:reviewInstalled', id),
    confirm: (token, mode) => ipcRenderer.invoke('orbit:plugins:confirm', token, mode),
    revokeTrust: (id) => ipcRenderer.invoke('orbit:plugins:revokeTrust', id),
    retryTrust: (id) => ipcRenderer.invoke('orbit:plugins:retryTrust', id),
    setEnabled: (id, enabled) => ipcRenderer.invoke('orbit:plugins:enabled', id, enabled),
    rollback: (id) => ipcRenderer.invoke('orbit:plugins:rollback', id),
    remove: (id, retain) => ipcRenderer.invoke('orbit:plugins:remove', id, retain),
  },
  inApplications: process.argv.includes('--orbit-in-applications'),
  screenshots: {
    hasClipboardImage: () => ipcRenderer.invoke('orbit:screenshots:hasClipboardImage'),
    read: () => ipcRenderer.invoke('orbit:screenshots:read'),
    last: () => ipcRenderer.invoke('orbit:screenshots:last'),
  },
  commands: {
    list: (target, refreshPlugins) => ipcRenderer.invoke('orbit:commands:list', target, refreshPlugins),
  },
  files: {
    list: (target, extraFolders) => ipcRenderer.invoke('orbit:files:list', target, extraFolders),
  },
  pending: {
    answer: (pendingId, answer) => ipcRenderer.invoke('orbit:pending:answer', pendingId, answer),
  },
  runs: {
    continue: (runId, text, images, command) => ipcRenderer.invoke('orbit:runs:continue', runId, text, images, command),
    proposals: (runId) => ipcRenderer.invoke('orbit:runs:proposals', runId),
    answerProposal: (runId, id, accept) => ipcRenderer.invoke('orbit:runs:answerProposal', runId, id, accept),
    setFast: (runId, fast) => ipcRenderer.invoke('orbit:runs:setFast', runId, fast),
    setEffort: (runId, effort) => ipcRenderer.invoke('orbit:runs:setEffort', runId, effort),
    setModel: (runId, model) => ipcRenderer.invoke('orbit:runs:setModel', runId, model),
    interrupt: (runId) => ipcRenderer.invoke('orbit:runs:interrupt', runId),
    resolveDelivery: (runId, action, deliverySeq) => ipcRenderer.invoke('orbit:runs:resolveDelivery', runId, action, deliverySeq),
    markSeen: (runId) => ipcRenderer.invoke('orbit:runs:markSeen', runId),
  },
  tracker: {
    policy: (scope) => ipcRenderer.invoke('orbit:tracker:policy', scope),
    savePolicy: (scope, policy, original) => ipcRenderer.invoke('orbit:tracker:savePolicy', scope, policy, original),
  },
  settings: {
    get: (key) => ipcRenderer.invoke('orbit:settings:get', key),
    set: (...args) => ipcRenderer.invoke('orbit:settings:set', ...args),
  },
  agents: {
    detect: (fresh) => ipcRenderer.invoke('orbit:agents:detect', fresh === true),
    install: (provider) => ipcRenderer.invoke('orbit:agents:install', provider),
    update: (provider) => ipcRenderer.invoke('orbit:agents:update', provider),
    claudeAuth: () => ipcRenderer.invoke('orbit:agents:claudeAuth'),
    claudeSignIn: () => ipcRenderer.invoke('orbit:agents:claudeSignIn'),
    stop: (provider) => ipcRenderer.invoke('orbit:agents:stop', provider),
  },
  themes: {
    list: () => ipcRenderer.invoke('orbit:themes:list'),
    setGround: (ground) => ipcRenderer.invoke('orbit:themes:setGround', ground),
  },
  mobile: {
    status: () => ipcRenderer.invoke('orbit:mobile:status'),
    act: (action, revision) => ipcRenderer.invoke('orbit:mobile:act', action, revision),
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
    briefing: {
      choices: () => ipcRenderer.invoke('orbit:dot:briefChoices'),
      preview: (keys, roomId) => ipcRenderer.invoke('orbit:dot:briefPreview', keys, roomId),
      send: token => ipcRenderer.invoke('orbit:dot:briefSend', token),
    },
    status: () => ipcRenderer.invoke('orbit:dot:status'),
    refresh: () => ipcRenderer.invoke('orbit:dot:refresh'),
  },
  openrouter: {
    status: () => ipcRenderer.invoke('orbit:openrouter:status'),
    refresh: () => ipcRenderer.invoke('orbit:openrouter:refresh'),
    saveKey: (key) => ipcRenderer.invoke('orbit:openrouter:saveKey', key),
    removeKey: () => ipcRenderer.invoke('orbit:openrouter:removeKey'),
  },
  shifts: {
    saveSchedule: (schedule, shifts) => ipcRenderer.invoke('orbit:shifts:saveSchedule', schedule, shifts),
    state: () => ipcRenderer.invoke('orbit:shifts:state'),
    run: (shiftRunId) => ipcRenderer.invoke('orbit:shifts:run', shiftRunId),
    add: (item) => ipcRenderer.invoke('orbit:shifts:add', item),
    update: (itemId, patch) => ipcRenderer.invoke('orbit:shifts:update', itemId, patch),
    remove: (itemId) => ipcRenderer.invoke('orbit:shifts:remove', itemId),
    move: (itemId, groupId) => ipcRenderer.invoke('orbit:shifts:move', itemId, groupId),
    group: (name, itemIds) => ipcRenderer.invoke('orbit:shifts:group', name, itemIds),
    rename: (groupId, name) => ipcRenderer.invoke('orbit:shifts:rename', groupId, name),
    start: (groupId) => ipcRenderer.invoke('orbit:shifts:start', groupId),
    stop: (shiftRunId) => ipcRenderer.invoke('orbit:shifts:stop', shiftRunId),
  },
  storage: {
    locations: () => ipcRenderer.invoke('orbit:storage:locations'),
    reveal: (kind) => ipcRenderer.invoke('orbit:storage:reveal', kind),
  },
  approvals: {
    answer: (approvalId, answer, sawFull) => ipcRenderer.invoke('orbit:approvals:answer', approvalId, answer, sawFull === true),
    full: (approvalId) => ipcRenderer.invoke('orbit:approvals:full', approvalId),
  },
  outside: {
    list: (ids) => ipcRenderer.invoke('orbit:outside:list', ids),
    markSeen: (id, at, turnId) => ipcRenderer.invoke('orbit:outside:markSeen', id, at, turnId),
    dismiss: (id) => ipcRenderer.invoke('orbit:outside:dismiss', id),
    setDone: (id, done) => ipcRenderer.invoke('orbit:outside:setDone', id, done),
    open: (id) => ipcRenderer.invoke('orbit:outside:open', id),
    scan: () => ipcRenderer.invoke('orbit:outside:scan'),
  },
  board: {
    markDone: (refs) => ipcRenderer.invoke('orbit:board:markDone', refs),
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
    list: (runIds) => ipcRenderer.invoke('orbit:sessions:list', runIds),
    start: (input) => ipcRenderer.invoke('orbit:sessions:start', input),
    clearNotices: (ref) => ipcRenderer.invoke('orbit:sessions:clearNotices', ref),
    thread: (ref, opts) => ipcRenderer.invoke('orbit:sessions:thread', ref, opts),
    subagents: (ref) => ipcRenderer.invoke('orbit:sessions:subagents', ref),
    subagentPage: (ref, id, cursor) => ipcRenderer.invoke('orbit:sessions:subagentPage', ref, id, cursor),
    threadUpdate: (ref, base, opts) => ipcRenderer.invoke('orbit:sessions:thread', ref, opts, base),
    childDefaults: (ref) => ipcRenderer.invoke('orbit:sessions:childDefaults', ref),
    setExtraFolders: (ref, folders) => ipcRenderer.invoke('orbit:sessions:setExtraFolders', ref, folders),
    watch: (ref) => ipcRenderer.invoke('orbit:sessions:watch', ref),
    unwatch: (ref) => ipcRenderer.invoke('orbit:sessions:unwatch', ref),
    reply: (ref, text, images, command, liveCodex) => ipcRenderer.invoke('orbit:sessions:reply', ref, text, images, command, liveCodex),
    shell: (ref, command, watched) => ipcRenderer.invoke('orbit:sessions:shell', ref, command, watched),
    dismissCheck: (ref, id) => ipcRenderer.invoke('orbit:sessions:dismissCheck', ref, id),
    activity: () => ipcRenderer.invoke('orbit:sessions:activity'),
    mcpProgress: (runId) => ipcRenderer.invoke('orbit:sessions:mcpProgress', runId),
    previews: (ref) => ipcRenderer.invoke('orbit:sessions:previews', ref),
    openPreview: (ref, preview, https) => ipcRenderer.invoke('orbit:sessions:openPreview', ref, preview, https),
    stopShell: (ref, runId) => ipcRenderer.invoke('orbit:sessions:stopShell', ref, runId),
    warmShell: () => ipcRenderer.invoke('orbit:sessions:warmShell'),
    dismissHeld: (ref, row) => ipcRenderer.invoke('orbit:sessions:dismissHeld', ref, row),
    retryHeld: (ref) => ipcRenderer.invoke('orbit:sessions:retryHeld', ref),
    rename: (ref, title) => ipcRenderer.invoke('orbit:sessions:rename', ref, title),
    setDone: (runId, done) => ipcRenderer.invoke('orbit:sessions:setDone', runId, done),
    folders: () => ipcRenderer.invoke('orbit:sessions:folders'),
    checkFolder: (folder: string, text: string) => ipcRenderer.invoke('orbit:sessions:checkFolder', folder, text),
    chooseFolder: () => ipcRenderer.invoke('orbit:sessions:chooseFolder'),
    goneFolders: (folders) => ipcRenderer.invoke('orbit:sessions:goneFolders', folders),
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
    setGroupExtraFolders: (id, folders) => ipcRenderer.invoke('orbit:tasks:setGroupExtraFolders', id, folders),
    dissolveGroup: (id) => ipcRenderer.invoke('orbit:tasks:dissolveGroup', id),
    move: (todoId, groupId) => ipcRenderer.invoke('orbit:tasks:move', todoId, groupId),
    groupSimilar: (kind) => ipcRenderer.invoke('orbit:tasks:groupSimilar', kind),
    undoBatch: (batchId) => ipcRenderer.invoke('orbit:tasks:undoBatch', batchId),
    screen: (groupId) => ipcRenderer.invoke('orbit:tasks:screen', groupId),
    sendPreview: (groupId) => ipcRenderer.invoke('orbit:tasks:sendPreview', groupId),
    send: (req) => ipcRenderer.invoke('orbit:tasks:send', req),
  },
  calendarAgent: {
    status: () => ipcRenderer.invoke('orbit:calendar:status'),
    enable: key => ipcRenderer.invoke('orbit:calendar:enable', key),
    pause: id => ipcRenderer.invoke('orbit:calendar:pause', id),
  },
  portable: {
    list: (ids, mode) => ipcRenderer.invoke('orbit:portable:list', ids, mode),
    save: (d, previous, imported) => ipcRenderer.invoke('orbit:portable:save', d, previous, imported),
    managed: {
      conversation: (id, requestOnly) => ipcRenderer.invoke('orbit:managed:conversation', id, requestOnly),
      answer: (id, request, accept) => ipcRenderer.invoke('orbit:managed:answer', id, request, accept),
      state: (ref, runId, watch) => ipcRenderer.invoke('orbit:managed:state', ref, runId, watch),
      stopState: watch => ipcRenderer.invoke('orbit:managed:stopState', watch),
      chooseFolder: () => ipcRenderer.invoke('orbit:managed:folder'),
      reviewFolder: (folder) => ipcRenderer.invoke('orbit:managed:reviewFolder', folder),
      configure: (ref, token, config, expectedProject, schedule) => ipcRenderer.invoke('orbit:managed:configure', ref, token, config, expectedProject, schedule),
      setAutoDone: (ref, token, enabled) => ipcRenderer.invoke('orbit:managed:autoDone', ref, token, enabled),
      schedule: (ref, token, enabled) => ipcRenderer.invoke('orbit:managed:schedule', ref, token, enabled),
      investigate: (ref, attemptId, choice) => ipcRenderer.invoke('orbit:managed:investigate', ref, attemptId, choice),
      runNow: (ref, token) => ipcRenderer.invoke('orbit:managed:run', ref, token),
      resetSession: (ref, token) => ipcRenderer.invoke('orbit:managed:reset', ref, token),
    },
    history: (id) => ipcRenderer.invoke('orbit:portable:history', id),
    archive: (previous) => ipcRenderer.invoke('orbit:portable:archive', previous),
    generate: (request, model) => ipcRenderer.invoke('orbit:portable:generate', request, model),
    preview: (d, model) => ipcRenderer.invoke('orbit:portable:preview', d, model),
    exportFile: (d) => ipcRenderer.invoke('orbit:portable:export', d),
    importFile: () => ipcRenderer.invoke('orbit:portable:import'),
    openHost: (host) => ipcRenderer.invoke('orbit:portable:open', host),
  },
  standing: {
    list: () => ipcRenderer.invoke('orbit:standing:list'),
    held: () => ipcRenderer.invoke('orbit:standing:held'),
    refresh: (force) => ipcRenderer.invoke('orbit:standing:refresh', force),
    open: (key, runId) => ipcRenderer.invoke('orbit:standing:open', key, runId),
  },
  sites: {
    list: () => ipcRenderer.invoke('orbit:sites:list'),
    refresh: (force) => ipcRenderer.invoke('orbit:sites:refresh', force),
    open: (key) => ipcRenderer.invoke('orbit:sites:open', key),
    changeTitle: (collectionKey, id, title, expectedServer) => ipcRenderer.invoke('orbit:sites:changeTitle', collectionKey, id, title, expectedServer),
    changeAddress: (collectionKey, id, name, confirmed, expectedServer) => ipcRenderer.invoke('orbit:sites:changeAddress', collectionKey, id, name, confirmed, expectedServer),
    layout: () => ipcRenderer.invoke('orbit:sites:layout'),
    pin: (key, pinned) => ipcRenderer.invoke('orbit:sites:pin', key, pinned),
    pins: () => ipcRenderer.invoke('orbit:sites:pins'),
    group: (siteKeys, label) => ipcRenderer.invoke('orbit:sites:group', siteKeys, label),
    join: (siteKey, groupId) => ipcRenderer.invoke('orbit:sites:join', siteKey, groupId),
    leave: (siteKey) => ipcRenderer.invoke('orbit:sites:leave', siteKey),
    renameGroup: (groupId, label) => ipcRenderer.invoke('orbit:sites:renameGroup', groupId, label),
    ungroup: (groupId) => ipcRenderer.invoke('orbit:sites:ungroup', groupId),
  },
  foryou: {
    tell: (text, images) => ipcRenderer.invoke('orbit:foryou:tell', text, images),
    extraFolders: () => ipcRenderer.invoke('orbit:foryou:extraFolders'),
    setExtraFolders: (folders) => ipcRenderer.invoke('orbit:foryou:setExtraFolders', folders),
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
  cancelSearch: () => ipcRenderer.invoke('orbit:search:cancel'),
  search: (query, folder) => ipcRenderer.invoke('orbit:search', query, folder),
  openExternal: (url) => ipcRenderer.invoke('orbit:openExternal', url),
  isDismissedSessionLink: (href) => ipcRenderer.invoke('orbit:isDismissedSessionLink', href),
  openLink: (href, folder) => ipcRenderer.invoke('orbit:openLink', href, folder),
  revealLink: (href, folder) => ipcRenderer.invoke('orbit:revealLink', href, folder),
  openPrivacySettings: () => ipcRenderer.invoke('orbit:openPrivacySettings'),
  updates: {
    version: () => ipcRenderer.invoke('orbit:update:version'),
    state: () => ipcRenderer.invoke('orbit:update:state'),
    check: () => ipcRenderer.invoke('orbit:update:check'),
    install: () => ipcRenderer.invoke('orbit:update:install'),
  },
  notifications: {
    list: () => ipcRenderer.invoke('orbit:notifications:list'),
    markAllRead: (shown) => ipcRenderer.invoke('orbit:notifications:markAllRead', shown),
  },
  releaseNotes: {
    list: () => ipcRenderer.invoke('orbit:releaseNotes:list'),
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
    cancel: (ref) => ipcRenderer.invoke('orbit:terminals:cancel', ref),
    replay: (id) => ipcRenderer.invoke('orbit:terminals:replay', id),
    close: (id) => ipcRenderer.invoke('orbit:terminals:close', id),
    input: (id, data) => ipcRenderer.send('orbit:terminals:input', id, data),
    resize: (id, cols, rows) => ipcRenderer.send('orbit:terminals:resize', id, cols, rows),
    visible: (id, visible) => ipcRenderer.send('orbit:terminals:visible', id, visible),
    flow: (id, paused) => ipcRenderer.send('orbit:terminals:flow', id, paused),
    menu: (id, hasSelection, anchor) => ipcRenderer.send('orbit:terminals:menu', id, hasSelection, anchor),
    copyText: (token, text) => ipcRenderer.send('orbit:terminals:copyText', token, text),
    onData(cb) {
      const listener = (_e: unknown, id: string, data: string): void => cb(id, data)
      ipcRenderer.on(TERMINAL_DATA_CHANNEL, listener)
      return () => {
        ipcRenderer.removeListener(TERMINAL_DATA_CHANNEL, listener)
      }
    },
    onAction(cb) {
      const listener = (_e: unknown, id: string, action: TerminalMenuAction): void => cb(id, action)
      ipcRenderer.on(TERMINAL_ACTION_CHANNEL, listener)
      return () => {
        ipcRenderer.removeListener(TERMINAL_ACTION_CHANNEL, listener)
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
