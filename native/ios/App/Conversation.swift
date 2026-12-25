import SwiftUI
#if os(iOS)
import UIKit
import UniformTypeIdentifiers
#endif

struct WriteTarget: Equatable {
    let session: String?
    let title: String?
    let folder: String?
    let command: String?
    let generation: String?
    let turnGeneration: String?
    let promptGeneration: String?
    let answers: [MobileChoice]?
    enum Setting { case model(String), effort(String) }
    let setting: Setting?
    let settingsGeneration: String?

    init(_ page: ResultPage) { self.init(page, answers: nil) }

    init(_ page: ResultPage, answers: [MobileChoice]? = nil, setting: Setting? = nil) {
        session = page.session
        title = page.title
        folder = page.folder
        command = page.command
        generation = page.generation
        turnGeneration = page.controls?.generation
        promptGeneration = page.prompt?.generation
        self.answers = answers
        self.setting = setting
        settingsGeneration = page.settings?.generation
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        // Swift String equality can equate different Unicode spellings of a command or path.
        let fields = [(lhs.session, rhs.session), (lhs.title, rhs.title), (lhs.folder, rhs.folder),
                      (lhs.command, rhs.command), (lhs.generation, rhs.generation),
                      (lhs.turnGeneration, rhs.turnGeneration), (lhs.promptGeneration, rhs.promptGeneration)]
        return fields.allSatisfy { left, right in
            guard let left, let right else { return left == nil && right == nil }
            return left.utf8.elementsEqual(right.utf8)
        }
    }
}

struct PendingWrite {
    let request: Request
    let target: WriteTarget
    var draftVersion: MobileDraft.Version? = nil

    var isDecision: Bool { ["allow", "deny", "allowOnce", "denyRequest", "answer"].contains(request.action) }

    var retryLabel: String {
        switch request.action {
        case "allow": "Retry Allow once"
        case "deny": "Retry Deny"
        default: "Retry same message"
        }
    }

    func matches(_ page: ResultPage, mode: SessionMode) -> Bool {
        guard pins(page) else { return false }
        if request.isControl {
            guard mode == .home else { return false }
            if request.action == "sessionSetting" {
                return request.generation != nil && request.generation == page.settings?.generation
            }
            guard target == WriteTarget(page) else { return false }
            switch request.action {
            case "queue":
                return page.command == nil && page.prompt == nil && page.controls?.queue == true &&
                    page.controls?.generation.isEmpty == false && (request.images == nil || page.queueAttachments == true)
            case "steer": return page.controls?.steer == true && request.images == nil
            case "stop": return page.controls?.stop == true
            case "allowOnce": return page.prompt?.allow == true
            case "denyRequest": return page.prompt?.deny == true
            case "answer": return page.prompt?.kind == "question"
            default: return false
            }
        }
        if isDecision { return page.command != nil && (mode == .pilot || page.generation != nil) }
        return page.command == nil && page.prompt == nil && page.controls == nil && (mode == .pilot || page.blocked == nil) &&
            (request.images == nil || page.attachments == true)
    }

    func pins(_ page: ResultPage) -> Bool {
        if isDecision && !request.isControl { return target == WriteTarget(page) }
        guard let session = target.session, let current = page.session else { return false }
        return session.utf8.elementsEqual(current.utf8)
    }
}

final class TranscriptRow: Identifiable, Equatable {
    enum ID: Hashable { case key(Data), position(Int) }
    let id: ID
    let message: String
    let detail: MessageDetail?
    let isUser: Bool
    @MainActor private(set) lazy var speech = isUser ? nil : PlaybackText.reply(message, markdown: detail?.markdown)

    init(id: ID, message: String, detail: MessageDetail?, isUser: Bool) {
        self.id = id
        self.message = message
        self.detail = detail
        self.isUser = isUser
    }

    static func == (lhs: TranscriptRow, rhs: TranscriptRow) -> Bool { lhs === rhs }

    func matches(message: String, detail: MessageDetail?, isUser: Bool) -> Bool {
        self.isUser == isUser && self.message.utf8.elementsEqual(message.utf8) && self.detail == detail
    }
}

@MainActor @Observable final class Session {
    @MainActor struct ThreadState {
        var composer = MobileDraft()
        var notice = ""
        var pending: PendingWrite?
        var queued: PendingWrite?
        var updating: String?
        var replySending = false
        var replyOutcomeUnknown = false
        var decided: WriteTarget?
        var refreshNeeded = false

        var needsParking: Bool {
            !composer.text.isEmpty || !composer.items.isEmpty || composer.loading || composer.isDictating ||
                composer.problem != nil || !notice.isEmpty || pending != nil || queued != nil || updating != nil ||
                replyOutcomeUnknown || decided != nil || refreshNeeded
        }

        static func waitingForDelivery(_ status: String) -> Bool {
            status == "queued" || status == "sending"
        }

