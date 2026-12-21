import Foundation

@main struct SmartAlertsTests {
    private static let first = String(repeating: "a", count: 64)
    private static let second = String(repeating: "b", count: 64)
    private static let third = String(repeating: "c", count: 64)
    private static let fourth = String(repeating: "d", count: 64)
    private static let now = Date(timeIntervalSince1970: 1_800_000_000)

    private static func summary(_ items: [SmartAlertSummary.Item]?, viewing: String? = nil) -> SmartAlertSummary {
        SmartAlertSummary(working: 1, needsYou: 1, completed: 1, failed: 1, viewing: viewing, items: items)
    }

    private static func item(_ key: String, _ state: SmartAlertSummary.State, _ event: String,
                             at date: Date? = nil) -> SmartAlertSummary.Item {
        SmartAlertSummary.Item(key: key, state: state, event: event, at: date.map { Int64($0.timeIntervalSince1970 * 1000) })
    }

    private static func deliver(_ history: inout SmartAlertHistory, _ summary: SmartAlertSummary,
                                at now: Date, opening: String? = nil) -> [SmartAlert] {
        let deliveries = history.observe(summary, at: now, opening: opening)
        for delivery in deliveries { history.delivered(delivery) }
        return deliveries.map(\.alert)
    }

    static func main() throws {
        try transitionsAndRelaunch()
        suppressionAndStaleness()
        timestampedTransitions()
        try retries()
        try wireCompatibility()
        print("Smart Alerts checks passed")
    }

    private static func transitionsAndRelaunch() throws {
        var history = SmartAlertHistory()
        let baseline = summary([
            item(first, .working, "turn-1"), item(second, .needsYou, "prompt-1"),
            item(third, .working, "turn-1"), item(fourth, .failed, "old-failure")
        ])
        precondition(deliver(&history, baseline, at: now).isEmpty)
        let changed = summary([
            item(first, .idle, "done-1"), item(second, .needsYou, "prompt-2"),
            item(third, .idle, "done-1"), item(fourth, .failed, "old-failure")
        ])
        precondition(deliver(&history, changed, at: now + 1) == [
            SmartAlert(kind: .needsYou, link: second), SmartAlert(kind: .completion(2), link: nil)
        ])
        let stored = try JSONEncoder().encode(history)
        let json = String(decoding: stored, as: UTF8.self)
        precondition(!json.contains(first) && !json.contains("prompt-2") && !json.contains("old-failure"))
        var restored = try JSONDecoder().decode(SmartAlertHistory.self, from: stored)
        precondition(deliver(&restored, changed, at: now + 2).isEmpty)
        precondition(deliver(&restored, summary([item(first, .working, "turn-2")]), at: now + 3).isEmpty)
        precondition(deliver(&restored, changed, at: now + 4).isEmpty)
        precondition(deliver(&restored, summary([item(first, .working, "turn-3")]), at: now + 5).isEmpty)
        precondition(deliver(&restored, summary([item(first, .failed, "failure-3")]), at: now + 6) == [
            SmartAlert(kind: .failed, link: first)
        ])
        precondition(deliver(&restored, summary([item(first, .working, "turn-4")]), at: now + 7).isEmpty)
        precondition(deliver(&restored, summary([item(first, .idle, "done-4")]), at: now + 8) == [
            SmartAlert(kind: .completion(1), link: first)
        ])
        // The Mac changes the digest even if polling misses the intervening turn.
        precondition(deliver(&restored, summary([item(first, .idle, "done-5")]), at: now + 9) == [
            SmartAlert(kind: .completion(1), link: first)
        ])
        precondition(deliver(&restored, summary([item(first, .failed, "failed-6")]), at: now + 10) == [
            SmartAlert(kind: .failed, link: first)
        ])
    }

    private static func suppressionAndStaleness() {
        var history = SmartAlertHistory()
        let baseline = summary([item(first, .working, "turn-1"), item(second, .working, "turn-1")])
        precondition(deliver(&history, baseline, at: now).isEmpty)
        let changed = [item(first, .failed, "failure-1"), item(second, .needsYou, "prompt-1"),
                       item(third, .idle, "historical-completion"), item(fourth, .failed, "historical-failure")]
        precondition(deliver(&history, summary(changed, viewing: first), at: now + 1, opening: second).isEmpty)
        precondition(deliver(&history, summary(changed), at: now + 2).isEmpty)
        precondition(deliver(&history, baseline, at: now + 3).isEmpty)
        let late = summary([item(first, .idle, "done-1"), item(second, .needsYou, "prompt-2")])
        precondition(deliver(&history, late, at: now + 4000) == [SmartAlert(kind: .needsYou, link: second)])
        let outOfOrder = summary([item(first, .needsYou, "older-prompt")])
        precondition(deliver(&history, outOfOrder, at: now + 4).isEmpty)
        precondition(deliver(&history, late, at: now + 4001).isEmpty)
        precondition(deliver(&history, summary(nil), at: now + 4002).isEmpty)
        precondition(deliver(&history, summary([item(third, .needsYou, "prompt-3")]), at: now + 4003).isEmpty)
        precondition(deliver(&history, summary([item(third, .needsYou, "prompt-4")]), at: now + 4004) == [
            SmartAlert(kind: .needsYou, link: third)
        ])
    }

