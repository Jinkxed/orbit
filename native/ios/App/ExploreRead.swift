import Foundation
import Observation

@MainActor @Observable
final class ExploreRead<Value: Decodable> {
    enum State {
        case loading, legacy, locked, stale, unavailable, failed
        case ready(Value)
    }

    private(set) var state: State = .loading
    private var generation = UUID()

    func invalidate() {
        generation = UUID()
        state = .loading
    }

    func load(current: () -> Bool, read: () async throws -> ResultPage) async {
        guard current(), !Task.isCancelled else { return }
        let request = UUID()
        generation = request
        let next: State
        do {
            let page = try await read()
            switch page.status {
            case "ok":
                if let json = page.explore {
                    next = .ready(try JSONDecoder().decode(Value.self, from: Data(json.utf8)))
                } else {
                    next = .legacy
                }
            case "denied", "invalid": next = .legacy
            case "locked": next = .locked
            case "stale": next = .stale
            case "unavailable": next = .unavailable
            default: next = .failed
            }
        } catch PilotError.inactive {
            next = .unavailable
        } catch {
            next = .failed
        }
        guard !Task.isCancelled, generation == request, current() else { return }
        state = next
    }
}

struct ExplorePage<Row: Decodable>: Decodable {
    let items: [Row]
    let next: String?
    let state: String?
}

struct ExploreSearchHit: Decodable, Identifiable {
    let id: String
    let kind: String
    let title: String
    let session: String?
    let project: String?
    let folder: String?
    let state: String?
    let snippet: String?
    let anchor: String?
}

struct ExploreHistoryRow: Decodable, Identifiable {
    let id: String
    let at: Double
    let role: String
    let text: String
    let part: Bool?
    let detail: MessageDetail?
    let attachments: Int?
}

struct ExploreActivityRow: Decodable, Identifiable {
    let id: String
    let at: Double
    let title: String
    let text: String?
    let paths: [String]?
}

struct ExploreFileRow: Decodable, Identifiable {
    let id: String
    let kind: String
    let title: String
    let previewID: String?
}

struct ExplorePreview: Decodable {
    struct Content: Decodable {
        let kind: String
        let title: String
        let content: String
        let truncated: Bool?
    }

    let preview: Content
}
