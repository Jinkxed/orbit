import AppKit
import SwiftUI

@main struct ReceiptTests {
    @MainActor static func main() async throws {
        for action in ["start", "reply", "queue", "steer", "answer", "allow", "allowOnce", "workAgentRun"] {
            precondition(Request(action: action).needsAIConsent)
        }
        for action in ["read", "receipt", "stop", "deny", "denyRequest", "work", "workReceipt", "workTaskAdd"] {
            precondition(!Request(action: action).needsAIConsent)
        }

        checkAgentActivity()
        checkPromptLayout()
        try checkThemes()
        try checkHomeCardPalettes()
        try checkTickets()
        let session = Session()
        let page = ResultPage(status: "ok", session: "session", title: "Test", folder: "/tmp",
                              messages: [], roles: [], attachments: true)
        var approval = page
        approval.command = "npm test"
        approval.generation = "generation"
        let file = MobileAttachment(mediaType: "text/plain", name: "fixture.txt", data: Data("contents".utf8))
        checkDraftValidation(file)
        let draft = MobileDraft(text: "Check this", items: [.init(file: file)])
        session.thread.composer = draft
        let reply = PendingWrite(request: Request(action: "reply", id: "reply", session: page.session,
                                                  text: draft.text, images: draft.images),
                                 target: WriteTarget(page))
        try session.apply(page, mode: .home)
        session.pending = reply

        session.applyReceipt("missing", mode: .home)
        try session.apply(approval, mode: .home)
        precondition(session.pending == nil, "A missing reply must release the approval controls")
        precondition(session.composer === draft && session.composer.canSend)
        precondition(session.draft == "Check this" && session.composer.images?.first?.data == file.data)

        let decision = PendingWrite(request: Request(action: "allow", id: "decision", session: approval.session,
                                                     generation: approval.generation), target: WriteTarget(approval))
        session.pending = decision
        session.applyReceipt("missing", mode: .home)
        try session.apply(approval, mode: .home)
        precondition(session.pending?.request.id == decision.request.id && decision.matches(approval, mode: .home),
                     "A missing decision must still be retryable")

        session.pending = reply
        session.applyReceipt("unknown", mode: .home)
        session.applyReceipt("missing", mode: .home)
        precondition(session.pending?.request.id == reply.request.id && session.thread.replyOutcomeUnknown,
                     "An earlier unknown receipt must stay unconfirmed")
        precondition(session.composer === draft)
        try checkStartDraft(file)
        try checkHomeStacks()
        try await checkHomeLoading()
        try await checkRefreshDestinations()
        try await checkThreadCompletion()
        try await navigateDuringRecovery()
        try checkTranscriptReuse()
        try await checkReadRecovery()
        try await checkPins()
        try await checkSubmissionPriority()
        try await checkStartPriorityOverPagination()
        try await checkFastQueue()
        try await checkPendingDelivery()
        try await checkStopWriteBoundaries()
        print("Mobile receipts, submission, draft validation, theme and Home checks passed")
    }

    @MainActor private final class FakePhone: MobileConnection {
        var requests: [Request] = []
        var handler: ((Request) async throws -> ResultPage)?
        var beforeWrite: ((Request) async throws -> Void)?
        var closed = false

        func send(_ request: Request, permitted: (@MainActor @Sendable () -> Bool)?) async throws -> ResultPage {
            guard permitted?() != false else { throw PilotError.inactive }
            try await beforeWrite?(request)
            guard permitted?() != false else { throw PilotError.inactive }
            requests.append(request)
            guard let handler else { throw PilotError.missingResponse }
            return try await handler(request)
        }

        func close() async { closed = true }
        func isDirect() async throws -> Bool { true }
        var homeReads: [Request] { requests.filter { $0.action == "read" && $0.session == nil } }
    }

    @MainActor private final class Clock {
        var durations: [Duration] = []
        var current: AsyncStream<Void>.Continuation?

        func sleep(_ duration: Duration) async throws {
            durations.append(duration)
            let (stream, continuation) = AsyncStream<Void>.makeStream()
            current = continuation
            for await _ in stream { break }
            try Task.checkCancellation()
        }

        func tick() { current?.finish() }
    }

    @MainActor private static func waitFor(_ condition: () -> Bool) async {
        for _ in 0..<10_000 {
            if condition() { return }
            await Task.yield()
        }
        preconditionFailure("Expected fixture event did not arrive")
    }

    @MainActor private static func credential() throws -> Credential {
        Credential(identity: try Identity.generate(), address: "synthetic-address", mode: .home)
    }

    private static func homeResult(_ label: String, prefix: String? = nil) -> ResultPage {
        ResultPage(status: "ok", cards: [.init(session: label, title: label, folder: "Example",
                   section: "Working", detail: "", pinned: false, group: nil, parent: nil, parentTitle: nil,
                   sideSession: nil, differentFolder: nil)], projects: [], models: [],
                   permissions: "Auto", revision: label, prefixDigest: prefix)
    }

    private static func threadResult(_ id: String) -> ResultPage {
        ResultPage(status: "ok", session: id, title: "Example", folder: "Scratch", messages: [], roles: [])
    }

    @MainActor private final class HeldRead {
        private var response: CheckedContinuation<ResultPage, Never>?
        var waiting: Bool { response != nil }

        func read() async -> ResultPage { await withCheckedContinuation { response = $0 } }
        func release(_ page: ResultPage) {
            response?.resume(returning: page)
            response = nil
        }
    }

    @MainActor private static func composerDevice(_ phone: FakePhone, page: ResultPage? = nil) throws -> Device {
        let device = Device(connectPhone: { _ in phone })
        device.credential = try credential()
        device.session.phone = phone
        device.online = true
        try device.applyHome(HomePage(startPage()))
        if let page {
            device.selectThread(page.session)
            try device.session.apply(page, mode: .home)
        }
        return device
    }

    private static func startPage() -> ResultPage {
        ResultPage(status: "ok", attachments: true, cards: [],
                   projects: [.init(id: "scratch", label: "Scratch")],
                   models: [.init(id: "example", label: "Example", efforts: ["high"], effort: "normal")],
                   permissions: "Auto", revision: "choices")
    }

    private static func workingPage(_ generation: String = "current-turn", fast: Bool? = true) -> ResultPage {
        var page = threadResult("session")
        page.attachments = true
        page.queueAttachments = true
        page.controls = TurnControls(generation: generation, queue: true, steer: true, stop: true, queued: false)
        page.fastQueue = fast
        return page
    }

    @MainActor private static func checkDraftValidation(_ file: MobileAttachment) {
        for isTask in [true, false] {
            let draft = MobileDraft(text: String(repeating: "📎", count: 490), isTask: isTask)
            for length in 981...1000 {
                draft.text.append("x")
                precondition(draft.text.utf16.count == length && draft.textWarning == nil && draft.canSend)
            }
            draft.text.append("x")
            precondition(draft.textWarning != nil && !draft.canSend)
            draft.text.removeLast()
            precondition(draft.canSend)
            draft.isDictating = true
            precondition(!draft.canSend)
            draft.isDictating = false
            precondition(draft.canSend)
            draft.text = "Text\u{0000}"
            precondition(!draft.canSend)
        }
        let image = MobileAttachment(mediaType: "image/png", name: "fixture.png", data: file.data)
        let draft = MobileDraft(items: [.init(file: image)])
        precondition(draft.canSend)
        let submitted = draft.version
        draft.remove(draft.items[0].id)
        precondition(!draft.canSend && !submitted.matches(draft))
    }

