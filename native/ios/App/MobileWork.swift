#if os(iOS)
import Foundation
import Observation

enum WorkSection: String {
    case tasks, shifts, agents
}

@MainActor @Observable final class MobileWorkState {
    static let controlsInstructions = "On your Mac, open Settings → Mobile and choose Enable Work or Enable controls."
    let draft = MobileDraft(isTask: true)
    var pending: Request?
    var notice = ""
    var revision = 0
    var outcomeUnknown = false

    func sent(_ result: ResultPage, request: Request, checking: Bool) {
        outcomeUnknown = false
        switch result.status {
        case "accepted":
            if request.action == "workTaskAdd", draft.text == request.text { draft.text = "" }
            pending = nil
            notice = switch request.action {
            case "workTaskAdd": "Task saved."
            case "workTaskDone": "Task marked done."
            default: "Run handed off on your Mac."
            }
            revision += 1
        case "stale", "failed", "invalid":
            pending = nil
            notice = result.status == "stale" ? "This changed on your Mac. Review it again." : "The Mac couldn’t complete the request."
            revision += 1
        case "missing" where checking:
            pending = nil
            notice = "The Mac has no receipt. Check your Mac before trying again."
            revision += 1
        case "locked", "denied":
            notice = Self.controlsInstructions
            revision += 1
        default:
            outcomeUnknown = true
            notice = "Delivery is unconfirmed. Check on your Mac before trying again."
        }
    }

    func reset() {
        pending = nil
        outcomeUnknown = false
        draft.text = ""
        notice = ""
        revision += 1
    }
}
#endif