        mutating func applyQueueReceipt(_ status: String) {
            guard let queued, !Self.waitingForDelivery(status) else { return }
            switch status {
            case "accepted":
                notice = "Follow-up delivered."
            case "dropped":
                composer.restoreIfEmpty(queued.request)
                notice = "The queued follow-up was dropped."
            default:
                if pending == nil {
                    pending = queued
                    replyOutcomeUnknown = true
                }
                notice = "Check the queued follow-up on your Mac before sending again."
            }
            self.queued = nil
        }
    }

    var macTheme: MobileTheme?
    var page: ResultPage?
    private(set) var transcriptRows: [TranscriptRow] = []
    private var transcriptDigest: String?
    private(set) var transcriptRevision: Data?

    func resetTranscript(clearRows: Bool = false) {
        transcriptDigest = nil
        if clearRows {
            transcriptRows = []
            transcriptRevision = nil
        }
    }

    func readRequest(mode: SessionMode, session: String? = nil, includeDone: Bool? = nil) -> Request {
        let tracks = mode.isLive
        return Request(action: "read", session: session, trackTranscript: tracks ? true : nil,
                       transcriptDigest: tracks ? transcriptDigest : nil, includeDone: includeDone)
    }
    var thread = ThreadState()
    var draft: String {
        get { composer.text }
        set { composer.text = newValue }
    }
    var composer: MobileDraft { thread.composer }
    func clearDraft() { thread.composer = MobileDraft() }

    func clearSubmittedDraft(_ write: PendingWrite) {
        if let version = write.draftVersion {
            if version.matches(composer) { clearDraft() }
        } else if write.request.action == "queue" || write.request.action == "reply" ||
                    write.request.text?.utf8.elementsEqual(draft.utf8) == true {
            clearDraft()
        }
    }

    var notice: String {
        get { thread.notice }
        set { thread.notice = newValue }
    }
    var pending: PendingWrite? {
        get { thread.pending }
        set { thread.pending = newValue }
    }
    var decided: WriteTarget? {
        get { thread.decided }
        set { thread.decided = newValue }
    }
    var refreshNeeded: Bool {
        get { thread.refreshNeeded }
        set { thread.refreshNeeded = newValue }
    }
    var busy = false
    var route = ""
    var phone: (any MobileConnection)?

    func applyReceipt(_ status: String, mode: SessionMode) {
        guard let pending else { return }
        if pending.request.isControl {
            applyControlReceipt(status, write: pending)
            return
        }
        switch status {
        case "sending" where pending.request.action == "reply":
            thread.replySending = true
            thread.replyOutcomeUnknown = false
            notice = "Sending message…"
        case "invalid" where !pending.isDecision, "failed" where !pending.isDecision, "stale" where !pending.isDecision:
            self.pending = nil
            thread.replySending = false
            thread.replyOutcomeUnknown = false
            notice = "The Mac couldn’t accept this message. Your draft is ready to edit."
        case "missing" where !pending.isDecision && !thread.replyOutcomeUnknown && !thread.replySending:
            self.pending = nil
            notice = "The Mac has no receipt for this message. Your draft is ready to edit."
        case "unknown" where !pending.isDecision, "conflict" where !pending.isDecision, "missing" where !pending.isDecision:
            thread.replySending = false
            thread.replyOutcomeUnknown = true
            notice = "Check the previous request on the Mac before trying again."
        case "accepted", "answered", "stale", "unknown":
            self.pending = nil
            thread.replySending = false
            thread.replyOutcomeUnknown = false
            let confirmed = status == "accepted" || status == "answered"
            if !pending.isDecision && status == "accepted" { clearSubmittedDraft(pending) }
            if mode == .home && pending.isDecision && confirmed { decided = pending.target }
            notice = confirmed ? "" : "Check the previous request on the Mac before trying again."
        default:
            break
        }
    }

    func applyControlReceipt(_ status: String, write: PendingWrite) {
        switch status {
        case "missing", "unknown", "conflict", "denied":
            thread.replyOutcomeUnknown = true
            notice = "Check the previous request on your Mac before trying again."
            return
        case "accepted":
            clearSubmittedDraft(write)
            notice = "Message delivered."
        case "updating":
            thread.updating = write.request.id
            notice = ""
        case "updated":
            notice = ""
        case "refused":
            notice = "The Mac couldn’t change this setting."
        case "answered":
            decided = write.target
            notice = ""
        case "stopRequested":
            notice = "Stop requested."
        case "queued" where write.request.action == "queue", "sending" where write.request.action == "queue":
            clearSubmittedDraft(write)
            thread.queued = write
            notice = "Follow-up queued."
        case "dropped":
            notice = "The queued follow-up was dropped. Your draft is ready to edit."
        case "invalid":
            notice = "The Mac rejected this request."
        case "stale", "unavailable":
            notice = "The session changed. Review the current request."
        case "busy":
            notice = "The Mac is busy. Check the session before trying again."
        default:
            thread.replyOutcomeUnknown = true
            notice = "No confirmation. The request’s outcome is unknown."
            return
        }
        pending = nil
        thread.replyOutcomeUnknown = false
    }

