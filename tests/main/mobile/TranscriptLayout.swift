import CoreGraphics
import Foundation

struct SessionDrag {
    private let reserved: Bool

    init(start: CGPoint, excluding regions: [CGRect]) {
        reserved = regions.contains { $0.contains(start) }
    }

    func returnsToBoard(_ translation: CGSize) -> Bool {
        !reserved && abs(translation.width) >= 60 && abs(translation.width) > 2 * abs(translation.height)
    }
}

struct TranscriptHistory<Row: Equatable>: Equatable {
    let rows: [Row]
    let revision: Data?

    func visible(keeping previous: Self?, whileReading: Bool) -> Self {
        // A snapshot can drop the leading rows as it fills up. Keep one copy of
        // the window the reader saw so the same offset still shows the same rows.
        guard whileReading, let previous, !rows.isEmpty, !rows.starts(with: previous.rows) else { return self }
        return previous
    }
}

struct TranscriptLayout<Approval: Equatable>: Equatable {
    static var edgeHeight: CGFloat { 16 }
    enum Destination: Hashable { case top, bottom }

    private let messageCount: Int
    private let revision: Data?
    private let approval: Approval?
    let viewportHeight: CGFloat
    private let contentHeight: CGFloat
    let atBottom: Bool
    private let hasDeferredHistory: Bool
    private let canJump: Bool

    init(messageCount: Int, revision: Data?, approval: Approval?, viewportHeight: CGFloat, content: CGRect,
         hasDeferredHistory: Bool = false) {
        self.messageCount = messageCount
        self.revision = revision
        self.approval = approval
        self.viewportHeight = viewportHeight
        self.hasDeferredHistory = hasDeferredHistory
        contentHeight = content.height
        let distance = content.maxY - viewportHeight
        // Keyboard and composer transitions can leave a small gap. Keep following
        // while only the spacer below the last message is outside the viewport.
        atBottom = distance <= Self.edgeHeight
        canJump = distance > 44
    }

    var showsLatest: Bool { approval == nil && messageCount > 0 && (canJump || hasDeferredHistory) }

    func destination(from previous: Self?) -> Destination? {
        if approval != previous?.approval {
            if approval != nil || messageCount < 2 { return .top }
            return atBottom ? nil : .bottom
        }
        guard approval == nil, messageCount > 0, !atBottom else { return nil }
        guard let previous, previous.messageCount > 0 else {
            // Open a fresh thread at the start of its first message, even if it fills several screens.
            return messageCount > 1 ? .bottom : nil
        }
        // Use the previous position when a new page or the keyboard moves the bottom.
        // A local disclosure can also change the height while someone is reading.
        let newMessages = messageCount != previous.messageCount || revision != previous.revision
        let caughtUp = previous.hasDeferredHistory && !hasDeferredHistory
        let bottomMoved = caughtUp || viewportHeight != previous.viewportHeight || (newMessages && contentHeight != previous.contentHeight)
        if previous.atBottom && bottomMoved {
            return .bottom
        }
        return nil
    }
}
