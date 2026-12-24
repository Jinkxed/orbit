import Foundation
import Observation

@MainActor private final class TestSpeech: DictationSource {
    var access = DictationAccess.authorized
    var startFailure: DictationNotice?
    var reports: [@MainActor @Sendable (Result<String, DictationNotice>) -> Void] = []
    var stops = 0
    var cancels = 0
    private var permission: CheckedContinuation<Void, Never>?
    private var waitingForPermission: CheckedContinuation<Void, Never>?

    func requestAccess() async throws {
        await withCheckedContinuation { continuation in
            permission = continuation
            waitingForPermission?.resume()
            waitingForPermission = nil
        }
    }

    func waitForPermissionRequest() async {
        if permission != nil { return }
        await withCheckedContinuation { waitingForPermission = $0 }
    }

    func replyToPermission(_ result: DictationAccess) {
        access = result
        permission?.resume()
        permission = nil
    }

    func start(report: @escaping @MainActor @Sendable (Result<String, DictationNotice>) -> Void) throws {
        if let startFailure { throw startFailure }
        reports.append(report)
    }

    func stop() { stops += 1 }
    func cancel() { cancels += 1 }
}

@main @MainActor struct MobileDictationTests {
    static func main() async {
        reviewAndAppendToOriginalDraft()
        blocksSendingTypedDraft()
        discardAndRecoverFromLateResults()
        failureAndRetry()
        await permissionsRequireANewTap()
        await recoverWhenFinalTextNeverArrives()
        print("Mobile dictation tests passed.")
    }

    private static func reviewAndAppendToOriginalDraft() {
        let speech = TestSpeech()
        let dictation = MobileDictation(source: speech)
        let file = MobileAttachment(mediaType: "image/png", name: "Diagram", data: Data([1, 2, 3]))
        let image = MobileDraft.Item(file: file)
        let draft = MobileDraft(text: "Look at this", items: [image])
        let otherDraft = MobileDraft(text: "Other session")

        dictation.start(for: draft)
        precondition(dictation.phase == .recording && speech.reports.count == 1)
        dictation.stop(for: otherDraft)
        precondition(speech.stops == 0)
        dictation.stop(for: draft)
        precondition(dictation.phase == .finishing && speech.stops == 1)
        speech.reports[0](.success("  diagram.\n"))
        precondition(dictation.phase == .review && dictation.transcript == "diagram.")
        precondition(speech.cancels == 1 && draft.text == "Look at this")
        draft.text += " updated"
        dictation.useText(in: otherDraft)
        precondition(otherDraft.text == "Other session" && dictation.phase == .review)
        dictation.useText(in: draft)
        dictation.useText(in: draft)
        precondition(dictation.phase == .idle && dictation.transcript.isEmpty)
        precondition(draft.text == "Look at this updated diagram.")
        precondition(draft.items.map(\.id) == [image.id] && draft.images?.first?.data == file.data)

        draft.text = "Heading\n"
        dictation.start(for: draft)
        speech.reports[1](.success("Next line"))
        dictation.useText(in: draft)
        precondition(draft.text == "Heading\nNext line")
    }

    private static func blocksSendingTypedDraft() {
        let speech = TestSpeech()
        let dictation = MobileDictation(source: speech)
        let draft = MobileDraft(text: "Typed message")
        let otherDraft = MobileDraft(text: "Other message")
        precondition(draft.canSend && otherDraft.canSend)

        dictation.start(for: draft)
        precondition(dictation.phase == .recording && draft.hasContent && !draft.canSend && otherDraft.canSend)
        dictation.stop(for: draft)
        precondition(dictation.phase == .finishing && !draft.canSend)
        speech.reports[0](.success("with dictation"))
        precondition(dictation.phase == .review && !draft.canSend && draft.text == "Typed message")
        dictation.useText(in: draft)
        precondition(draft.canSend && draft.text == "Typed message with dictation")

        dictation.start(for: draft)
        speech.reports[1](.success("discard this"))
        dictation.cancel()
        precondition(draft.canSend && draft.text == "Typed message with dictation")
    }