    @MainActor private static func checkSubmissionPriority() async throws {
        for action in ["start", "reply", "queue"] {
            let page = action == "queue" ? workingPage() : threadResult("session")
            let phone = FakePhone()
            let held = HeldRead()
            let device = try composerDevice(phone, page: action == "start" ? nil : page)
            let draft = action == "start" ? device.startDraft!.message : device.session.composer
            draft.text = "First message"
            phone.handler = { request in
                if phone.requests.count == 1 { return await held.read() }
                if request.action == action {
                    // The user can have a newer draft by the time a receipt arrives.
                    draft.text = "Newer draft"
                    return ResultPage(status: action == "queue" ? "queued" : "accepted", session: page.session)
                }
                precondition(request.action == "read")
                var current = page
                current.receiptID = request.receiptID
                current.receiptStatus = request.receiptID == nil ? nil : "sending"
                return current
            }
            @MainActor func tap() async {
                if action == "start" {
                    await device.startSession(device.startDraft!, revision: "choices", retryID: nil)
                } else {
                    await device.submit(action, shown: WriteTarget(page))
                }
            }
            let poll = Task { await device.update() }
            await waitFor { held.waiting }
            let send = Task { await tap() }
            await waitFor { device.session.busy }
            await tap()
            precondition(phone.requests.map(\.action) == ["read"], "One tap waits for the current exchange")
            held.release(action == "start" ? startPage() : page)
            await poll.value
            await send.value
            precondition(phone.requests.map(\.action) == ["read", action, "read"])
            precondition(phone.requests[1].text == "First message")
            precondition(draft.text == "Newer draft")
            precondition(action == "start" ? device.startDraft?.message === draft : device.session.composer === draft)
        }

        for change in ["turn", "approval", "draft", "navigation", "foreground", "connection", "grant"] {
            let phone = FakePhone()
            let held = HeldRead()
            let page = workingPage()
            let device = try composerDevice(phone, page: page)
            let draft = device.session.composer
            draft.text = "Keep my message"
            phone.handler = { _ in await held.read() }
            let poll = Task { await device.update() }
            await waitFor { held.waiting }
            let send = Task { await device.submit("queue", shown: WriteTarget(page)) }
            await waitFor { device.session.busy }
            var latest = page
            switch change {
            case "turn": latest = workingPage("new-turn")
            case "approval":
                latest.command = "Run checks"
                latest.generation = "new-approval"
            case "draft": draft.text = "Second draft"
            case "navigation": device.selectThread("other")
            case "foreground":
                device.sceneChanged(.inactive)
                device.sceneChanged(.active)
            case "connection": device.session.phone = FakePhone()
            case "grant": device.credential = nil
            default: break
            }
            held.release(latest)
            await poll.value
            await send.value
            precondition(phone.requests.map(\.action) == ["read"] && device.session.pending == nil, change)
            if change == "navigation" { device.selectThread("session") }
            precondition(device.session.composer === draft && draft.hasContent, change)
            if change != "grant" { precondition(device.session.notice.contains("canceled"), change) }
        }

        let phone = FakePhone()
        let held = HeldRead()
        let device = try composerDevice(phone)
        let draft = device.startDraft!
        draft.message.text = "Start this"
        phone.handler = { _ in await held.read() }
        let poll = Task { await device.update() }
        await waitFor { held.waiting }
        let send = Task { await device.startSession(draft, revision: "choices", retryID: nil) }
        await waitFor { device.session.busy }
        var changed = startPage()
        changed.revision = "new-choices"
        held.release(changed)
        await poll.value
        await send.value
        precondition(phone.requests.map(\.action) == ["read"])
        precondition(device.pendingStart == nil && draft.message.text == "Start this" && !device.startNotice.isEmpty)
    }

    @MainActor private static func checkStartPriorityOverPagination() async throws {
        for holdPageZero in [false, true] {
            let phone = FakePhone()
            let held = HeldRead()
            let device = try composerDevice(phone)
            var initial = startPage()
            initial.cards = homeResult("original").cards
            initial.boardDigest = "original"
            initial.more = true
            try device.applyHome(HomePage(initial))

            var changed = initial
            changed.cards = homeResult("replacement").cards
            changed.boardDigest = "changed"
            var last = changed
            last.cards = homeResult("last").cards
            last.more = false
            let expectedOffsets: [Int?] = holdPageZero ? [1, nil] : [1]
            phone.handler = { request in
                if request.action == "start" { return ResultPage(status: "accepted", session: "started") }
                if let session = request.session { return threadResult(session) }
                let reads = phone.homeReads.count
                if reads == expectedOffsets.count { return await held.read() }
                return reads <= 2 ? changed : last
            }

            let draft = device.startDraft!
            draft.message.text = "Start this"
            let pagination = Task { await device.loadMoreHome(at: 1) }
            await waitFor { held.waiting }
            let send = Task { await device.startSession(draft, revision: "choices", retryID: nil) }
            await waitFor { device.starting }
            precondition(phone.requests.count == expectedOffsets.count && device.loadingMoreHome)
            held.release(changed)
            await pagination.value
            await send.value

            precondition(phone.homeReads.map(\.offset) == expectedOffsets,
                         "A waiting Start prevents the next pagination request, including a rebase or refill")
            precondition(phone.requests.map(\.action) == expectedOffsets.map { _ in "read" } + ["start", "read"])
            precondition(device.threadID == "started" && device.session.page?.session == "started")
            precondition(device.home?.cards.map(\.session) == ["original"] && device.home?.nextOffset == 1)
            precondition(!device.homeLoadFailed && !device.loadingMoreHome)
        }
    }

    @MainActor private static func checkFastQueue() async throws {
        for status in ["accepted", "dropped", "missing", "unknown", "mismatched", "old"] {
            let phone = FakePhone()
            var page = workingPage(fast: status == "old" ? nil : true)
            page.transcriptDigest = "same-transcript"
            let device = try composerDevice(phone, page: page)
            let file = MobileAttachment(mediaType: "image/png", name: "fixture.png", data: Data([1, 2]))
            device.session.composer.restoreIfEmpty(Request(action: "queue", text: "", images: [file]))
            var readsWithReceipt = 0
            var operation: String?
            phone.handler = { request in
                switch request.action {
                case "queue":
                    operation = request.id
                    precondition(request.generation == page.controls?.generation && request.images?.first?.data == file.data)
                    return ResultPage(status: "queued")
                case "read":
                    guard let id = request.receiptID else { return page }
                    precondition(id == operation && UUID(uuidString: id) != nil)
                    readsWithReceipt += 1
                    var current = page
                    current.transcriptUnchanged = true
                    current.messages = nil
                    current.roles = nil
                    current.receiptID = status == "mismatched" ? UUID().uuidString : id
                    current.receiptStatus = readsWithReceipt == 1 ? "sending" : status
                    return current
                case "receipt":
                    precondition(request.id == operation && request.images == nil)
                    return ResultPage(status: "accepted")
                default: preconditionFailure("Unexpected \(request.action)")
                }
            }
            await device.submit("queue", shown: WriteTarget(page))
            let first: [String] = status == "old" ? ["read", "queue", "read"] : ["queue", "read"]
            precondition(phone.requests.map(\.action) == first && device.session.thread.queued?.request.id == operation)
            await device.update()
            let next: [String] = ["old", "mismatched"].contains(status) ? ["receipt", "read"] : ["read"]
            precondition(phone.requests.map(\.action) == first + next && device.session.thread.queued == nil, status)
            if status == "dropped" { precondition(device.session.composer.images?.first?.data == file.data) }
            if ["missing", "unknown"].contains(status) {
                precondition(device.session.pending?.request.id == operation && device.session.thread.replyOutcomeUnknown)
            }
        }
    }

    @MainActor private static func checkPendingDelivery() async throws {
        for action in ["start", "reply"] {
            for status in ["accepted", "missing", "unknown", "failed"] {
                let phone = FakePhone()
                let page = threadResult("session")
                let device = try composerDevice(phone, page: action == "start" ? nil : page)
                let draft = action == "start" ? device.startDraft!.message : device.session.composer
                let file = MobileAttachment(mediaType: "image/png", name: "fixture.png", data: Data([1]))
                draft.restoreIfEmpty(Request(action: action, text: "Keep my message", images: action == "start" ? [file] : nil))
                var operation: String?
                var lookups = 0
                phone.handler = { request in
                    switch request.action {
                    case action:
                        precondition(request.pendingReceipt == true && operation == nil)
                        operation = request.id
                        return ResultPage(status: "sending")
                    case "receipt":
                        precondition(request.id == operation && request.pendingReceipt == nil && request.images == nil)
                        lookups += 1
                        return ResultPage(status: lookups == 1 ? "sending" : status, session: page.session)
                    case "read": return device.threadID == nil ? startPage() : page
                    default: preconditionFailure("Unexpected \(request.action)")
                    }
                }
                if action == "start" {
                    await device.startSession(device.startDraft!, revision: "choices", retryID: nil)
                } else {
                    await device.submit(action, shown: WriteTarget(page))
                }
                precondition(phone.requests.map(\.action) == [action] && draft.hasContent)
                if action == "start" {
                    await device.startSession(device.startDraft!, revision: "choices", retryID: operation)
                } else {
                    await device.submit("retry", shown: WriteTarget(page))
                }
                precondition(phone.requests.map(\.action) == [action])
                await device.update()
                precondition(phone.requests.map(\.action) == [action, "receipt"] && draft.hasContent)
                await device.reconnect()
                precondition(phone.requests.map(\.action) == [action, "receipt", "receipt", "read"])
                precondition(device.online)
                let uncertain = status == "missing" || status == "unknown"
                if action == "start" {
                    precondition((device.pendingStart?.request.id == operation) == uncertain)
                    precondition(!device.canRetryStart)
                } else {
                    precondition((device.session.pending?.request.id == operation) == uncertain)
                    precondition(device.session.thread.replyOutcomeUnknown == uncertain)
                }
                if status != "accepted" {
                    precondition((action == "start" ? device.startDraft?.message : device.session.composer) === draft)
                    precondition(draft.hasContent)
                }
            }
        }
    }