    func apply(_ incoming: ResultPage, mode: SessionMode, requestedSession: String? = nil,
               sentDigest: String? = nil, preserveDraft: Bool = false) throws {
        var result = incoming
        guard result.status == "ok" else { throw PilotError.missingResponse }
        let sameThread = if let previous = page?.session, let current = result.session {
            previous.utf8.elementsEqual(current.utf8)
        } else {
            page?.session == nil && result.session == nil
        }
        if mode.isLive {
            guard let id = result.session, !id.isEmpty, result.title != nil, result.folder != nil,
                  result.command == nil || result.generation?.isEmpty == false else {
                throw PilotError.missingResponse
            }
            if let requestedSession, !id.utf8.elementsEqual(requestedSession.utf8) { throw PilotError.missingResponse }
        }
        if result.transcriptUnchanged == true {
            guard mode.isLive, sameThread, let previous = page, let sentDigest, let transcriptDigest,
                  let returnedDigest = result.transcriptDigest,
                  sentDigest.utf8.elementsEqual(transcriptDigest.utf8),
                  sentDigest.utf8.elementsEqual(returnedDigest.utf8),
                  result.messages == nil, result.roles == nil, result.details == nil, result.messageKeys == nil else {
                throw PilotError.missingResponse
            }
            result.messages = previous.messages
            result.roles = previous.roles
            result.details = previous.details
            result.messageKeys = previous.messageKeys
        } else {
            if mode.isLive {
                guard let messages = result.messages, let roles = result.roles, messages.count == roles.count,
                      roles.allSatisfy({ $0 == "user" || $0 == "assistant" }) else { throw PilotError.missingResponse }
            }
            let messages = result.messages ?? []
            var keys: [Data]?
            if let provided = result.messageKeys {
                let encoded = provided.map { Data($0.utf8) }
                guard encoded.count == messages.count, Set(encoded).count == encoded.count,
                      encoded.allSatisfy({ !$0.isEmpty }) else { throw PilotError.missingResponse }
                keys = encoded
            }
            updateTranscript(result, messages: messages, keys: keys, mode: mode, sameThread: sameThread)
            transcriptDigest = mode.isLive ? result.transcriptDigest : nil
        }
        if mode.isLive, requestedSession == nil, page != nil, !sameThread, !preserveDraft { clearDraft() }
        if let pending, !pending.pins(result) {
            self.pending = nil
            thread.replySending = false
            thread.replyOutcomeUnknown = false
            notice = "The session changed. The previous request’s outcome is unknown."
        }
        if decided != WriteTarget(result) { decided = nil }
        refreshNeeded = false
        macTheme = result.theme
        page = result
    }

    private func updateTranscript(_ result: ResultPage, messages: [String], keys: [Data]?,
                                  mode: SessionMode, sameThread: Bool) {
        let previous = sameThread ? Dictionary(uniqueKeysWithValues: transcriptRows.map { ($0.id, $0) }) : [:]
        let rows = messages.enumerated().map { index, message in
            let id = keys.map { TranscriptRow.ID.key($0[index]) } ?? .position(index)
            let detail = result.detail(at: index)
            let isUser = mode.isLive ? result.roles?[index] == "user" : index.isMultiple(of: 2)
            if let row = previous[id], row.matches(message: message, detail: detail, isUser: isUser) { return row }
            return TranscriptRow(id: id, message: message, detail: detail, isUser: isUser)
        }
        if transcriptRows != rows { transcriptRows = rows }
        let revision = (result.transcriptDigest ?? result.lastMessage ?? messages.last).map { Data($0.utf8) }
        if transcriptRevision != revision { transcriptRevision = revision }
    }
}

struct Conversation: View {
    @Environment(\.orbitTheme) private var theme
    @Bindable var session: Session
    let mode: SessionMode
    let checking: Bool
    let submit: @MainActor (String, WriteTarget?) -> Void
    @State private var confirmStop = false
    @State private var stopTarget: WriteTarget?

    #if os(iOS)
    @FocusState private var composing: Bool
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @State private var playback = MobilePlayback(source: OnDevicePlayback())

    private var playbackAllowed: Bool {
        // The focused composer also exposes Apple's keyboard dictation.
        session.page != nil && scenePhase == .active && isEnabled && !confirmStop &&
            !voiceOver && !composing && !session.composer.isDictating
    }

