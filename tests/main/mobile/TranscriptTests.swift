import CoreGraphics
import Foundation

@main struct TranscriptTests {
    private typealias Layout = TranscriptLayout<String>

    static func main() {
        let empty = layout(count: 0, height: 600)
        precondition(!empty.showsLatest && empty.destination(from: nil) == nil)

        let first = layout(count: 1, height: 2400)
        precondition(first.showsLatest && first.destination(from: empty) == nil,
                     "The first tall message should open at its beginning")
        precondition(first.destination(from: nil) == nil, "Opening another session should use fresh scroll state")

        let several = layout(count: 3, height: 4200)
        precondition(several.destination(from: nil) == .bottom, "Open existing history at the measured bottom")
        precondition(several.destination(from: empty) == .bottom)
        precondition(several.destination(from: first) == nil, "An update must leave a reader at the first message")

        let bottom = layout(count: 3, height: 4200, offset: 3600)
        precondition(!bottom.showsLatest && bottom.destination(from: several) == nil)
        let newMessage = layout(count: 4, height: 4800, offset: 3600)
        precondition(newMessage.destination(from: bottom) == .bottom)
        precondition(newMessage.destination(from: several) == nil)
        let updatedMarkdown = layout(count: 3, height: 4600, offset: 3600, revision: "new-sequence")
        precondition(updatedMarkdown.destination(from: bottom) == .bottom)
        let expandedDetails = layout(count: 3, height: 4600, offset: 3600)
        precondition(expandedDetails.destination(from: bottom) == nil, "Opening a detail should leave it visible")
        let keyboard = layout(count: 3, height: 4200, offset: 3600, viewport: 270)
        precondition(keyboard.destination(from: bottom) == .bottom)
        let scrolledBack = layout(count: 3, height: 4200, offset: 3100)
        precondition(scrolledBack.showsLatest && scrolledBack.destination(from: bottom) == nil)
        let nearBottom = layout(count: 3, height: 4200, offset: 3570)
        precondition(!nearBottom.showsLatest && newMessage.destination(from: nearBottom) == nil,
                     "A reader who scrolled up should keep their position")

        let cleared = layout(count: 0, height: 600)
        precondition(!cleared.showsLatest && cleared.destination(from: bottom) == nil)
        precondition(first.destination(from: cleared) == nil)
        let approval = layout(count: 3, height: 4600, offset: 3600, approval: "generation-1")
        precondition(!approval.showsLatest && approval.destination(from: bottom) == .top)
        precondition(approval.destination(from: approval) == nil)
        let replacement = layout(count: 3, height: 4600, offset: 3600, approval: "generation-2")
        precondition(replacement.destination(from: approval) == .top)
        precondition(several.destination(from: approval) == .bottom)
        precondition(first.destination(from: approval) == .top)
        checkSessionSwipe()
        checkHistoryRollover()
        checkIdenticalMessageRows()
        checkReplyAfterKeyboardDismissal()
        print("Mobile transcript layout and rollover checks passed")
    }

    private static func checkReplyAfterKeyboardDismissal() {
        // The working controls can leave the scroll offset a few points short after Send.
        let sent = history((1...11).map(String.init) + ["Question"], revision: "13")
        let answered = history(Array(sent.rows.dropFirst()) + ["Answer"], revision: "14")
        let working = layout(count: 12, height: 2155, offset: 1604, viewport: 547, revision: "13")
        let idle = layout(count: 12, height: 2325, offset: 1604, viewport: 599, revision: "14")
        precondition(answered.visible(keeping: sent, whileReading: !working.atBottom) == answered,
                     "A fully visible outgoing message must not hold back the response")
        precondition(idle.destination(from: working) == .bottom, "Follow the taller reply when controls disappear")
        precondition(layout(count: 12, height: 2155, offset: 1592, viewport: 547).atBottom)
        precondition(!layout(count: 12, height: 2155, offset: 1591, viewport: 547).atBottom,
                     "Preserve reading position once message content has scrolled out of view")
    }