    @MainActor private static func checkStopWriteBoundaries() async throws {
        for failure in ["connect", "send", "close", "read", "stale"] {
            let phone = FakePhone()
            let page = workingPage()
            let device = try composerDevice(phone, page: page)
            device.session.draft = "Keep the draft"
            phone.beforeWrite = { request in
                guard request.action == "stop" else { return }
                if failure == "connect" { throw MobileWriteNotAttempted(cause: TailcatError.closed) }
                if failure == "stale" { try device.session.apply(workingPage("new-turn"), mode: .home) }
            }
            phone.handler = { request in
                switch request.action {
                case "stop":
                    if failure == "send" || failure == "close" { throw TailcatError.closed }
                    throw PilotError.emptyResponse
                case "receipt": return ResultPage(status: "missing")
                default: return page
                }
            }
            await device.submit("stop", shown: WriteTarget(page))
            let reachedWrite = ["send", "close", "read"].contains(failure)
            precondition(phone.requests.map(\.action) == (reachedWrite ? ["read", "stop"] : ["read"]), failure)
            precondition(device.session.draft == "Keep the draft")
            if reachedWrite {
                let operation = device.session.pending?.request.id
                precondition(operation != nil && !device.online)
                await device.reconnect()
                precondition(phone.requests.map(\.action) == ["read", "stop", "receipt", "read"])
                precondition(device.session.pending?.request.id == operation && phone.requests[2].id == operation)
                precondition(device.session.thread.replyOutcomeUnknown)
            } else {
                precondition(device.online && device.session.pending == nil && !device.session.notice.isEmpty)
            }
        }
    }

    @MainActor private static func checkRefreshDestinations() async throws {
        let phone = FakePhone()
        let clock = Clock()
        let device = Device()
        device.credential = try credential()
        device.session.phone = phone
        device.online = true
        try device.applyHome(HomePage(homeResult("before", prefix: "prior-prefix")))
        let draft = device.startDraft!
        draft.message.text = "Keep this draft"
        var held: CheckedContinuation<ResultPage, Never>?
        var queuedReceipt = false
        phone.handler = { request in
            if request.action == "work" { return ResultPage(status: "ok", workDraft: request.workSection) }
            if request.action == "receipt" {
                precondition(request.id == "parked")
                queuedReceipt = true
                return ResultPage(status: "unknown")
            }
            if let session = request.session { return threadResult(session) }
            if phone.homeReads.count == 1 {
                return await withCheckedContinuation { held = $0 }
            }
            return homeResult("fresh")
        }

        let loop = Task { await device.runRefreshLoop(sleep: { try await clock.sleep($0) }) }
        await waitFor { held != nil }
        precondition(phone.homeReads[0].prefixLength == 1 && phone.homeReads[0].prefixDigest == "prior-prefix")
        device.showDestination(.work)
        held?.resume(returning: homeResult("stale"))
        held = nil
        await waitFor { clock.durations.count == 1 }
        precondition(device.home?.cards.first?.session == "before" && device.startDraft === draft)
        let parked = PendingWrite(request: Request(action: "queue", id: "parked", session: "parked", text: "Keep follow-up"),
                                  target: WriteTarget(threadResult("parked")))
        device.selectThread("parked")
        device.session.thread.queued = parked
        device.selectThread(nil)
        for section in [HomeTab.work, .agents] {
            device.showDestination(section)
            let before = clock.durations.count
            let raw = section == .work ? "tasks" : "agents"
            for second in 1...60 {
                if second.isMultiple(of: 3) {
                    let current = try await device.mobileRead(Request(action: "work", workSection: raw))
                    precondition(current.workDraft == raw)
                }
                if second.isMultiple(of: 2) {
                    clock.tick()
                    await waitFor { clock.durations.count == before + second / 2 }
                }
            }
            precondition(phone.homeReads.count == 1)
            precondition(phone.requests.filter { $0.action == "work" && $0.workSection == raw }.count == 20)
        }
        precondition(queuedReceipt && device.followUpRecovery?.request.id == "parked")
        precondition(phone.requests.filter { $0.action == "receipt" }.count == 1 && device.retainedThreadCount == 1)
        await device.openThread("thread", fromWork: true)
        precondition(device.threadID == "thread" && phone.requests.last?.session == "thread")
        device.backToHome()
        let workTicks = clock.durations.count
        device.showDestination(.home)
        await waitFor { phone.homeReads.count == 2 && device.home?.cards.first?.session == "fresh" }
        precondition(device.startDraft === draft && draft.message.text == "Keep this draft")
        await waitFor { clock.durations.count > workTicks }
        device.sceneChanged(.background)
        let before = clock.durations.count
        clock.tick()
        await waitFor { clock.durations.count > before }
        precondition(phone.homeReads.count == 2)
        loop.cancel()
        await loop.value
    }

    @MainActor private static func checkTranscriptReuse() throws {
        let session = Session()
        var full = threadResult("thread")
        full.messages = Array(repeating: String(repeating: "Equal reply. ", count: 280), count: 12)
        full.roles = Array(repeating: "assistant", count: 12)
        full.messageKeys = (1...12).map(String.init)
        full.transcriptDigest = "opaque-1"
        full.lastMessage = "12"
        precondition(session.readRequest(mode: .home).trackTranscript == true)
        precondition(session.readRequest(mode: .home).transcriptDigest == nil)
        try session.apply(full, mode: .home)
        let original = session.transcriptRows
        precondition(Set(original.map(\.id)).count == 12 && original[1].speech == original[0].speech)
        var status = threadResult("thread")
        status.messages = nil
        status.roles = nil
        status.transcriptDigest = full.transcriptDigest
        status.transcriptUnchanged = true
        status.lastMessage = "12"
        status.controls = TurnControls(generation: "current-turn", queue: true, steer: false, stop: true, queued: false)
        status.command = "fixture command"
        status.generation = "current-approval"
        let encoder = JSONEncoder()
        var bytes = 0
        var bodyBytes = 0
        for _ in 0..<10 {
            let encoded = try encoder.encode(status)
            bytes += encoded.count
            let decoded = try JSONDecoder().decode(ResultPage.self, from: encoded)
            if let messages = decoded.messages { bodyBytes += try encoder.encode(messages).count }
            try session.apply(decoded, mode: .home, sentDigest: session.readRequest(mode: .home).transcriptDigest)
            precondition(zip(session.transcriptRows, original).allSatisfy { $0 === $1 })
        }
        precondition(bytes > 0 && bodyBytes == 0)
        precondition(session.page?.controls?.stop == true && session.page.map { WriteTarget($0) }?.generation == "current-approval")
        var rolling = full
        rolling.transcriptDigest = "opaque-2"
        rolling.messageKeys = (2...13).map(String.init)
        rolling.lastMessage = "13"
        try session.apply(rolling, mode: .home)
        precondition(zip(session.transcriptRows.dropLast(), original.dropFirst()).allSatisfy { $0 === $1 })
        precondition(session.transcriptRows.last?.id != original.last?.id)
        rolling.messages?[0] = "Clipped excerpt"
        rolling.transcriptDigest = "opaque-3"
        let unclipped = session.transcriptRows[0]
        try session.apply(rolling, mode: .home)
        precondition(session.transcriptRows[0].id == unclipped.id && session.transcriptRows[0] !== unclipped)
        session.resetTranscript()
        precondition(session.readRequest(mode: .home).transcriptDigest == nil)
        do {
            try session.apply(status, mode: .home, sentDigest: "opaque-1")
            preconditionFailure("A stale validator must not restore bodies")
        } catch PilotError.missingResponse {}
        let legacy = threadResult("new-thread")
        try session.apply(legacy, mode: .home)
        precondition(session.readRequest(mode: .home).transcriptDigest == nil && session.transcriptRows.isEmpty)
    }

    @MainActor private static func checkThreadCompletion() async throws {
        let phone = FakePhone()
        let device = Device()
        device.credential = try credential()
        device.session.phone = phone
        device.online = true
        let id = "finish"
        let open = SessionCompletion(generation: "open", done: false, family: nil)
        let done = SessionCompletion(generation: "done", done: true, family: nil)
        var board = homeResult(id)
        board.cards?[0].completion = open
        try device.applyHome(HomePage(board))
        device.selectThread(id)
        var thread = threadResult(id)
        thread.completion = open
        try device.session.apply(thread, mode: .home)
        phone.handler = { request in
            guard request.action == "read" else { return ResultPage(status: "ok") }
            if request.session == nil {
                board.cards?[0].completion = done
                return board
            }
            thread.completion = done
            return thread
        }
        await device.setSessionCompletion(open, choice: .mark, id: id, fromThread: true)
        precondition(phone.homeReads.count == 1 && device.home?.cards.first?.completion?.done == true)
        precondition(device.threadID == nil && device.completionFeedback.count == 1)
    }

