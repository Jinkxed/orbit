import Foundation

@main struct ControlsTests {
    @MainActor static func main() throws {
        let session = Session()
        var page = ResultPage(status: "ok", session: "opaque-card", title: "Fixture", folder: "/tmp",
                              messages: [], roles: [])
        page.controls = TurnControls(generation: "turn-a", queue: true, steer: false, stop: true, queued: false)
        try session.apply(page, mode: .home)
        let queue = PendingWrite(request: Request(action: "queue", id: "queue", session: page.session, text: "Follow up",
                                                  generation: page.controls?.generation), target: WriteTarget(page))
        let stop = PendingWrite(request: Request(action: "stop", id: "stop", session: page.session,
                                                 generation: page.controls?.generation, confirmed: true), target: WriteTarget(page))
        precondition(queue.matches(page, mode: .home) && !queue.matches(page, mode: .live))
        precondition(stop.matches(page, mode: .home))
        session.draft = "Follow up"
        session.pending = queue
        session.applyReceipt("unknown", mode: .home)
        precondition(session.pending?.request.id == "queue" && session.thread.replyOutcomeUnknown)
        session.applyReceipt("sending", mode: .home)
        precondition(session.pending == nil && session.thread.queued?.request.id == "queue")
        session.thread.applyQueueReceipt("dropped")
        session.pending = queue
        session.applyReceipt("queued", mode: .home)
        precondition(session.pending == nil && session.thread.queued?.request.id == "queue" && session.draft.isEmpty)
        session.thread.applyQueueReceipt("sending")
        precondition(session.thread.queued?.request.id == "queue")
        session.thread.applyQueueReceipt("dropped")
        precondition(session.thread.queued == nil && session.draft == "Follow up")

        let file = MobileAttachment(mediaType: "text/plain", name: "fixture.txt", data: Data("example".utf8))
        let upload = PendingWrite(request: Request(action: "queue", id: "file", session: page.session, text: "",
                                                   generation: page.controls?.generation, images: [file]), target: WriteTarget(page))
        page.attachments = true
        precondition(!upload.matches(page, mode: .home))
        page.queueAttachments = true
        precondition(upload.matches(page, mode: .home))
        session.applyControlReceipt("queued", write: upload)
        session.thread.applyQueueReceipt("dropped")
        precondition(session.composer.images?.first?.data == file.data && session.composer.canSend)
        session.pending = PendingWrite(request: Request(action: "reply", id: "reply", session: page.session, text: "",
                                                        images: [file]), target: WriteTarget(page))
        session.applyReceipt("invalid", mode: .home)
        precondition(session.pending == nil && session.composer.images?.first?.data == file.data)
        session.clearDraft()
        session.applyControlReceipt("queued", write: upload)
        session.pending = stop
        session.thread.applyQueueReceipt("unknown")
        precondition(session.thread.queued == nil && session.pending?.request.id == "stop")
        session.pending = nil
        session.applyControlReceipt("queued", write: upload)
        session.draft = "Follow up"
        session.thread.applyQueueReceipt("dropped")
        precondition(session.draft == "Follow up" && session.composer.items.isEmpty)
        page.settings = SessionSettings(generation: "settings", model: "one", models: [.init(id: "one", label: "First")],
                                        effort: "high", efforts: ["low", "high"], fast: false)
        let pick = PendingWrite(request: Request(action: "sessionSetting", id: "pick", session: page.session,
                                                 generation: "settings", effort: "low"), target: WriteTarget(page))
        precondition(pick.matches(page, mode: .home) && !pick.matches(page, mode: .live))
        var idle = page
        idle.controls = nil
        precondition(pick.matches(idle, mode: .home) && !upload.matches(idle, mode: .home))
        session.pending = pick
        session.applyReceipt("updated", mode: .home)
        precondition(session.pending == nil && session.draft == "Follow up")
        page.settings = nil
        precondition(!pick.matches(page, mode: .home))

        page.controls = TurnControls(generation: "turn-b", queue: true, steer: false, stop: true, queued: false)
        precondition(!stop.matches(page, mode: .home))
        session.pending = stop
        try session.apply(page, mode: .home)
        precondition(session.pending?.request.id == "stop", "The older turn still needs a receipt")
        session.applyReceipt("missing", mode: .home)
        precondition(session.pending?.request.id == "stop" && session.thread.replyOutcomeUnknown)
        session.applyReceipt("stopRequested", mode: .home)
        precondition(session.pending == nil && session.draft == "Follow up")

        page.prompt = MobilePrompt(generation: "q-a", kind: "question",
                                   questions: [.init(text: "Pick one", header: "", options: [
                                    .init(label: "A", description: "")], freeText: false, multiSelect: false)])
        let answer = PendingWrite(request: Request(action: "answer", id: "answer", session: page.session,
                                                   generation: page.prompt?.generation, answers: [.init(choices: [0])]),
                                  target: WriteTarget(page))
        precondition(answer.matches(page, mode: .home))
        precondition(answer.target == WriteTarget(page, answers: [.init(choices: [0])]))
        page.prompt = MobilePrompt(generation: "q-b", kind: "question", questions: page.prompt?.questions)
        precondition(!answer.matches(page, mode: .home))

        let open = SessionCompletion(generation: "open", done: false, family: .init(generation: "family", sideCount: 2))
        precondition(open.request(session: "opaque-card", choice: .mark)?.generation == "open")
        precondition(open.request(session: "opaque-card", choice: .family)?.generation == "family")
        precondition(open.request(session: "opaque-card", choice: .reopen) == nil)
        let complete = SessionCompletion(generation: "done", done: true, family: nil)
        precondition(complete.request(session: "opaque-card", choice: .mark) == nil)
        precondition(complete.request(session: "opaque-card", choice: .family) == nil)
        let reopen = complete.request(session: "opaque-card", choice: .reopen)!
        let wire = try JSONSerialization.jsonObject(with: JSONEncoder().encode(reopen)) as? [String: String]
        precondition(wire == ["action": "sessionDone", "session": "opaque-card", "generation": "done", "completionChoice": "reopen"])
        precondition(!reopen.needsAIConsent)
        session.pending = nil
        page.controls = nil
        page.prompt = nil
        page.completion = complete
        page.blocked = "Reopen this session to send a message."
        try session.apply(page, mode: .home, requestedSession: "opaque-card")
        precondition(session.draft == "Follow up" && session.page?.completion?.done == true)

        let device = Device()
        try device.session.apply(page, mode: .home)
        precondition(device.session.completionCount == 0, "Reading a completed session is not a local completion")
        for status in [nil, "stale", "denied", "unavailable", "failed"] {
            device.applyCompletionResult(status, choice: .mark, id: "opaque-card", fromThread: true)
        }
        device.applyCompletionResult("ok", choice: .reopen, id: "opaque-card", fromThread: true)
        device.applyCompletionResult("ok", choice: .mark, id: "another-card", fromThread: true)
        precondition(device.session.completionCount == 0)
        device.applyCompletionResult("ok", choice: .mark, id: "opaque-card", fromThread: true)
        device.applyCompletionResult("ok", choice: .family, id: "opaque-card", fromThread: true)
        precondition(device.session.completionCount == 2)
        page.completion = open
        try device.session.apply(page, mode: .home)
        device.applyCompletionResult("ok", choice: .mark, id: "opaque-card", fromThread: true)
        precondition(device.session.completionCount == 2, "New activity overtook the mark")
        page.completion = complete
        try device.session.apply(page, mode: .home)
        var card = HomeCard(session: "opaque-card", title: "Fixture", folder: "/tmp", section: "Working", detail: "",
                            pinned: false, group: nil, parent: nil, parentTitle: nil, sideSession: nil,
                            differentFolder: nil, completion: open)
        for state in [open, nil, complete] {
            card.completion = state
            device.applyHome(try HomePage(ResultPage(status: "ok", cards: [card], projects: [], models: [],
                                                     permissions: "Auto", revision: "1")))
            for fromThread in [false, true] {
                device.applyCompletionResult("ok", choice: .mark, id: card.session, fromThread: fromThread)
            }
            precondition(device.session.completionCount == (state == complete ? 4 : 2),
                         "A later board refresh can show a reopened session or revoked controls")
        }
        device.applyCompletionResult("ok", choice: .mark, id: "off-page", fromThread: false)
        precondition(device.session.completionCount == 5, "A Home mark can move the card out of view")
    }
}