    private static func checkSessionSwipe() {
        let code = CGRect(x: 20, y: 80, width: 350, height: 100)
        let editor = CGRect(x: 0, y: 600, width: 390, height: 60)
        func drag(from y: CGFloat) -> SessionDrag {
            SessionDrag(start: CGPoint(x: 150, y: y), excluding: [code, editor])
        }
        let reading = drag(from: 300)
        let left = CGSize(width: -120, height: 12)
        let right = CGSize(width: 120, height: -12)
        precondition(reading.returnsToBoard(left) && reading.returnsToBoard(right))
        precondition(!reading.returnsToBoard(CGSize(width: 30, height: 0)))
        precondition(!reading.returnsToBoard(CGSize(width: -80, height: 180)))
        precondition(!reading.returnsToBoard(CGSize(width: 100, height: -75)))
        precondition(!drag(from: 100).returnsToBoard(left) && !drag(from: 625).returnsToBoard(right))
    }

    private static func checkHistoryRollover() {
        let tall = String(repeating: "Tall leading message\n", count: 200)
        let first = history([tall] + (1...11).map(String.init), revision: "101")
        let rollsOver = history((1...12).map(String.init), revision: "103")
        let latest = history((3...14).map(String.init), revision: "107")
        let reading = layout(count: 12, height: 3600, offset: 2980)
        let held = rollsOver.visible(keeping: first, whileReading: !reading.atBottom)
        precondition(held == first, "Dropping the tall leading row must leave the reader’s window intact")
        precondition(latest.visible(keeping: held, whileReading: true) == first,
                     "Polling during rollover should retain just the original window")
        precondition(latest.visible(keeping: held, whileReading: false) == latest,
                     "Approval or returning to the bottom must immediately use current history")
        precondition(latest.visible(keeping: nil, whileReading: true) == latest,
                     "A new session must start with its own history")
        let empty = history([], revision: nil)
        precondition(empty.visible(keeping: held, whileReading: true) == empty)

        let appended = history(first.rows + ["follow-up"], revision: "103")
        precondition(appended.visible(keeping: first, whileReading: true) == appended,
                     "Appending without eviction must keep the transcript live")
        let heldLayout = layout(count: 12, height: 3600, offset: 2980, hasDeferredHistory: true)
        precondition(heldLayout.showsLatest, "Latest is useful when newer rows are held even near the old bottom")
        precondition(heldLayout.destination(from: reading) == nil)
        let heldBottom = layout(count: 12, height: 3600, offset: 3000, hasDeferredHistory: true)
        precondition(heldBottom.atBottom && heldBottom.destination(from: heldLayout) == nil)
        let newLayout = layout(count: 12, height: 4100, offset: 3000)
        precondition(newLayout.destination(from: heldBottom) == .bottom,
                     "After reaching the held end, jump to the measured end of the live window")
    }

    private static func checkIdenticalMessageRows() {
        struct Row: Equatable {
            let key: String
            let text = "Same reply"
        }
        let original = TranscriptHistory(rows: (1...12).map { Row(key: String($0)) }, revision: Data("12".utf8))
        let rolling = TranscriptHistory(rows: (2...13).map { Row(key: String($0)) }, revision: Data("13".utf8))
        precondition(rolling.visible(keeping: original, whileReading: true) == original)
        precondition(rolling.visible(keeping: original, whileReading: false) == rolling)
        let before = layout(count: 12, height: 2_400, offset: 1_800, revision: "12")
        let unchanged = layout(count: 12, height: 2_400, offset: 1_800, revision: "12")
        precondition(unchanged.destination(from: before) == nil)
        let taller = layout(count: 12, height: 2_600, offset: 1_800, revision: "13")
        precondition(taller.destination(from: before) == .bottom)
    }

    private static func history(_ rows: [String], revision: String?) -> TranscriptHistory<String> {
        TranscriptHistory(rows: rows, revision: revision.map { Data($0.utf8) })
    }

    private static func layout(count: Int, height: CGFloat, offset: CGFloat = 0, viewport: CGFloat = 600,
                               approval: String? = nil, revision: String? = nil, hasDeferredHistory: Bool = false) -> Layout {
        Layout(messageCount: count, revision: revision.map { Data($0.utf8) }, approval: approval, viewportHeight: viewport,
               content: CGRect(x: 0, y: -offset, width: 390, height: height), hasDeferredHistory: hasDeferredHistory)
    }
}