    private static func timestampedTransitions() {
        var history = SmartAlertHistory()
        let inFlight = summary([item(first, .working, "working")])
        precondition(history.observe(inFlight, at: now + 4, requestedAt: now).isEmpty)
        let justFinished = summary([item(first, .idle, "finished", at: now + 2)])
        precondition(deliver(&history, justFinished, at: now + 5) == [SmartAlert(kind: .completion(1), link: first)])
        precondition(deliver(&history, justFinished, at: now + 6).isEmpty)
        history = SmartAlertHistory()
        let finished = item(first, .idle, "new-completion", at: now + 7100)
        let failed = item(second, .failed, "new-failure", at: now + 7150)
        let stale = item(third, .idle, "old-completion", at: now + 500)
        let historical = item(fourth, .failed, "historical-failure", at: now - 1)
        precondition(deliver(&history, summary([historical]), at: now).isEmpty)
        let afterGap = summary([finished, failed, stale, historical])
        precondition(deliver(&history, afterGap, at: now + 7200) == [
            SmartAlert(kind: .failed, link: second), SmartAlert(kind: .completion(1), link: first)
        ])
        precondition(deliver(&history, afterGap, at: now + 7201).isEmpty)
        let backfill = item(first, .idle, "backfilled-completion", at: now + 7190)
        precondition(deliver(&history, summary([backfill]), at: now + 7202).isEmpty)
        let future = item(first, .idle, "future-completion", at: now + 7220)
        precondition(deliver(&history, summary([future]), at: now + 7203).isEmpty)

        history = SmartAlertHistory()
        precondition(deliver(&history, afterGap, at: now + 7200).isEmpty)
        precondition(deliver(&history, afterGap, at: now + 7201).isEmpty)
    }

    private static func retries() throws {
        var history = SmartAlertHistory()
        let running = summary([item(first, .working, "turn"), item(second, .working, "turn"),
                               item(third, .working, "turn"), item(fourth, .working, "turn")])
        precondition(history.observe(running, at: now).isEmpty)
        let changes = [
            item(first, .idle, "done", at: now + 1), item(second, .idle, "done", at: now + 1),
            item(third, .needsYou, "prompt"), item(fourth, .failed, "failure", at: now + 1)
        ]
        let pending = history.observe(summary(changes), at: now + 2)
        precondition(pending.map(\.alert) == [
            SmartAlert(kind: .needsYou, link: third), SmartAlert(kind: .failed, link: fourth),
            SmartAlert(kind: .completion(2), link: nil)
        ])
        // Both local successes are acknowledged while the failed group remains pending.
        history.delivered(pending[0])
        history.delivered(pending[1])
        let stored = try JSONEncoder().encode(history)
        var restored = try JSONDecoder().decode(SmartAlertHistory.self, from: stored)
        let retried = restored.observe(summary(changes), at: now + 3)
        precondition(retried.map(\.alert) == [SmartAlert(kind: .completion(2), link: nil)])
        precondition(retried[0].receipts == pending[2].receipts)
        precondition(retried[0].requestKey == pending[2].requestKey)
        let reversed = SmartAlertDelivery(alert: pending[2].alert, receipts: Array(pending[2].receipts.reversed()))
        precondition(reversed.requestKey == pending[2].requestKey)
        precondition(pending[0].requestKey.hasPrefix(SmartAlertDelivery.needsYouPrefix))
        precondition(pending[2].requestKey.hasPrefix(SmartAlertDelivery.groupPrefix))
        restored.delivered(retried[0])
        precondition(restored.observe(summary(changes), at: now + 4).isEmpty)

        var aged = try JSONDecoder().decode(SmartAlertHistory.self, from: stored)
        precondition(aged.observe(summary(changes), at: now + 3700).isEmpty)
        var viewed = try JSONDecoder().decode(SmartAlertHistory.self, from: stored)
        precondition(deliver(&viewed, summary(changes, viewing: first), at: now + 4) == [
            SmartAlert(kind: .completion(1), link: second)
        ])
        precondition(viewed.observe(summary(changes), at: now + 5).isEmpty)
        var reenabled = SmartAlertHistory()
        precondition(reenabled.observe(summary(changes), at: now + 4).isEmpty)
        precondition(reenabled.observe(summary(changes), at: now + 5).isEmpty)
    }

    private static func wireCompatibility() throws {
        let legacy = try SmartAlertSummary.decode(#"{"working":1,"needsYou":2,"completed":3,"failed":4,"available":true}"#)
        precondition(legacy.items == nil && legacy.viewing == nil)
        precondition(legacy.working == 1 && legacy.needsYou == 2 && legacy.completed == 3 && legacy.failed == 4)
        let modern = try SmartAlertSummary.decode("""
        {"working":0,"needsYou":1,"completed":0,"failed":0,
         "viewing":"\(first)","items":[{"key":"\(first)","state":"needsYou","event":"opaque-digest","at":1800000000000}]}
        """)
        precondition(modern.viewing == first && modern.items?.first?.state == .needsYou)
        precondition(modern.items?.first?.eventDate == now)
        // Controls off is the person's own setting, not an old Mac: the note says where to turn them on.
        let off = SmartAlertSummary.unavailableNote(controlsOff: true)
        precondition(off.contains("Enable controls") && !off.contains("Update Orbit"))
        let old = SmartAlertSummary.unavailableNote(controlsOff: false)
        precondition(old.hasPrefix("Update Orbit on your Mac") && !old.contains("Enable controls"))
        for bad in [
            #"{"working":-1,"needsYou":0,"completed":0,"failed":0}"#,
            #"{"working":0,"needsYou":1,"completed":0,"failed":0,"viewing":"raw-id"}"#,
            #"{"working":0,"needsYou":1,"completed":0,"failed":0,"items":[{"key":"raw-id","state":"needsYou","event":"digest"}]}"#,
            """
            {"working":0,"needsYou":1,"completed":0,"failed":0,"items":[
               {"key":"\(first)","state":"needsYou","event":"digest"},
               {"key":"\(first)","state":"needsYou","event":"other"}]}
            """
        ] {
            precondition((try? SmartAlertSummary.decode(bad)) == nil)
        }
    }
}