    var body: some View {
        VStack(spacing: 0) {
            if let page = session.page {
                let target = WriteTarget(page)
                HStack(spacing: 0) {
                    header(page)
                    PlaybackControls(playback: playback, allowed: playbackAllowed)
                }
                Divider()
                transcript(page, target: target)
                    .id(page.session.map { Data($0.utf8) })
                dock(page, target: target)
                    .reservesHorizontalDrag()
                    .disabled(confirmStop)
                    .layoutPriority(1)
            } else {
                ProgressView("Opening session…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .foregroundStyle(theme.primary)
        .background { theme.canvas.ignoresSafeArea(.container, edges: .bottom) }
        .environment(\.mobilePlayback, playback)
        .onDisappear { playback.stop() }
        .onChange(of: session.page?.session.map { Data($0.utf8) }) { _, _ in playback.stop() }
        .onChange(of: playbackAllowed) { _, allowed in if !allowed { playback.stop() } }
        .alert("Stop this turn?", isPresented: $confirmStop, presenting: stopTarget) { target in
            Button("Stop turn", role: .destructive) { submit("stop", target) }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("Orbit will ask the Mac to stop this session’s current work. Waiting follow-ups may be dropped.")
        }
    }

    private func header(_ page: ResultPage) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: page.title ?? "Session")
                .font(.headline)
                .lineLimit(composing && dynamicTypeSize.isAccessibilitySize ? 1 : 2)
                .accessibilityAddTraits(.isHeader)
            if mode == .pilot {
                Text("Pilot · Simulated agent · No commands run")
                    .font(.footnote)
                    .foregroundStyle(theme.secondary)
            }
            HStack(spacing: 8) {
                if let tickets = page.tickets {
                    TicketBadge(tickets: tickets, theme: theme)
                }
                if let folder = page.folder, !folder.isEmpty {
                    Text(verbatim: folder)
                        .font(.footnote)
                        .foregroundStyle(theme.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .textSelection(.enabled)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 20)
        .padding(.vertical, 10)
    }

    private func transcript(_ page: ResultPage, target: WriteTarget) -> some View {
        let thread = page.session.map { Data($0.utf8) }
        return PhoneTranscript(incoming: TranscriptHistory(rows: session.transcriptRows, revision: session.transcriptRevision),
                               approval: page.command == nil && page.prompt == nil ? nil : target) { emptyHeight, visibleRows in
            if page.command != nil || page.prompt != nil {
                currentRequest(page, target: target)
                    .padding(16)
                    .background(theme.surface, in: RoundedRectangle(cornerRadius: 16))
                    .padding(.bottom, 20)
                if !visibleRows.isEmpty {
                    Text("Conversation history")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(theme.secondary)
                        .accessibilityAddTraits(.isHeader)
                        .padding(.bottom, 16)
                }
            } else if visibleRows.isEmpty {
                emptyTranscript(page).frame(minHeight: emptyHeight)
            }
            // A mobile page is bounded. Measure every row so the bottom target is
            // placed after even a very tall first message or Markdown block.
            VStack(alignment: .leading, spacing: 22) {
                ForEach(Array(visibleRows.enumerated()), id: \.element.id) { index, row in
                    messageRow(row, index: index, thread: thread)
                }
            }
        }
    }

    private func emptyTranscript(_ page: ResultPage) -> some View {
        let waitingForMac = mode.isLive && page.blocked == "Waiting for the Mac to finish."
        return VStack(spacing: 6) {
            Text(waitingForMac ? "Waiting for messages from the Mac…" : "No messages yet")
                .font(.headline)
            if !session.busy, !session.refreshNeeded, session.pending == nil, page.controls == nil,
               !(mode.isLive && page.blocked != nil) {
                Text("Send a message to start the conversation.")
                    .font(.subheadline)
                    .foregroundStyle(theme.secondary)
            }
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
    }

    @ViewBuilder private func messageRow(_ row: TranscriptRow, index: Int, thread: Data?) -> some View {
        let message = row.message
        let detail = row.detail
        if row.isUser {
            HStack(alignment: .top, spacing: 0) {
                Spacer(minLength: 36)
                TranscriptContent(message: message, detail: detail)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(theme.tinted(theme.accent), in: RoundedRectangle(cornerRadius: 17))
                    .accessibilityElement(children: .contain)
                    .accessibilityLabel("You")
            }
        } else {
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text("Assistant")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(theme.secondary)
                        .accessibilityAddTraits(.isHeader)
                    Spacer()
                    if let text = row.speech {
                        PlaybackButton(label: "Play assistant reply", icon: "play.fill", id: "transcript.voice.play.\(index)") {
                            guard thread == session.page?.session.map({ Data($0.utf8) }) else { return }
                            playback.play(text, allowed: playbackAllowed && !UIAccessibility.isVoiceOverRunning)
                        }
                        .disabled(!playbackAllowed)
                        .accessibilityHint(voiceOver ? Text("VoiceOver can read the reply.") : Text(""))
                    }
                    CopyMessageButton(message: message)
                        .id(Data(message.utf8))
                }
                TranscriptContent(message: message, detail: detail)
                    .id(Data(message.utf8))
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private struct CopyMessageButton: View {
        @Environment(\.orbitTheme) private var theme
        let message: String
        @State private var copyEvent: UUID?

        var body: some View {
            Button {
                UIPasteboard.general.setItems([[UTType.utf8PlainText.identifier: message]], options: [.localOnly: true])
                copyEvent = UUID()
                AccessibilityNotification.Announcement("Message copied").post()
            } label: {
                Image(systemName: copyEvent == nil ? "doc.on.doc" : "checkmark")
                    .font(.subheadline.weight(copyEvent == nil ? .regular : .semibold))
                    .foregroundStyle(copyEvent == nil ? theme.secondary : theme.accent)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copyEvent == nil ? "Copy assistant message" : "Assistant message copied")
            .task(id: copyEvent) {
                guard copyEvent != nil else { return }
                do { try await Task.sleep(for: .seconds(2)) }
                catch { return }
                copyEvent = nil
            }
        }
    }

    private func dock(_ page: ResultPage, target: WriteTarget) -> some View {
        let showsComposer = page.command == nil && page.prompt == nil && !session.refreshNeeded && session.pending == nil

        return VStack(alignment: .leading, spacing: 8) {
            if session.busy {
                ProgressView("Working…")
                    .font(.footnote)
            }
            if !session.notice.isEmpty {
                Text(verbatim: session.notice)
                    .font(.footnote)
                    .foregroundStyle(theme.warning)
                    .textSelection(.enabled)
            }
            if let blocked = page.blocked, mode.isLive, page.prompt == nil,
               page.controls == nil || blocked != "Waiting for the Mac to finish." {
                Text(verbatim: blocked.isEmpty ? "The Mac is blocking new messages." : blocked)
                    .font(.footnote)
                    .foregroundStyle(theme.warning)
                    .textSelection(.enabled)
            }
            if let controls = page.controls {
                let canSteer = showsComposer && controls.steer && session.composer.hasContent && session.composer.items.isEmpty
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 16) {
                        workingActions(page, controls, canSteer: canSteer, target: target)
                    }
                    VStack(alignment: .leading, spacing: 0) {
                        workingActions(page, controls, canSteer: canSteer, target: target)
                    }
                }
            }
            if session.refreshNeeded {
                if session.notice.isEmpty && !session.busy {
                    Text("Could not refresh the session.")
                        .font(.footnote)
                        .foregroundStyle(theme.warning)
                }
                dockAction("Refresh session") { submit("refresh", nil) }
            } else if let pending = session.pending, !pending.isDecision || pending.request.isControl {
                if session.notice.isEmpty && !session.busy {
                    Text("Waiting for confirmation from the Mac.")
                        .font(.footnote)
                        .foregroundStyle(theme.secondary)
                }
                if mode.isLive {
                    dockAction("Check delivery") { submit("check", nil) }
                }
                if session.thread.replyOutcomeUnknown {
                    dockAction(pending.request.isControl ? "I checked the Mac" : "I checked the Mac. Edit draft") {
                        submit("edit", pending.target)
                    }
                } else if !session.thread.replySending && !pending.request.isControl && pending.matches(page, mode: mode) {
                    dockAction(pending.retryLabel) { submit("retry", pending.target) }
                } else if !session.thread.replySending && pending.request.images != nil && page.attachments != true {
                    dockAction("Edit draft") { submit("edit", pending.target) }
                }
            } else if showsComposer {
                composer(page, target: target)
                    .layoutPriority(1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, PromptLayout.margin)
        .padding(.top, 8)
        .padding(.bottom, showsComposer ? 0 : 8)
        .background(alignment: .top) { if !showsComposer { Divider() } }
        .onChange(of: showsComposer) { _, visible in
            if !visible { composing = false }
        }
    }

    @ViewBuilder private func workingActions(_ page: ResultPage, _ controls: TurnControls, canSteer: Bool, target: WriteTarget) -> some View {
        if let settings = page.settings, session.pending == nil, page.prompt == nil, page.command == nil {
            settingsMenu(settings, page: page)
        } else {
            Label(controls.queued ? "Follow-up queued" : "Working",
                  systemImage: controls.queued ? "clock" : "waveform")
                .font(.footnote.weight(.medium))
                .foregroundStyle(theme.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        if canSteer {
            dockAction("Send now") { submit("steer", target) }
                .disabled(!session.composer.canSend)
                .accessibilityHint("Sends your message into the current turn instead of queuing it.")
        }
        if controls.stop {
            Button {
                stopTarget = target
                confirmStop = true
            } label: {
                Label("Stop", systemImage: "stop.circle")
                    .font(.subheadline.weight(.medium))
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(minHeight: 44)
            }
            .accessibilityLabel("Stop turn")
            .tint(.red)
            .disabled(controlsDisabled || session.pending != nil || session.refreshNeeded)
        }
    }

    private func dockAction(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title).font(.subheadline.weight(.semibold))
                .fixedSize(horizontal: false, vertical: true)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(controlsDisabled ? theme.secondary : theme.accent)
        .disabled(controlsDisabled)
    }

    private func settingsMenu(_ settings: SessionSettings, page: ResultPage) -> some View {
        let queued = page.controls?.queued == true
        let working = page.controls != nil
        return Menu {
            Section("Model") {
                ForEach(settings.models, id: \.id) { model in
                    Button {
                        submit("sessionSetting", WriteTarget(page, setting: .model(model.id)))
                    } label: {
                        if model.id == settings.model { Label(model.label, systemImage: "checkmark") }
                        else { Text(verbatim: model.label) }
                    }.disabled(model.id == settings.model)
                }
            }
            if !settings.efforts.isEmpty {
                Section("Effort") {
                    ForEach(settings.efforts, id: \.self) { effort in
                        Button {
                            submit("sessionSetting", WriteTarget(page, setting: .effort(effort)))
                        } label: {
                            if effort == settings.effort { Label(effort.capitalized, systemImage: "checkmark") }
                            else { Text(verbatim: effort.capitalized) }
                        }.disabled(effort == settings.effort)
                    }
                }
            }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: queued ? "clock" : working ? "waveform" : "cpu")
                Text(verbatim: queued ? "Queued · " + settings.label : settings.label).lineLimit(1).truncationMode(.middle)
                if session.thread.updating != nil { ProgressView().controlSize(.small) }
                else { Image(systemName: "chevron.down").font(.caption2) }
            }
            .font(.footnote.weight(.medium))
            .foregroundStyle(theme.secondary)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .accessibilityLabel(queued ? "Follow-up queued. Model and effort" : working ? "Working. Model and effort" : "Model and effort")
        .accessibilityValue(settings.label)
        .accessibilityHint("Changes the session’s next message.")
        .disabled(controlsDisabled || session.refreshNeeded || session.thread.updating != nil)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func composer(_ page: ResultPage, target: WriteTarget) -> some View {
        let controls = page.controls
        let blocked = mode.isLive && page.blocked != nil && controls == nil
        return VStack(alignment: .leading, spacing: 4) {
            if controls == nil, let settings = page.settings {
                settingsMenu(settings, page: page)
            }
            if controls != nil && page.queueAttachments != true && !session.composer.items.isEmpty {
                Text("Remove attachments to send while the session is working.")
                    .font(.footnote).foregroundStyle(theme.secondary)
            }
            MessageComposer(draft: session.composer,
                            prompt: controls == nil ? (mode.isLive ? "Message the session" : "Message the test agent") : (controls?.queued == true ? "Draft a message" : "Queue a follow-up"),
                            sendLabel: controls == nil ? "Send message" : "Queue follow-up",
                            editing: $composing, locked: session.busy,
                            supportsAttachments: page.attachments == true && (controls == nil || page.queueAttachments == true),
                            macTakesAttachments: page.attachments == true,
                            sendAllowed: !session.busy && !blocked && session.thread.updating == nil &&
                                (controls == nil || (controls?.queue == true && session.thread.queued == nil))) {
                submit(controls == nil ? "reply" : "queue", target)
            }.id(ObjectIdentifier(session.composer))
        }
    }

    private func approvalActions(_ target: WriteTarget) -> some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(spacing: 10))
            : AnyLayout(HStackLayout(spacing: 10))

        return layout {
            approvalAction("Deny", emphasized: false) { submit("deny", target) }
            approvalAction("Allow once", emphasized: true) { submit("allow", target) }
        }
        .disabled(controlsDisabled)
    }

    private func approvalAction(_ title: String, emphasized: Bool, action: @escaping () -> Void) -> some View {
        let highlighted = emphasized && !controlsDisabled
        return Button(action: action) {
            Text(title)
                .font(.body.weight(.semibold))
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, minHeight: 44)
                .foregroundStyle(highlighted ? theme.canvas : (controlsDisabled ? theme.secondary : theme.primary))
                .background(highlighted ? theme.accent : theme.surface, in: RoundedRectangle(cornerRadius: 12))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    #else
    private enum ScrollPoint: Hashable {
        case approval
        case latest
    }

    private enum ScrollFocus: Equatable {
        case approval(WriteTarget)
        case latest(session: String?, messageCount: Int, last: String?)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Label("Orbit", systemImage: "laptopcomputer")
                Spacer()
                Text(session.route).foregroundStyle(.mint)
            }.font(.callout)
            if let page = session.page {
                let target = WriteTarget(page)
                let focus: ScrollFocus = page.command == nil && page.prompt == nil
                    ? .latest(session: page.session, messageCount: page.messages?.count ?? 0, last: page.lastMessage ?? page.messages?.last)
                    : .approval(target)
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: page.title ?? "Session").font(.title2.bold()).lineLimit(2)
                    if mode == .pilot {
                        Text("Pilot · Simulated agent · No commands run").foregroundStyle(.secondary)
                    } else if let folder = page.folder {
                        Text(verbatim: folder).foregroundStyle(.secondary)
                            .lineLimit(2).truncationMode(.middle)
                            .textSelection(.enabled)
                    }
                }
                Divider()
                ScrollViewReader { scroll in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 14) {
                            if page.command != nil || page.prompt != nil {
                                currentRequest(page, target: target).id(ScrollPoint.approval)
                            }
                            if let blocked = page.blocked, mode.isLive, page.prompt == nil,
                               page.controls == nil || blocked != "Waiting for the Mac to finish." {
                                Text(verbatim: blocked.isEmpty ? "The Mac is blocking new messages." : blocked)
                                    .foregroundStyle(.orange)
                            }
                            if (page.command != nil || page.prompt != nil) && page.messages?.isEmpty == false {
                                Divider()
                                Text("Conversation history").font(.caption).foregroundStyle(.secondary)
                                    .accessibilityAddTraits(.isHeader)
                            }
                            messages(page)
                            Color.clear.frame(height: 0).id(ScrollPoint.latest).accessibilityHidden(true)
                        }.frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .onChange(of: focus, initial: true) { _, focus in
                        switch focus {
                        case .approval:
                            scroll.scrollTo(ScrollPoint.approval, anchor: .top)
                        case .latest:
                            scroll.scrollTo(ScrollPoint.latest, anchor: .bottom)
                        }
                    }
                }
                if session.busy { ProgressView("Working…") }
                if !session.notice.isEmpty { Text(verbatim: session.notice).foregroundStyle(.orange) }
                if page.controls?.stop == true {
                    Button("Stop turn") {
                        stopTarget = target
                        confirmStop = true
                    }.disabled(controlsDisabled || session.pending != nil || session.refreshNeeded)
                }
                if session.refreshNeeded {
                    if session.notice.isEmpty && !session.busy {
                        Text("Could not refresh the session.").foregroundStyle(.orange)
                    }
                    Button("Refresh session") { submit("refresh", nil) }.disabled(controlsDisabled)
                } else if let pending = session.pending {
                    if !pending.isDecision || pending.request.isControl {
                        if mode.isLive {
                            Button("Check delivery") { submit("check", nil) }.disabled(controlsDisabled)
                        }
                        if session.thread.replyOutcomeUnknown {
                            Button(pending.request.isControl ? "I checked the Mac" : "I checked the Mac. Edit draft") {
                                submit("edit", pending.target)
                            }.disabled(controlsDisabled)
                        } else if !session.thread.replySending && !pending.request.isControl && pending.matches(page, mode: mode) {
                            Button(pending.retryLabel) { submit("retry", pending.target) }.disabled(controlsDisabled)
                        }
                    }
                } else if page.command == nil && page.prompt == nil {
                    HStack {
                        TextField(mode.isLive ? "Message the session" : "Message the test agent",
                                  text: $session.draft, axis: .vertical)
                            .lineLimit(1...4).textFieldStyle(.roundedBorder)
                            .disabled(session.busy)
                        if page.controls?.steer == true {
                            Button("Send into this turn") { submit("steer", target) }
                                .disabled(controlsDisabled || !session.composer.canSend)
                        }
                        Button { submit(page.controls == nil ? "reply" : "queue", target) } label: {
                            Image(systemName: "arrow.up.circle.fill").font(.title)
                        }.buttonStyle(.plain).foregroundStyle(.cyan)
                            .accessibilityLabel(page.controls == nil ? "Send message" : "Queue follow-up")
                            .disabled(session.busy || (mode.isLive && page.blocked != nil && page.controls == nil) ||
                                      (page.controls != nil && session.thread.queued != nil) ||
                                      page.controls?.queue == false ||
                                      session.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
        }
        .padding(22)
        .background(Color(white: 0.07))
        .preferredColorScheme(.dark)
        .alert("Stop this turn?", isPresented: $confirmStop, presenting: stopTarget) { target in
            Button("Stop turn", role: .destructive) { submit("stop", target) }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("Orbit will ask the Mac to stop this session’s current work. Waiting follow-ups may be dropped.")
        }
    }

    private func messages(_ page: ResultPage) -> some View {
        ForEach(Array((page.messages ?? []).enumerated()), id: \.offset) { index, message in
            let user = mode.isLive ? page.roles?[index] == "user" : index.isMultiple(of: 2)
            TranscriptContent(message: message, detail: page.detail(at: index)).padding(12)
                .background(user ? Color(red: 0.09, green: 0.23, blue: 0.34) : Color(white: 0.16),
                            in: RoundedRectangle(cornerRadius: 14))
                .frame(maxWidth: .infinity, alignment: user ? .trailing : .leading)
                .accessibilityLabel(Text(user ? "User" : "Assistant") + Text(". ") + Text(verbatim: message))
        }
    }

    #endif

    private var controlsDisabled: Bool { session.busy || checking }

    @ViewBuilder private func currentRequest(_ page: ResultPage, target: WriteTarget) -> some View {
        if let command = page.command {
            approval(command, page: page, target: target)
        } else if let prompt = page.prompt {
            let available = !controlsDisabled && !session.refreshNeeded && session.pending == nil && session.decided != target
            if prompt.kind == "approval" {
                VStack(alignment: .leading, spacing: 10) {
                    Label(prompt.title ?? "Current approval", systemImage: "exclamationmark.triangle")
                        .foregroundStyle(theme.warning).accessibilityAddTraits(.isHeader)
                    exactText(page.folder ?? "").foregroundStyle(theme.secondary)
                    exactText(prompt.details ?? "").monospaced()
                    ViewThatFits(in: .horizontal) {
                        HStack { requestButtons(prompt, target: target) }
                        VStack(alignment: .leading) { requestButtons(prompt, target: target) }
                    }.disabled(!available)
                }
            } else if prompt.kind == "question", let questions = prompt.questions, !questions.isEmpty {
                MobileQuestionForm(questions: questions, available: available) { answers in
                    submit("answer", WriteTarget(page, answers: answers))
                }.id(Data(prompt.generation.utf8))
            }
        }
    }

    @ViewBuilder private func requestButtons(_ prompt: MobilePrompt, target: WriteTarget) -> some View {
        if prompt.deny == true {
            Button("Deny") { submit("denyRequest", target) }.buttonStyle(.bordered).controlSize(.large)
        }
        if prompt.allow == true {
            Button("Allow once") { submit("allowOnce", target) }.buttonStyle(.borderedProminent)
                .controlSize(.large).tint(theme.accent).foregroundStyle(theme.canvas)
        }
    }

    private func approval(_ command: String, page: ResultPage, target: WriteTarget) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("Current approval", systemImage: "exclamationmark.triangle").foregroundStyle(theme.warning)
                .accessibilityAddTraits(.isHeader)
            if mode.isLive {
                Text("Target").font(.caption).foregroundStyle(theme.secondary)
                exactText(page.title ?? "")
                exactText(page.folder ?? "")
                exactText(page.session ?? "").font(.caption)
                Text("Command").font(.caption).foregroundStyle(theme.secondary)
            }
            exactText(command).monospaced()
            if session.decided == target {
                Text("Waiting for the Mac to update this approval.").foregroundStyle(theme.secondary)
            } else if !session.refreshNeeded {
                if let pending = session.pending {
                    if pending.isDecision && pending.target == target {
                        #if os(iOS)
                        dockAction(pending.retryLabel) { submit("retry", target) }
                        #else
                        Button(pending.retryLabel) { submit("retry", target) }.disabled(controlsDisabled)
                        #endif
                    }
                } else {
                    #if os(iOS)
                    approvalActions(target)
                    #else
                    HStack {
                        Button("Deny") { submit("deny", target) }.buttonStyle(.bordered)
                        Spacer()
                        Button("Allow once") { submit("allow", target) }.buttonStyle(.borderedProminent)
                    }.controlSize(.large).disabled(controlsDisabled)
                    #endif
                }
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private func exactText(_ value: String) -> some View {
        Text(verbatim: value).lineLimit(nil).fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
    }
}

private struct MobileQuestionForm: View {
    @Environment(\.orbitTheme) private var theme
    let questions: [MobilePrompt.Question]
    let available: Bool
    let submit: ([MobileChoice]) -> Void
    @State private var answers: [MobileChoice]

    init(questions: [MobilePrompt.Question], available: Bool, submit: @escaping ([MobileChoice]) -> Void) {
        self.questions = questions
        self.available = available
        self.submit = submit
        _answers = State(initialValue: Array(repeating: MobileChoice(), count: questions.count))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Label("Question from the session", systemImage: "questionmark.bubble")
                .foregroundStyle(theme.accent).accessibilityAddTraits(.isHeader)
            ForEach(questions.indices, id: \.self) { index in
                let question = questions[index]
                VStack(alignment: .leading, spacing: 8) {
                    if !question.header.isEmpty {
                        Text(verbatim: question.header).font(.caption).foregroundStyle(theme.secondary)
                    }
                    Text(verbatim: question.text).font(.headline).accessibilityAddTraits(.isHeader)
                    ForEach(question.options.indices, id: \.self) { option in
                        let choice = question.options[option]
                        let selected = answers[index].choices.contains(option)
                        Button {
                            if question.multiSelect {
                                if selected { answers[index].choices.removeAll { $0 == option } }
                                else { answers[index].choices.append(option) }
                            } else {
                                answers[index] = MobileChoice(choices: [option])
                            }
                        } label: {
                            HStack(alignment: .firstTextBaseline) {
                                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(theme.accent).accessibilityHidden(true)
                                VStack(alignment: .leading) {
                                    Text(verbatim: choice.label)
                                    if !choice.description.isEmpty {
                                        Text(verbatim: choice.description).font(.footnote).foregroundStyle(theme.secondary)
                                    }
                                }
                            }.frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
                        }.buttonStyle(.plain).accessibilityAddTraits(selected ? .isSelected : [])
                    }
                    if question.freeText {
                        TextField(question.options.isEmpty ? "Your answer" : "Other answer", text: $answers[index].text, axis: .vertical)
                            .textFieldStyle(.roundedBorder)
                            .reservesHorizontalDrag()
                            .onChange(of: answers[index].text) { _, value in
                                if !question.multiSelect && !value.isEmpty { answers[index].choices = [] }
                            }
                    }
                }
            }
            Button("Send answers") { submit(answers) }
                .buttonStyle(.borderedProminent).controlSize(.large).tint(theme.accent).foregroundStyle(theme.canvas)
                .disabled(answers.contains { $0.text.utf16.count > 500 ||
                    ($0.choices.isEmpty && $0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) })
        }.disabled(!available)
    }
}