    @MainActor private static func navigateDuringRecovery() async throws {
        let initial = FakePhone()
        let next = FakePhone()
        let device = Device(connectPhone: { _ in next }, recoverySleep: { _ in })
        device.credential = try credential()
        device.session.phone = initial
        device.online = true
        initial.handler = { _ in throw TailcatError.closed }
        var held: CheckedContinuation<ResultPage, Never>?
        next.handler = { request in
            if request.action == "read" || request.workSection == "agents" {
                return await withCheckedContinuation { held = $0 }
            }
            precondition(request.action == "work" && request.workSection == "tasks")
            return ResultPage(status: "ok")
        }
        await device.update()
        await waitFor { held != nil }
        device.showDestination(.agents)
        held?.resume(returning: homeResult("obsolete"))
        held = nil
        await waitFor { held != nil }
        device.showDestination(.work)
        held?.resume(returning: ResultPage(status: "failed"))
        await waitFor { !device.recovering }
        precondition(device.online && device.session.phone === next && device.home == nil && device.destination == .work)
        precondition(next.requests.map(\.action) == ["read", "work", "work"])
    }

    @MainActor private static func checkReadRecovery() async throws {
        let initial = FakePhone()
        let replacement = FakePhone()
        let clock = Clock()
        var attempts = 0
        let device = Device(connectPhone: { _ in
            attempts += 1
            return replacement
        }, recoverySleep: { try await clock.sleep($0) })
        device.credential = try credential()
        device.session.phone = initial
        device.online = true
        let id = "fixture"
        device.selectThread(id)
        var page = threadResult(id)
        page.transcriptDigest = "old-validator"
        try device.session.apply(page, mode: .home)
        device.session.draft = "Draft kept after dropped stream"
        initial.handler = { _ in throw TailcatError.closed }
        replacement.handler = { request in
            if request.action == "receipt" { return ResultPage(status: "unknown") }
            precondition(request.action == "read" && request.session == id && request.transcriptDigest == nil)
            return threadResult(id)
        }
        await device.update()
        await waitFor { clock.durations.count == 1 }
        precondition(device.recovering && device.online && attempts == 0)
        await device.update()
        precondition(clock.durations.count == 1)
        device.session.pending = PendingWrite(request: Request(action: "reply", id: "in-flight", session: id),
                                              target: WriteTarget(page))
        clock.tick()
        await waitFor { !device.recovering }
        precondition(attempts == 1 && device.online && device.threadID == id)
        precondition(replacement.requests.map(\.action) == ["receipt", "read"] && device.session.thread.replyOutcomeUnknown)
        precondition(device.session.draft == "Draft kept after dropped stream")

        device.session.pending = nil
        replacement.handler = { _ in throw TailcatError.timeout }
        await device.update()
        await waitFor { clock.durations.count == 2 }
        device.sceneChanged(.background)
        await waitFor { !device.recovering }
        precondition(!device.online && attempts == 1 && device.session.draft == "Draft kept after dropped stream")

        device.sceneChanged(.active)
        device.session.phone = replacement
        device.online = true
        replacement.handler = { _ in ResultPage(status: "denied") }
        await device.update()
        precondition(!device.online && !device.recovering && attempts == 1 && !device.error.isEmpty)
        device.clearConnection()
        precondition(device.retainedThreadCount == 0 && device.credential == nil)

        for status in ["denied", "unsupported", "failed"] {
            let older = FakePhone()
            let restored = Device(connectPhone: { _ in older })
            restored.credential = try credential()
            restored.showDestination(.agents)
            older.handler = { request in
                request.action == "work" ? ResultPage(status: status) : homeResult("legacy")
            }
            await restored.reconnect()
            precondition(restored.online && restored.destination == .home && restored.home?.cards.first?.session == "legacy")
            precondition(older.requests.map(\.action) == ["work", "read"])
            restored.showDestination(.work)
            older.handler = { _ in ResultPage(status: "denied") }
            await restored.reconnect()
            precondition(!restored.online)
        }

        let single = Device()
        let denied = FakePhone()
        single.credential = Credential(identity: try Identity.generate(), address: "synthetic-address", mode: .live)
        single.session.phone = denied
        single.online = true
        denied.handler = { _ in ResultPage(status: "denied") }
        await single.update()
        precondition(!single.online && !single.recovering && single.error.contains("denied access"))

        let stalled = FakePhone()
        let manual = FakePhone()
        let delay = Clock()
        var created = 0
        let preempted = Device(connectPhone: { _ in
            created += 1
            return manual
        }, recoverySleep: { try await delay.sleep($0) })
        preempted.credential = try credential()
        preempted.session.phone = stalled
        preempted.online = true
        stalled.handler = { _ in throw PilotError.emptyResponse }
        manual.handler = { _ in homeResult("manual restored") }
        await preempted.update()
        await waitFor { delay.durations.count == 1 }
        await preempted.reconnect()
        precondition(created == 1 && preempted.online && !preempted.recovering && manual.homeReads.count == 1)

        let permanent = FakePhone()
        let nextDelay = Clock()
        var count = 0
        let failing = Device(connectPhone: { _ in
            count += 1
            return permanent
        }, recoverySleep: { try await nextDelay.sleep($0) })
        permanent.handler = { _ in throw TailcatError.timeout }
        failing.credential = try credential()
        failing.session.phone = permanent
        failing.online = true
        await failing.update()
        for attempt in 1...3 {
            await waitFor { nextDelay.durations.count == attempt }
            nextDelay.tick()
        }
        await waitFor { !failing.recovering }
        precondition(!failing.online && count == 3 && permanent.requests.allSatisfy { $0.action == "read" })

        let late = FakePhone()
        var result: CheckedContinuation<ResultPage, Never>?
        late.handler = { _ in await withCheckedContinuation { result = $0 } }
        failing.session.phone = late
        failing.online = true
        failing.selectThread("old")
        let stale = Task { await failing.update() }
        await waitFor { result != nil }
        failing.clearConnection()
        failing.credential = try credential()
        failing.session.phone = manual
        failing.online = true
        failing.selectThread("replacement")
        failing.session.draft = "Draft for replacement"
        result?.resume(returning: threadResult("old"))
        await stale.value
        precondition(failing.threadID == "replacement" && failing.session.page == nil)
        precondition(failing.retainedThreadCount == 0 && failing.session.draft == "Draft for replacement")
    }

    private static func checkAgentActivity() {
        let now = Date(timeIntervalSince1970: 10_000)
        let week = Date(timeIntervalSince1970: 1_000)...now
        func group(_ state: String, _ outcome: String? = nil, at: Double = 2_000_000,
                   linked: Bool = true, detail: String? = nil, needsYou: Bool? = nil) -> WorkAgent.Activity {
            let history = outcome.map { [WorkAgent.Attempt(id: "attempt", state: $0, trigger: "manual",
                                                          at: at, session: nil, linked: linked)] }
            let row = WorkAgent(id: "agent", title: "Report", state: state, detail: detail, project: nil,
                                model: nil, session: nil, generation: nil, scheduled: nil, linked: linked, attempts: history, needsYou: needsYou)
            if needsYou == nil { precondition(row.activityDetail == detail) }
            return row.activity(thisWeek: week)
        }
        precondition(group("busy", "handed_off") == .running)
        precondition(group("busy", "handed_off", detail: "Waiting for you", needsYou: true) == .needsYou)
        precondition(group("busy", "handed_off", detail: "Waiting for you") == .needsYou)
        precondition(group("busy", "handed_off", detail: "Review on Mac", needsYou: true) == .needsYou)
        precondition(group("ready", "completed", detail: "Waiting for you", needsYou: false) == .ran)
        precondition(group("ready", "completed", detail: "Waiting for you") == .ran)
        precondition(group("ready", "completed", needsYou: true) == .needsYou)
        precondition(group("needsReview", "completed") == .needsYou)
        precondition(group("ready", "failed") == .needsYou)
        precondition(group("ready", "interrupted") == .needsYou)
        precondition(group("ready", "completed", at: 1_000_000) == .ran)
        precondition(group("ready", "handed_off") == .ran)
        precondition(group("ready", "completed", at: 999_999) == .idle)
        precondition(group("ready", "completed", at: 10_000_001) == .idle)
        precondition(group("ready", "filtered") == .idle && group("ready", "quiet") == .idle)
        precondition(group("ready", "completed", linked: false) == .idle)
        precondition(group("reference") == .idle)
    }