    private static func discardAndRecoverFromLateResults() {
        let speech = TestSpeech()
        let dictation = MobileDictation(source: speech)
        let previous = MobileDraft(text: "Previous")
        let current = MobileDraft()

        dictation.start(for: previous)
        dictation.stop(for: previous)
        dictation.cancel()
        dictation.start(for: current)
        speech.reports[0](.success("Late result from the old draft"))
        precondition(dictation.phase == .recording && dictation.transcript.isEmpty)
        dictation.interrupt()
        speech.reports[1](.success("Late result after interruption"))
        precondition(dictation.phase == .idle && dictation.notice == .interrupted && speech.cancels == 2)

        dictation.start(for: current)
        speech.reports[2](.success("Discarded text"))
        dictation.cancel()
        dictation.useText(in: current)
        precondition(current.text.isEmpty && previous.text == "Previous")
    }

    private static func failureAndRetry() {
        let speech = TestSpeech()
        let dictation = MobileDictation(source: speech)
        let draft = MobileDraft(text: "Keep this")

        speech.access = .unavailable(.unavailable)
        dictation.start(for: draft)
        precondition(dictation.notice == .unavailable && speech.reports.isEmpty)
        speech.access = .authorized
        speech.startFailure = .failed
        dictation.start(for: draft)
        precondition(dictation.phase == .idle && dictation.notice == .failed && speech.cancels == 1)
        speech.startFailure = nil
        dictation.start(for: draft)
        dictation.stop(for: draft)
        speech.reports[0](.success(" \n "))
        precondition(dictation.phase == .idle && dictation.notice == .noSpeech)
        dictation.start(for: draft)
        speech.reports[1](.failure(.interrupted))
        precondition(dictation.phase == .idle && dictation.notice == .interrupted && draft.text == "Keep this")
        dictation.start(for: draft)
        speech.reports[2](.success("again"))
        dictation.useText(in: draft)
        precondition(draft.text == "Keep this again")
    }

    private static func permissionsRequireANewTap() async {
        let speech = TestSpeech()
        let dictation = MobileDictation(source: speech)
        let draft = MobileDraft(text: "Typed")
        speech.access = .request
        dictation.start(for: draft)
        await speech.waitForPermissionRequest()
        dictation.interrupt() // Permission alerts may temporarily inactivate the scene.
        precondition(dictation.phase == .requesting && !draft.canSend && speech.reports.isEmpty)
        await permissionReply(.unavailable(.microphoneDenied), to: dictation, from: speech)
        precondition(dictation.phase == .idle && dictation.notice == .microphoneDenied)
        precondition(dictation.notice?.opensSettings == true && draft.canSend && draft.text == "Typed")

        speech.access = .request
        dictation.start(for: draft)
        await speech.waitForPermissionRequest()
        await permissionReply(.authorized, to: dictation, from: speech)
        precondition(dictation.phase == .idle && dictation.notice == .ready && draft.canSend && speech.reports.isEmpty)
        dictation.start(for: draft)
        precondition(dictation.phase == .recording && speech.reports.count == 1)
        dictation.cancel()

        speech.access = .request
        dictation.start(for: draft)
        await speech.waitForPermissionRequest()
        dictation.cancel()
        speech.replyToPermission(.authorized)
        precondition(dictation.phase == .idle && dictation.notice == nil && speech.reports.count == 1)
    }

    private static func recoverWhenFinalTextNeverArrives() async {
        let speech = TestSpeech()
        let dictation = MobileDictation(source: speech)
        let draft = MobileDraft(text: "Please keep")
        dictation.start(for: draft)
        dictation.stop(for: draft)
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            withObservationTracking {
                _ = dictation.phase
            } onChange: {
                continuation.resume()
            }
        }
        precondition(dictation.phase == .idle && dictation.notice == .failed)
        precondition(speech.stops == 1 && speech.cancels == 1)
        speech.reports[0](.success("arrived too late"))
        dictation.useText(in: draft)
        precondition(draft.canSend && draft.text == "Please keep")
    }

    private static func permissionReply(_ access: DictationAccess, to dictation: MobileDictation,
                                        from speech: TestSpeech) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            withObservationTracking {
                _ = dictation.phase
            } onChange: {
                continuation.resume()
            }
            speech.replyToPermission(access)
        }
    }
}