    @MainActor private static func checkPins() async throws {
        let json = #"""
            {"status":"ok","projects":[],"models":[],"permissions":"Auto","revision":"models","pinnedOnly":true,
             "cards":[{"session":"child","title":"Child","folder":"Orbit","section":"Working","detail":"",
                       "parent":"parent","parentTitle":"Parent","pinned":true,
                       "pin":{"generation":"pin-revision","pinned":true}}]}
            """#
        var result = try JSONDecoder().decode(ResultPage.self, from: Data(json.utf8))
        let filtered = try HomePage(result)
        let card = filtered.cards[0]
        let request = card.pin!.request(session: card.session)
        let fields = try JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as! [String: Any]
        precondition(Set(fields.keys) == ["action", "session", "pinned", "generation"])
        precondition(fields["action"] as? String == "pin" && fields["pinned"] as? Bool == false)
        precondition(fields["generation"] as? String == "pin-revision")
        precondition(filtered.pinnedOnly && filtered.stacks().count == 1 && filtered.stacks()[0].primary == nil)
        precondition(filtered.stacks()[0].children.map(\.id) == [card.id])

        let device = Device()
        device.applyHome(filtered)
        let draft = device.startDraft!
        draft.message.text = "Keep my draft"

        // A legacy Home response has no filter capability or write affordance.
        result.pinnedOnly = nil
        result.cards?[0].pin = nil
        let legacyCard = result.cards![0]
        result.cards?.append(legacyCard)
        let legacy = try HomePage(result)
        device.applyHome(legacy)
        precondition(legacy.pinFilter == nil && legacy.cards.count == 1 && legacy.cards[0].pin == nil)
        precondition(device.startDraft === draft && draft.message.text == "Keep my draft")
        await device.setPin(card)
        precondition(device.home == legacy && device.startDraft === draft, "An offline tap must leave Home and drafts alone")
    }

    @MainActor private static func checkThemes() throws {
        let device = Device()
        func resolved(_ choice: String = "") -> MobileTheme {
            .resolve(override: choice, mac: device.session.macTheme)
        }
        let choices = MobileTheme.builtIns
        precondition(choices.count == 16 && Set(choices.map(\.id)).count == choices.count)
        precondition(choices.allSatisfy { !$0.id.isEmpty && $0.label?.isEmpty == false },
                     "Only Follow Mac uses the empty selection, and every built-in theme needs a display label")
        precondition(resolved().id == "default", "Follow Mac must work before pairing")
        for theme in choices { precondition(resolved(theme.id) == theme) }

        let home = ResultPage(status: "ok", cards: [], projects: [], models: [], permissions: "Auto",
                              revision: "1", theme: MobileTheme(id: "light"))
        device.applyHome(try HomePage(home))
        precondition(resolved().scheme == .light && resolved().colors?["canvas"] == 0xffffffff)
        for theme in choices { precondition(resolved(theme.id) == theme) }
        let page = ResultPage(status: "ok", session: "one", title: "Test", folder: "/tmp",
                              messages: [], roles: [], theme: MobileTheme(id: "nord"))
        try device.session.apply(page, mode: .home, requestedSession: "one")
        precondition(resolved("light").id == "light" && resolved().id == "nord")
        precondition(resolved("removed") == resolved())

        // These labels just clear 4.5:1 on the canvas, before the footer changes it.
        let customFooters = [
            MobileTheme(id: "file", light: true, colors: ["canvas": 0xffffffff, "secondary": 0x767676ff]),
            MobileTheme(id: "file", light: false, colors: ["canvas": 0x000000ff, "secondary": 0x757575ff]),
            MobileTheme(id: "file", light: true, colors: ["canvas": 0xbebebeff, "secondary": 0x0000ffff])
        ]
        for theme in customFooters {
            precondition(theme.footer != theme.canvas)
            precondition(theme.footerLabel(selected: false) == (theme.light == true ? Color.black : Color.white))
        }
        let readable = MobileTheme(id: "file", light: true, colors: ["canvas": 0xffffffff, "secondary": 0x333355ff])
        precondition(readable.footerLabel(selected: false) == readable.secondary)
        let translucent = MobileTheme(id: "file", light: true, colors: ["canvas": 0x0000001a, "secondary": 0x000000ff])
        let footer = translucent.footer.resolve(in: EnvironmentValues())
        precondition(footer.opacity == 1 && footer.red > 0.8)
        precondition(translucent.footerLabel(selected: false) == translucent.secondary)

        let custom = MobileTheme(id: "file", light: false, colors: MobileTheme.builtIns[0].colors)
        device.session.macTheme = custom
        precondition(resolved() == custom)
        device.session.macTheme = MobileTheme(id: "unknown")
        precondition(resolved().id == "default")
        let legacy = try JSONDecoder().decode(ResultPage.self, from: Data(#"{"status":"ok"}"#.utf8))
        try device.session.apply(legacy, mode: .pilot)
        precondition(resolved().colors?["canvas"] == 0x181818ff && resolved().colors?["accent"] == 0x339cffff)
        precondition(resolved("light").scheme == .light, "Test pairings can still use the iPhone’s theme preference")
    }

    @MainActor private static func checkTickets() throws {
        let json = #"""
        {"status":"ok","tickets":{"total":1,"done":0,"working":true,"items":[{"id":"APP-17","workspace":"sample","state":"started"}]},
         "cards":[{"session":"main","title":"Example","folder":"Demo","section":"Working","detail":"","pinned":false,
         "tickets":{"total":2,"done":0,"working":true,"items":[{"id":"APP-17","workspace":"sample","state":"started"},{"id":"APP-18","workspace":"sample"}]}},
         {"session":"old","title":"Older Mac","folder":"Demo","section":"Working","detail":"","pinned":false}]}
        """#
        let result = try JSONDecoder().decode(ResultPage.self, from: Data(json.utf8))
        let card = result.cards![0]
        precondition(result.cards![1].tickets == nil)
        precondition(result.tickets?.items.first == card.tickets?.items.first)
        precondition(card.tickets?.items.compactMap { $0.destination?.absoluteString } ==
                     ["https://linear.app/sample/issue/APP-17", "https://linear.app/sample/issue/APP-18"])
        precondition(card.matches("app-18", parentTitle: nil, draftStatus: nil))
        precondition(MobileTicket(id: "APP-1", workspace: "../other", state: nil).destination == nil)
        precondition(MobileTicket(id: "APP-1?x", workspace: "sample", state: nil).destination == nil)
    }

    @MainActor private static func checkHomeCardPalettes() throws {
        func family(in section: String, pin: HomePin? = nil) throws -> HomeStack {
            let parent = HomeCard(session: "family", title: "Pinned parent", folder: "Orbit", section: section,
                                  detail: "", pinned: true, group: nil, parent: nil, parentTitle: nil,
                                  sideSession: nil, differentFolder: nil, pin: pin)
            let children = (1...24).map {
                HomeCard(session: "child-\($0)", title: "Side session \($0)", folder: "Orbit", section: "Recent · Idle",
                         detail: "", pinned: true, group: nil, parent: parent.session, parentTitle: parent.title,
                         sideSession: true, differentFolder: nil)
            }
            let page = try HomePage(ResultPage(status: "ok", cards: [parent] + children, projects: [], models: [],
                                               permissions: "Auto", revision: "1"))
            return page.stacks()[0]
        }

        let working = try family(in: "Working")
        let idle = try family(in: "Recent · Idle")
        precondition(idle.id == working.id && idle.section != working.section && idle.children.count == 24)
        let previous = try family(in: "Previous work")
        precondition(idle.id == previous.id && idle.location != previous.location)

        func content(_ stack: HomeStack, _ theme: MobileTheme, expanded: Bool, width: CGFloat = 340) -> some View {
            let wrongTheme = MobileTheme.resolve(override: theme.scheme == .light ? "default" : "light", mac: nil)
            return HomeFamilyCard(stack: stack, theme: theme, selection: .constant(expanded ? .all : nil), showToggle: true,
                                  openDisabled: false, draftStatus: { _ in nil },
                                  open: { _ in }, setPin: { _ in })
                .frame(width: width)
                .environment(\.orbitTheme, wrongTheme)
                .environment(\.colorScheme, wrongTheme.scheme)
                .foregroundStyle(Color(red: 1, green: 0, blue: 1))
        }
        let dark = MobileTheme.resolve(override: "", mac: MobileTheme(id: "default"))
        let light = MobileTheme.resolve(override: "light", mac: dark)
        let renderer = ImageRenderer(content: content(working, dark, expanded: false))
        renderer.scale = 2
        func render(_ stack: HomeStack, _ theme: MobileTheme, expanded: Bool = false, width: CGFloat = 340) -> NSBitmapImageRep {
            renderer.content = content(stack, theme, expanded: expanded, width: width)
            guard let image = renderer.cgImage, image.bitsPerComponent == 8 else {
                preconditionFailure("Could not render the Home family as 8-bit RGB")
            }
            return NSBitmapImageRep(cgImage: image)
        }

        func pixel(_ image: NSBitmapImageRep, _ x: Int, _ y: Int) -> (red: Int, green: Int, blue: Int) {
            var channels = [Int](repeating: 0, count: image.samplesPerPixel)
            image.getPixel(&channels, atX: x, y: y)
            let red = image.bitmapFormat.contains(.alphaFirst) ? 1 : 0
            return (channels[red], channels[red + 1], channels[red + 2])
        }

        let darkWorkingHeader = pixel(render(working, dark), 440, 30)
        precondition(darkWorkingHeader.blue > darkWorkingHeader.green + 8,
                     "Working in the Mac's dark theme should have a blue header")
        let lightWorking = render(working, light)
        let moved = render(idle, light)
        let withPin = try family(in: "Working", pin: HomePin(generation: "pin", pinned: true, group: nil))
        let withPinImage = render(withPin, light)
        precondition(pixel(withPinImage, 660, 34) == pixel(withPinImage, 440, 34),
                     "The working tint reaches behind the pin target")
        let workingHeader = pixel(lightWorking, 440, 30)
        let idleHeader = pixel(moved, 440, 30)
        precondition(workingHeader.blue > workingHeader.green + 10 && workingHeader.red > 210,
                     "Working in the light theme should have a light blue header")
        precondition(idleHeader.green > idleHeader.red + 10 && idleHeader.green > idleHeader.blue + 7 && idleHeader.red > 210,
                     "Moving to Idle in the same light theme should give the card a light green header")
        precondition(pixel(lightWorking, 440, lightWorking.pixelsHigh - 40) == (255, 255, 255) &&
                     pixel(moved, 440, moved.pixelsHigh - 40) == (255, 255, 255),
                     "The card surface should stay white across a light-theme lane change")

        // Both renders keep the same theme ID, light appearance and collapsed state.
        var file = MobileTheme(id: "file", light: true, colors: light.colors)
        file.colors?["surface"] = 0xffe4c0ff
        let beforeEdit = render(idle, .resolve(override: "", mac: file))
        file.colors?["surface"] = 0xf4ffe4ff
        file.colors?["primary"] = 0x500080ff
        file.colors?["secondary"] = 0x007040ff
        let editedTheme = MobileTheme.resolve(override: "", mac: file)
        let afterEdit = render(idle, editedTheme)
        let fileHeader = pixel(afterEdit, 440, 30)
        precondition(beforeEdit.pixelsHigh == afterEdit.pixelsHigh &&
                     pixel(beforeEdit, 440, 30) == (255, 228, 192) &&
                     pixel(beforeEdit, 440, beforeEdit.pixelsHigh - 40) == (255, 228, 192) &&
                     fileHeader == (244, 255, 228) && fileHeader == pixel(afterEdit, 440, afterEdit.pixelsHigh - 40),
                     "Editing a file theme updates both surfaces of the collapsed card without a lane tint")

        func contains(_ image: NSBitmapImageRep, _ rgb: (Int, Int, Int), x: Range<Int>, y: Range<Int>) -> Bool {
            y.contains { row in
                x.contains { column in
                    let sample = pixel(image, column, row)
                    return abs(sample.red - rgb.0) < 8
                        && abs(sample.green - rgb.1) < 8
                        && abs(sample.blue - rgb.2) < 8
                }
            }
        }

        let primary = (80, 0, 128)
        let secondary = (0, 112, 64)
        let summary = (afterEdit.pixelsHigh - 84)..<(afterEdit.pixelsHigh - 4)
        // The compact activity controls now share the footer with the folder, at its trailing edge.
        precondition(contains(afterEdit, secondary, x: 28..<120, y: summary), "The folder uses the new secondary color")
        precondition(contains(afterEdit, primary, x: 584..<616, y: summary), "The side-session count uses the new primary color")
        precondition(contains(afterEdit, primary, x: 530..<574, y: summary), "The stack icon uses the new primary color")
        precondition(contains(afterEdit, secondary, x: 620..<656, y: summary), "The collapsed chevron uses the new secondary color")

        // A ticket must not pull the project toward the center of a standalone card.
        var linked = idle.primary!
        linked.tickets = MobileTickets(items: [MobileTicket(id: "APP-17", workspace: "sample", state: "started")],
                                       total: 1, done: 0, working: true)
        for children in [[], idle.children] {
            let stack = HomeStack(id: idle.id, primary: linked, children: children, section: idle.section)
            let image = render(stack, editedTheme)
            precondition(image.pixelsHigh == afterEdit.pixelsHigh, "Short metadata and actions fit on one row")
            precondition(contains(image, secondary, x: 28..<60, y: summary), "Project stays at the leading inset")
            precondition(contains(image, secondary, x: 600..<650, y: summary), "Ticket arrow stays at the trailing inset")

            let narrow = render(stack, editedTheme, width: 200)
            precondition(contains(narrow, secondary, x: 28..<60, y: summary), "Project keeps its inset on narrow cards")
            precondition(contains(narrow, secondary, x: 320..<370, y: summary), "Ticket stays beside the project")
            if !children.isEmpty {
                precondition(narrow.pixelsHigh > image.pixelsHigh, "Side controls get a separate row when space runs out")
                precondition(contains(narrow, primary, x: 250..<340, y: (narrow.pixelsHigh - 80)..<narrow.pixelsHigh),
                             "The disclosure remains visible below the ticket")
            }
        }

        let expanded = render(idle, editedTheme, expanded: true)
        precondition(expanded.pixelsHigh > afterEdit.pixelsHigh, "Showing side sessions grows the card")
        let backToDark = render(idle, .resolve(override: dark.id, mac: file), expanded: true)
        precondition(backToDark.pixelsHigh == expanded.pixelsHigh &&
                     pixel(backToDark, 440, backToDark.pixelsHigh - 40) == (33, 33, 33),
                     "The expanded card should keep its size when returning to dark")
        precondition(contains(expanded, secondary, x: 620..<656, y: summary), "The expanded chevron uses the current secondary color")
        for band in [0..<80, (expanded.pixelsHigh - 86)..<expanded.pixelsHigh] {
            precondition(contains(expanded, primary, x: 30..<250, y: band), "Title uses the current primary color")
            precondition(contains(expanded, primary, x: 620..<656, y: band), "Pin uses the current primary color")
            precondition(!contains(expanded, secondary, x: 620..<656, y: band), "Only the disclosure has a chevron")
        }
    }

    private static func checkHomeStacks() throws {
        var result = try JSONDecoder().decode(ResultPage.self, from: Data("""
            {
              "status": "ok", "projects": [], "models": [], "permissions": "Auto", "revision": "v1",
              "cards": [
                {"session":"review","parent":"parent","parentTitle":"Release","group":"Named","sideSession":true,"title":"Review auth","folder":"Orbit","section":"Needs you","detail":"Approval","pinned":true},
                {"session":"working","parent":"parent","parentTitle":"Release","group":"Named","sideSession":true,"differentFolder":true,"title":"Review errors","folder":"Worktree","section":"Working","detail":"","pinned":true},
                {"session":"named","title":"Release","group":"Named","folder":"Orbit","section":"Working","detail":"","pinned":false},
                {"session":"unavailable","title":"Review docs","sideSession":true,"folder":"Orbit","section":"Working","detail":"","pinned":false},
                {"session":"other-child","parent":"other-parent","parentTitle":"Release","group":"Named","title":"Review tests","folder":"Orbit","section":"Working","detail":"","pinned":false},
                {"session":"parent","title":"Release","group":"Named","folder":"Orbit","section":"Recent · Idle","detail":"","pinned":false}
              ]
            }
            """.utf8))
        let page = try HomePage(result)
        let stacks = page.stacks()
        precondition(stacks.map(\.primary?.session) == ["parent", "named", "unavailable", nil])
        let family = stacks[0]
        for button in SideFilter.allCases {
            let opened = button.toggled(from: nil)
            precondition(opened == button && button.isExpanded(opened))
            precondition(button.toggled(from: opened) == nil)
            precondition(SideFilter.all.isExpanded(opened) && SideFilter.all.toggled(from: opened) == nil)
        }
        precondition(SideFilter.working.toggled(from: .recent) == .working)
        precondition(SideFilter.recent.toggled(from: .all) == .recent)
        precondition(family.section == "Needs you" && family.review?.session == "review")
        precondition(family.count(.all) == 2 && family.count(.needsYou) == 0, "A lone request has a direct shortcut")
        precondition(family.rows(.working).map(\.session) == ["working"])
        precondition(family.childDraftStatuses({ _ in .draft }, excluding: .all).isEmpty)
        precondition(family.childDraftStatuses({ $0.session == "working" ? .draft : .checkDelivery }, excluding: .working) == [.checkDelivery])
        var recent = HomeCard(session: "recent", title: "Recent output", folder: "Orbit", section: "Recent · Idle",
                              detail: "", pinned: false, group: nil, parent: "parent", parentTitle: nil,
                              sideSession: true, differentFolder: nil)
        precondition(family.count(.recent) == 0 && recent.unseen == nil && recent.hostName == nil)
        precondition(recent.sessionMark == nil)
        for (provider, name) in [("claude", "Claude"), ("codex", "Codex"), ("gemini", "Gemini"), ("openrouter", "OpenRouter")] {
            recent.provider = provider
            precondition(recent.sessionMark?.asset == "host-\(provider)" && recent.sessionMark?.label == name)
            precondition(recent.matches(name, parentTitle: nil, draftStatus: nil))
        }
        recent.startedByManagedAgent = true
        precondition(recent.sessionMark?.asset == "Vortex" && recent.sessionMark?.label == "Managed by Orbit, OpenRouter")
        recent.startedByManagedAgent = nil
        recent.unseen = true
        recent.provider = "codex"
        let mixed = HomeStack(id: family.id, primary: family.primary, children: family.children + [recent], section: family.section)
        precondition(mixed.rows(.recent).map(\.id) == [recent.id] && recent.hostName == "Codex")
        let waitingParent = HomeCard(session: "parent", title: "Parent", folder: "Orbit", section: "Needs you",
                                     detail: "Approval", pinned: false, group: nil, parent: nil, parentTitle: nil,
                                     sideSession: nil, differentFolder: nil)
        let tied = HomeStack(id: family.id, primary: waitingParent, children: family.children, section: "Needs you")
        precondition(tied.review?.id == waitingParent.id && tied.count(.needsYou) == 1)
        let question = HomeCard(session: "question", title: "Question", folder: "Orbit", section: "Needs you",
                                detail: "Question", pinned: false, group: nil, parent: "parent", parentTitle: nil,
                                sideSession: true, differentFolder: nil)
        let several = HomeStack(id: family.id, primary: family.primary, children: [question] + family.children, section: "Needs you")
        precondition(several.review?.session == "review" && several.count(.needsYou) == 2)
        precondition(several.rows(.needsYou).map(\.session) == ["question", "review"])
        var lower = waitingParent
        var priority = family.children[0]
        lower.priorityRequest = false
        priority.priorityRequest = true
        let reordered = HomeStack(id: family.id, primary: lower, children: [priority], section: "Needs you")
        precondition(reordered.review?.id == priority.id, "Keep the Mac's priority across reordered rows")
        priority.priorityRequest = false
        let partial = HomeStack(id: family.id, primary: lower, children: [priority], section: "Needs you")
        precondition(partial.review == nil && partial.count(.needsYou) == 1, "Keep the filter if the priority row has not loaded")
        precondition(family.children.map(\.section) == ["Needs you", "Working"])
        precondition(stacks[1].children.isEmpty, "A named group and a matching title do not make a side session")
        precondition(stacks[2].primary?.sideSession == true && stacks[2].children.isEmpty)
        precondition(stacks[3].children.map(\.session) == ["other-child"])

        precondition(family.childDraftStatuses { $0.session == "review" ? .draft : .checkDelivery } == [.checkDelivery, .draft])
        precondition(family.childDraftStatuses { _ in .draft } == [.draft])
        precondition(family.childDraftStatuses { _ in nil }.isEmpty)
        precondition(family.children[0].folderLabel(relativeTo: family.primary?.folder) == nil)
        precondition(family.children[1].folderLabel(relativeTo: family.primary?.folder) == "Worktree")
        precondition(family.children[1].folderLabel(relativeTo: "Worktree") == "Worktree",
                     "Different folders can have the same display label")

        let search = page.stacks(query: "errors")
        precondition(search.map(\.primary?.session) == ["parent"])
        precondition(search[0].section == "Working" && search[0].children.map(\.session) == ["working"])
        precondition(page.stacks(query: "Release")[0].children.map(\.session) == ["review", "working"])

        result.cards?.removeLast()
        let offPage = try HomePage(result)
        let siblings = offPage.stacks()[0]
        precondition(siblings.primary == nil && siblings.id == family.id)
        precondition(siblings.children.map(\.id) == family.children.map(\.id), "Draft identity must survive a change in grouping")
        precondition(siblings.children.map { $0.folderLabel(relativeTo: nil) } == ["Orbit", "Worktree"])
        let offPageSearch = offPage.stacks(query: "Release")
        precondition(offPageSearch[0].primary == nil && offPageSearch[0].children.map(\.session) == ["review", "working"])
        precondition(offPageSearch.last?.children.map(\.session) == ["other-child"], "Only the parent ID joins siblings")
    }

    @MainActor private static func checkHomeLoading() async throws {
        func batch(_ ids: [String], digest: String? = "original", more: Bool = false, theme: String = "default",
                   prefix: String? = nil, matched: Bool? = nil, prefixMore: Bool? = nil, pinned: Bool? = nil,
                   revision: String = "options") throws -> HomePage {
            let cards = ids.map { id in
                HomeCard(session: id, title: id, folder: "Orbit", section: "Working", detail: "", pinned: false,
                         group: nil, parent: id == "child" ? "parent" : nil, parentTitle: nil,
                         sideSession: id == "child", differentFolder: nil)
            }
            return try HomePage(ResultPage(status: "ok", cards: cards, projects: [], models: [], permissions: "Auto",
                                           revision: revision, more: more, boardDigest: digest, prefixDigest: prefix,
                                           prefixUnchanged: matched, prefixMore: prefixMore, pinnedOnly: pinned,
                                           theme: MobileTheme(id: theme)))
        }

        let first = try batch(["child", "first"], more: true)
        let device = Device()
        device.applyHome(first)
        let draft = device.startDraft!
        draft.message.text = "Keep this draft while loading"
        let familyID = first.stacks()[0].id
        let loaded = try await first.loadingMore { offset in
            precondition(offset == 2)
            return try batch(["parent", "needle"], more: true)
        }
        device.applyHome(loaded)
        precondition(device.startDraft === draft && draft.message.text == "Keep this draft while loading")
        precondition(loaded.nextOffset == 4 && loaded.cards.map(\.session) == ["child", "first", "parent", "needle"])
        precondition(loaded.stacks(query: "needle").map(\.primary?.session) == ["needle"])
        let family = loaded.stacks(query: "parent")[0]
        precondition(family.id == familyID && family.primary?.session == "parent" && family.children.map(\.session) == ["child"])

        let same = try await batch(["child", "first"], more: true, theme: "light").restoring(loaded) { _ in
            preconditionFailure("An unchanged board must not reread loaded batches")
        }
        precondition(same.nextOffset == 4 && same.cards.map(\.id) == loaded.cards.map(\.id) && same.theme?.id == "light")

        let changed = try await batch(["new", "child"], digest: "changed", more: true).restoring(loaded) { offset in
            precondition(offset == 2)
            return try batch(["parent"], digest: "changed")
        }
        precondition(changed.nextOffset == nil && changed.cards.map(\.session) == ["new", "child", "parent"])
        precondition(changed.stacks().first(where: { $0.id == familyID })?.children.map(\.session) == ["child"])

        let replacement = try batch(["new", "child"], digest: "changed", more: true)
        do {
            _ = try await replacement.restoring(loaded) { _ in try batch(["parent"], digest: "changed again") }
            preconditionFailure("A refresh must not combine batches from different board revisions")
        } catch {}
        do {
            _ = try await replacement.restoring(loaded) { _ in throw CancellationError() }
            preconditionFailure("A canceled refresh must propagate cancellation")
        } catch is CancellationError {}

        var reads: [Int] = []
        let rebased = try await first.loadingMore { offset in
            reads.append(offset)
            return try offset == 0
                ? batch(["new", "child"], digest: "changed", more: true)
                : batch(["parent", "last"], digest: "changed")
        }
        precondition(reads == [2, 0, 2] && rebased.cards.map(\.session) == ["new", "child", "parent", "last"])

        let legacy = try await batch(["first", "second"], digest: nil, more: true).loadingMore { offset in
            precondition(offset == 2)
            return try batch(["second", "third"], digest: nil, more: true)
        }
        precondition(legacy.cards.map(\.session) == ["first", "second", "third"] && legacy.nextOffset == 4,
                     "Overlap must not repeat a card or move the next offset backward")
        let ended = try await legacy.loadingMore { offset in
            if offset == 0 { return try batch(["first", "second", "third"], digest: nil) }
            precondition(offset == 4)
            return try batch([], digest: nil, more: true)
        }
        precondition(ended.nextOffset == nil && ended.cards.map(\.id) == legacy.cards.map(\.id))
        _ = try await ended.loadingMore { _ in preconditionFailure("An empty batch ends the feed") }

        let expected = (0..<240).map { "synthetic-\($0)" }
        let sizes = [25, 31, 18, 35, 28, 44, 23, 36]
        var offsets = [0]
        for size in sizes { offsets.append(offsets.last! + size) }
        precondition(offsets.last == expected.count)
        let prior = try batch(expected, more: true, prefix: "loaded")
        let below = try await batch(Array(expected.prefix(25)), digest: "badge below", more: true, theme: "light",
                                    prefix: "first after refresh", matched: true, prefixMore: true,
                                    revision: "choices changed").restoring(prior) { _ in
            preconditionFailure("A matching 240-card prefix must not request another page")
        }
        precondition(below.cards.map(\.session) == expected && below.nextOffset == 240)
        precondition(below.prefix?.length == 240 && below.prefix?.digest == "loaded")
        let anchor = prior.cards[173].id
        precondition(below.cards[173].id == anchor)
        precondition(below.theme?.id == "light" && below.startOptions.revision == "choices changed")
        let continued = try await below.loadingMore { offset in
            precondition(offset == 240, "The retained prefix must use the latest board revision")
            return try batch(["loaded after the prefix"], digest: "badge below", prefix: "prefix-241")
        }
        precondition(continued.cards.count == 241 && continued.nextOffset == nil)
        let shrunken = try await batch(Array(expected.prefix(25)), digest: "shorter", more: true,
                                       prefix: "first after shrink", matched: true, prefixMore: false).restoring(prior) { _ in
            preconditionFailure("A matching prefix now at the end does not need a pagination request")
        }
        precondition(shrunken.cards.count == 240 && shrunken.nextOffset == nil)

        var reordered = expected
        reordered.remove(at: 100)
        reordered.insert("new", at: 2)
        reordered.swapAt(49, 80)
        var visits = 0
        HomePage.countCardID = { visits += 1 }
        defer { HomePage.countCardID = nil }
        func segment(_ number: Int, board: String = "reordered") throws -> HomePage {
            let end = offsets[number + 1]
            return try batch(Array(reordered[offsets[number]..<end]), digest: board, more: true, prefix: "prefix-\(end)")
        }
        reads = []
        let rebuilt = try await segment(0).restoring(prior) { offset in
            reads.append(offset)
            return try segment(offsets.firstIndex(of: offset)!)
        }
        precondition(rebuilt.cards.map(\.session) == reordered && rebuilt.prefix?.digest == "prefix-240")
        precondition(reads == Array(offsets.dropFirst().dropLast()) && visits == 240, "Refill visits one ID per card")
        var verifiedProgress: HomePage?
        do {
            _ = try await segment(0).restoring(prior, progress: { verifiedProgress = $0 }) { offset in
                try segment(offsets.firstIndex(of: offset)!, board: offset >= 74 ? "new revision" : "reordered")
            }
            preconditionFailure("An interleaved board change must reject the unverified batch")
        } catch HomePage.ReadError.boardChanged {}
        let partial = verifiedProgress!
        precondition(partial.nextOffset == 74 && partial.prefix?.digest == "prefix-74")
        let matchedPartial = try batch(Array(reordered.prefix(25)), digest: "new revision", more: true,
                                       prefix: "prefix-25", matched: true, prefixMore: true)
        reads = []
        let completed = try await matchedPartial.restoring(partial, through: 240) { offset in
            reads.append(offset)
            return try segment(offsets.firstIndex(of: offset)!, board: "new revision")
        }
        precondition(completed.cards.map(\.session) == reordered && reads.first == 74 && reads.count == 5)
        let pinned = try await batch(["pinned"], digest: "new revision", prefix: "pinned", matched: true,
                                     prefixMore: false, pinned: true).restoring(prior) { _ in
            preconditionFailure("Pin filters have independent prefixes")
        }
        precondition(pinned.pinnedOnly && pinned.cards.map(\.session) == ["pinned"])

        let olderMac = try batch(["first", "second"], digest: nil, more: true)
        let afterRemoval = try await olderMac.loadingMore { offset in
            precondition(offset == 0 || offset == 2)
            return try batch(offset == 0 ? ["second", "needle"] : [], digest: nil)
        }
        precondition(afterRemoval.stacks(query: "needle").first?.primary?.session == "needle")

        let verified = try await olderMac.restoring(loaded) { offset in
            precondition(offset == 1)
            return try batch(["second", "needle"], digest: nil)
        }
        precondition(verified.cards.map(\.session) == ["first", "second", "needle"] && verified.nextOffset == nil)
        do {
            _ = try await olderMac.restoring(loaded) { offset in
                precondition(offset == 1)
                return try batch(["needle", "last"], digest: nil)
            }
            preconditionFailure("A shifted boundary cannot be trusted as a complete legacy search")
        } catch {}

        do {
            _ = try await first.loadingMore { _ in throw PilotError.missingResponse }
            preconditionFailure("A failed load must surface the error for retry")
        } catch PilotError.missingResponse {}
        let retried = try await first.loadingMore { offset in
            precondition(offset == 2)
            return try batch(["parent"])
        }
        precondition(retried.nextOffset == nil && retried.cards.map(\.session) == ["child", "first", "parent"])
    }

    private static func checkPromptLayout() {
        func height(_ lines: Int, editing: Bool = true, available: CGFloat = 600) -> CGFloat {
            let measured = CGFloat(lines) * 22 + 2 * PromptLayout.inset
            return PromptLayout.height(editing: editing, measured: measured, lineHeight: 21.5,
                                       window: 844, available: available)
        }
        precondition(height(1) == 44)
        precondition(height(4) == 108)
        precondition(height(5) == 422, "Expand on the fifth visible line")
        precondition(height(50) == height(5), "Scroll longer prompts inside the same editor")
        precondition(height(50, editing: false) == height(1), "Dismissing a long draft returns the space to the conversation")
        precondition(height(50) == 422, "Refocusing the same draft expands it again")
        for lines in [4, 5] {
            let measured = CGFloat(lines) * 60 + 2 * PromptLayout.inset
            precondition(PromptLayout.height(editing: true, measured: measured, lineHeight: 60,
                                             window: 390, available: 300) == 195,
                         "Large type should not make the editor shrink at the fifth line")
        }
        precondition(height(5, available: 290) == 290, "Leave room for the keyboard and actions")
    }

    @MainActor private static func checkStartDraft(_ file: MobileAttachment) throws {
        let device = Device()
        let scratch = HomeProject(id: "scratch", label: "Scratch")
        let project = HomeProject(id: "orbit", label: "~/Projects/Orbit")
        let model = HomeModel(id: "model", label: "Sonnet", efforts: ["low", "high"], effort: "low")
        var board = ResultPage(status: "ok", attachments: true, cards: [], projects: [scratch, project],
                               models: [model], permissions: "Auto", revision: "v1")
        let original = try HomePage(board).startOptions
        let idle = StartDraft(original)
        let customized = StartDraft(original)
        customized.selectProject(project.id)
        let typing = StartDraft(original)
        typing.message.text = "Stay here"
        let other = HomeModel(id: "other", label: "Opus", efforts: ["high"], effort: "high")
        var updated = board
        updated.projects = [project, scratch]
        updated.models = [other, model]
        updated.revision = "new"
        let defaults = try HomePage(updated).startOptions
        for draft in [idle, customized, typing] { draft.updateChoices(defaults) }
        precondition(idle.selectedProject == project && idle.selectedModel == other && idle.effort == "high")
        precondition(typing.selectedProject == scratch && typing.selectedModel == model)
        customized.updateChoices(original)
        precondition(customized.selectedProject == project && customized.selectedModel == model)

        device.applyHome(try HomePage(board))
        let draft = device.startDraft!
        precondition(draft.selectedProject == scratch && draft.selectedModel == model && draft.effort == "low")
        draft.selectProject(project.id)
        draft.selectEffort("high")
        draft.message.text = "Review the mobile composer"

        board.more = true
        board.cards = [
            HomeCard(session: "a", title: "A session", folder: "Orbit", section: "Working",
                     detail: "", pinned: false, group: nil, parent: nil, parentTitle: nil, sideSession: nil, differentFolder: nil),
        ]
        device.applyHome(try HomePage(board))
        precondition(device.startDraft === draft, "A board refresh must preserve the inline draft")
        let submission = draft.submission(revision: "v1")!
        let request = submission.request
        precondition(request.project == project.id && request.model == model.id && request.effort == "high")
        precondition(request.text == "Review the mobile composer" && draft.matches(request))

        // The project list can change independently of the model revision.
        board.projects = [scratch]
        device.applyHome(try HomePage(board))
        precondition(draft.project == nil && !draft.matches(request))
        precondition(draft.message.text == request.text && draft.submission(revision: "v1") == nil,
                     "An invalid destination must keep the draft without silently switching to Scratch")
        draft.selectProject(scratch.id)

        board.revision = "v2"
        board.models = [HomeModel(id: model.id, label: "Renamed model", efforts: ["low"], effort: "low")]
        board.permissions = "Updated Auto notice"
        device.applyHome(try HomePage(board))
        precondition(draft.effort == nil && draft.submission(revision: "v2") == nil)
        precondition(submission.project == project.label && submission.model == model.label &&
                     submission.effort == "high" && submission.permissions == "Auto",
                     "Recovery must display the target and permissions of the request that was sent")
        draft.selectEffort("low")
        precondition(draft.submission(revision: "v1") == nil && draft.submission(revision: "v2") != nil,
                     "A stale send tap must not use the replacement options")

        let attachmentOnly = StartDraft(try HomePage(board).startOptions,
                                        message: MobileDraft(items: [.init(file: file)]))
        let upload = attachmentOnly.submission(revision: "v2")!.request
        precondition(upload.text == "" && upload.images?.first?.data == file.data)
        board.attachments = false
        attachmentOnly.updateChoices(try HomePage(board).startOptions)
        precondition(!attachmentOnly.matches(upload) && attachmentOnly.submission(revision: "v2") == nil)
        precondition(attachmentOnly.message.items.count == 1, "Capability changes must preserve attached files")
    }
}
