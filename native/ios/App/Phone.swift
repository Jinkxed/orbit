import Foundation

struct Request: Codable, Sendable {
    let action: String
    var orbit: Int?
    var id: String?
    var session: String?
    var text: String?
    var generation: String?
    var offset: Int?
    var trackBoard: Bool?
    var prefixLength: Int?
    var prefixDigest: String?
    var trackTranscript: Bool?
    var transcriptDigest: String?
    var project: String?
    var model: String?
    var effort: String?
    var revision: String?
    var images: [MobileAttachment]?
    var answers: [MobileChoice]?
    var confirmed: Bool?
    var completionChoice: SessionCompletionChoice?
    var pinned: Bool?
    var pinnedOnly: Bool?
    var workSection: String?
    var workTarget: String?
    var includeDone: Bool?
    var receiptID: String?
    var pendingReceipt: Bool?

    var needsAIConsent: Bool {
        ["start", "reply", "queue", "steer", "answer", "allow", "allowOnce", "workAgentRun"].contains(action)
    }

    var isControl: Bool { ["sessionSetting", "queue", "steer", "stop", "allowOnce", "denyRequest", "answer"].contains(action) }
}

struct MobileChoice: Codable, Sendable {
    var choices: [Int] = []
    var text = ""
}

struct SessionSettings: Codable, Sendable {
    struct Model: Codable, Sendable {
        let id, label: String
    }
    let generation, model: String
    let models: [Model]
    let effort: String?
    let efforts: [String]
    let fast: Bool

    var label: String {
        let name = models.first { $0.id == model }?.label ?? model
        return [name, efforts.isEmpty ? nil : effort?.capitalized ?? "Default", fast ? "Fast" : nil]
            .compactMap { $0 }.joined(separator: " · ")
    }
}

struct TurnControls: Codable, Sendable {
    let generation: String
    let queue: Bool
    let steer: Bool
    let stop: Bool
    let queued: Bool
}

struct MobilePrompt: Codable, Sendable {
    struct Question: Codable, Sendable {
        struct Option: Codable, Sendable {
            let label: String
            let description: String
        }
        let text: String
        let header: String
        let options: [Option]
        let freeText: Bool
        let multiSelect: Bool
    }

    let generation: String
    let kind: String
    var title: String?
    var details: String?
    var allow: Bool?
    var deny: Bool?
    var questions: [Question]?
}

struct MobileAttachment: Codable, Sendable {
    let mediaType: String
    let name: String
    let data: Data

    var isInlineImage: Bool {
        ["image/png", "image/jpeg", "image/gif", "image/webp"].contains(mediaType)
    }

    // These are the desktop attachment limits in src/shared/attachments.ts.
    static let countLimit = 10
    static let totalLimit = 10 * 1024 * 1024
    static let imageLimit = 5 * 1024 * 1024
    var sizeLimit: Int { isInlineImage ? Self.imageLimit : Self.totalLimit }
}

enum HomeDraftStatus: String, CaseIterable {
    case checkDelivery = "Check delivery"
    case draft = "Draft"
}

struct HomePin: Codable, Equatable, Sendable {
    let generation: String
    let pinned: Bool
    let group: String?

    func request(session: String) -> Request {
        Request(action: "pin", session: session, generation: generation, pinned: !pinned)
    }
}

enum SessionCompletionChoice: String, Codable, Sendable {
    case mark, reopen, family
}

struct SessionCompletion: Codable, Equatable, Sendable {
    struct Family: Codable, Equatable, Sendable {
        let generation: String
        let sideCount: Int
    }

    let generation: String
    let done: Bool
    let family: Family?

    var label: String { done ? "Reopen session" : "Mark session done" }

    func request(session: String, choice: SessionCompletionChoice) -> Request? {
        let token: String
        switch choice {
        case .mark where !done, .reopen where done: token = generation
        case .family:
            guard let family, family.sideCount > 0 else { return nil }
            token = family.generation
        default: return nil
        }
        return Request(action: "sessionDone", session: session, generation: token, completionChoice: choice)
    }
}

struct MobileTickets: Codable, Equatable, Sendable {
    let items: [MobileTicket]
    let total: Int
    let done: Int
    let working: Bool
}

struct MobileTicket: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let workspace: String
    let state: String?

    var destination: URL? {
        guard workspace.wholeMatch(of: /[A-Za-z0-9_-]+/) != nil,
              id.wholeMatch(of: /[A-Z][A-Z0-9]*-[0-9]+/) != nil else { return nil }
        return URL(string: "https://linear.app/\(workspace)/issue/\(id)")
    }
}

struct HomeCard: Codable, Equatable, Identifiable, Sendable {
    let session: String
    let title: String
    let folder: String
    let section: String
    let detail: String
    let pinned: Bool
    let group: String?
    let parent: String?
    let parentTitle: String?
    let sideSession: Bool?
    let differentFolder: Bool?
    var pin: HomePin?
    var completion: SessionCompletion?
    var provider: String?
    var startedByManagedAgent: Bool?
    var priorityRequest: Bool?
    var unseen: Bool?
    var workingSince: Double?
    var tickets: MobileTickets?

    var hostName: String? {
        switch provider {
        case "codex": "Codex"
        case "claude": "Claude"
        case "gemini": "Gemini"
        case "openrouter": "OpenRouter"
        default: nil
        }
    }

    var sessionMark: (asset: String, label: String)? {
        if startedByManagedAgent == true {
            return ("Vortex", hostName.map { "Managed by Orbit, \($0)" } ?? "Managed by Orbit")
        }
        guard let provider, let hostName else { return nil }
        return ("host-\(provider)", hostName)
    }

    var id: Data { Data(session.utf8) }

    func matches(_ query: String, parentTitle: String?, draftStatus: HomeDraftStatus?) -> Bool {
        [title, folder, hostName ?? "", group ?? "", parentTitle ?? "", detail, section, draftStatus?.rawValue ?? "", pinned ? "Pinned" : ""]
            .contains { $0.localizedStandardContains(query) } || tickets?.items.contains { $0.id.localizedStandardContains(query) } == true
    }

    func folderLabel(relativeTo parentFolder: String?) -> String? {
        guard !folder.isEmpty else { return nil }
        return differentFolder == true || folder != parentFolder ? folder : nil
    }
}

enum SideFilter: String, CaseIterable {
    case all, needsYou, working, recent

    // The total count is the disclosure for the whole list, including filtered rows.
    func isExpanded(_ selection: SideFilter?) -> Bool {
        self == .all ? selection != nil : selection == self
    }

    func toggled(from selection: SideFilter?) -> SideFilter? {
        isExpanded(selection) ? nil : self
    }

    func includes(_ card: HomeCard) -> Bool {
        switch self {
        case .all: true
        case .needsYou: card.section == "Needs you"
        case .working: card.section == "Working"
        case .recent: card.section == "Recent · Idle" && card.unseen == true
        }
    }
}

struct HomeStack: Identifiable {
    let id: Data
    let primary: HomeCard?
    let children: [HomeCard]
    let section: String

    // A lazy stack can reuse the old lane's card when it moves to Previous work.
    // Keep expansion keyed by family, but identify a rendered card by its lane too.
    struct Location: Hashable {
        let family: Data
        let section: String
    }
    var location: Location { Location(family: id, section: section) }

    // Updated Macs select the request before sorting pins. Older Macs send only display labels.
    var review: HomeCard? {
        guard let primary else { return nil }
        let waiting = ([primary] + children).filter { $0.section == "Needs you" }
        if waiting.contains(where: { $0.priorityRequest != nil }) {
            return waiting.first { $0.priorityRequest == true }
        }
        return waiting.first { $0.detail == "Approval" || $0.detail == "Review on Mac" }
            ?? waiting.first { $0.detail == "Question" } ?? waiting.first
    }

    func rows(_ filter: SideFilter) -> [HomeCard] {
        filter == .all ? children : children.filter(filter.includes)
    }

    func count(_ filter: SideFilter) -> Int {
        if filter == .all { return children.count }
        let n = children.count(where: filter.includes)
        // A single waiting child already has a direct Review button.
        if filter == .needsYou && n == 1, let review, review.id != primary?.id { return 0 }
        return n
    }

    func childDraftStatuses(_ status: (HomeCard) -> HomeDraftStatus?, excluding filter: SideFilter? = nil) -> [HomeDraftStatus] {
        if filter == .all { return [] }
        let present = Set(children.compactMap { filter?.includes($0) == true ? nil : status($0) })
        return HomeDraftStatus.allCases.filter(present.contains)
    }
}

struct HomeProject: Codable, Equatable, Sendable {
    let id: String
    let label: String
}

struct HomeModel: Codable, Equatable, Sendable {
    let id: String
    let label: String
    let efforts: [String]
    let effort: String
}

struct HomePage: Equatable {
    struct StartOptions: Equatable {
        let projects: [HomeProject]
        let models: [HomeModel]
        let permissions: String
        let revision: String
        let attachments: Bool
    }

    private(set) var theme: MobileTheme?
    private(set) var cards: [HomeCard]
    private(set) var startOptions: StartOptions
    let pinFilter: Bool?
    var pinnedOnly: Bool { pinFilter == true }
    private let boardDigest: String?
    private var prefixDigest: String?
    private let matchedPrefixMore: Bool?
    var prefix: (length: Int, digest: String)? {
        guard readCount > 0, let prefixDigest else { return nil }
        return (readCount, prefixDigest)
    }
    private(set) var readCount: Int
    private var more: Bool

    var nextOffset: Int? { more ? readCount : nil }

    enum ReadError: Error { case boardChanged }

    init(_ result: ResultPage, deduplicate: Bool = true) throws {
        guard result.status == "ok", let cards = result.cards, let projects = result.projects,
              let models = result.models, let permissions = result.permissions,
              let revision = result.revision else { throw PilotError.missingResponse }
        self.theme = result.theme
        if deduplicate {
            var seen = Set<Data>()
            self.cards = cards.filter { seen.insert($0.id).inserted }
        } else {
            self.cards = cards
        }
        self.startOptions = StartOptions(projects: projects, models: models, permissions: permissions,
                                         revision: revision, attachments: result.attachments == true)
        self.pinFilter = result.pinnedOnly
        self.boardDigest = result.boardDigest
        self.prefixDigest = result.prefixDigest
        self.matchedPrefixMore = result.prefixUnchanged == true ? result.prefixMore : nil
        self.readCount = cards.count
        self.more = result.more == true && !cards.isEmpty
    }

    // The first batch carries current connection options and the new board revision.
    @MainActor func restoring(_ previous: HomePage?, through count: Int? = nil,
                              progress: ((HomePage) -> Void)? = nil, read: (Int) async throws -> HomePage) async throws -> HomePage {
        guard let previous, pinFilter == previous.pinFilter else { return self }
        let target = count ?? previous.readCount
        guard readCount < target else { return self }
        let verified: HomePage
        if let matched = matchingPrefix(previous) {
            verified = matched
        } else if readCount < previous.readCount, boardDigest != nil, boardDigest == previous.boardDigest {
            verified = reusing(previous, more: previous.more)
        } else {
            verified = self
        }
        if let next = verified.nextOffset, next < target {
            return try await verified.filling(through: target, progress: progress, read: read)
        }
        return verified
    }

    private func matchingPrefix(_ previous: HomePage) -> HomePage? {
        guard pinFilter == previous.pinFilter, readCount < previous.readCount,
              let matchedPrefixMore, previous.prefix != nil else { return nil }
        return reusing(previous, more: matchedPrefixMore)
    }

    private func reusing(_ previous: HomePage, more: Bool) -> HomePage {
        var refreshed = self
        refreshed.cards = previous.cards
        refreshed.readCount = previous.readCount
        refreshed.prefixDigest = previous.prefixDigest
        refreshed.more = more
        return refreshed
    }

    @MainActor func loadingMore(read: (Int) async throws -> HomePage) async throws -> HomePage {
        guard let nextOffset else { return self }
        let batch = try await read(nextOffset)
        // An insertion or removal can shift cards across the offset. Older Macs
        // lack a digest, so verify the loaded range before declaring it complete.
        if boardDigest != batch.boardDigest || (boardDigest == nil && !batch.more) {
            let first = try await read(0)
            let verified = first.matchingPrefix(self) ?? first
            return try await verified.filling(through: nextOffset + max(1, batch.readCount), read: read)
        }
        var page = self
        var seen = Set(cards.map(Self.loadingID))
        try page.append(batch, seen: &seen)
        return page
    }

    #if COMPANION
    @MainActor static var countCardID: (() -> Void)?
    #endif

    @MainActor private static func loadingID(_ card: HomeCard) -> Data {
        #if COMPANION
        countCardID?()
        #endif
        return card.id
    }

    @MainActor private func filling(through count: Int, progress: ((HomePage) -> Void)? = nil, read: (Int) async throws -> HomePage) async throws -> HomePage {
        var page = self
        var seen = Set(cards.map(Self.loadingID))
        var finished = false
        defer { if !finished { progress?(page) } }
        while let offset = page.nextOffset, offset < count {
            // Legacy reads have no revision. Check the boundary card so a removal
            // during verification cannot silently move a match past the offset.
            var batch: HomePage
            if page.boardDigest == nil, let boundary = page.cards.last {
                batch = try await read(offset - 1)
                guard batch.cards.first?.id == boundary.id else { throw ReadError.boardChanged }
                if batch.readCount == 1 && batch.more {
                    // A large card can fill a whole response by itself.
                    batch = try await read(offset)
                } else {
                    batch.readCount -= 1
                }
            } else {
                batch = try await read(offset)
            }
            try page.append(batch, seen: &seen)
        }
        finished = true
        return page
    }

    @MainActor private mutating func append(_ batch: HomePage, seen: inout Set<Data>) throws {
        guard pinFilter == batch.pinFilter, boardDigest == batch.boardDigest else { throw ReadError.boardChanged }
        for card in batch.cards where seen.insert(Self.loadingID(card)).inserted { cards.append(card) }
        readCount += batch.readCount
        prefixDigest = batch.prefixDigest
        theme = batch.theme
        startOptions = batch.startOptions
        more = batch.more
    }

    func stacks(query: String = "", draftStatus: (HomeCard) -> HomeDraftStatus? = { _ in nil }) -> [HomeStack] {
        let byID = Dictionary(cards.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let matches = cards.compactMap { card -> (id: Data, card: HomeCard)? in
            let parentID = card.parent.map { Data($0.utf8) }
            let parentTitle = card.parentTitle ?? parentID.flatMap { byID[$0]?.title }
            guard query.isEmpty || card.matches(query, parentTitle: parentTitle, draftStatus: draftStatus(card)) else { return nil }
            return (parentID ?? card.id, card)
        }
        var families = Dictionary(grouping: matches, by: \.id)
        // The first visible member sets the lane. Siblings whose parent has
        // not loaded yet keep their family ID and show compact rows.
        return matches.compactMap { member in
            guard let family = families.removeValue(forKey: member.id) else { return nil }
            let children = family.map(\.card).filter { $0.id != member.id }
            return HomeStack(id: member.id, primary: byID[member.id], children: children, section: member.card.section)
        }
    }
}

struct ResultPage: Codable, Sendable {
    var explore: String? = nil
    let status: String
    var session: String?
    var title: String?
    var folder: String?
    var messages: [String]?
    var transcriptDigest: String?
    var messageKeys: [String]?
    var transcriptUnchanged: Bool?
    var lastMessage: String?
    var roles: [String]?
    var details: [MessageDetail?]?
    var attachments: Bool?
    var queueAttachments: Bool?
    var settings: SessionSettings?
    var blocked: String?
    var generation: String?
    var command: String?
    var controls: TurnControls?
    var prompt: MobilePrompt?
    var code: String?
    var address: String?
    var cards: [HomeCard]?
    var tickets: MobileTickets?
    var completion: SessionCompletion?
    var projects: [HomeProject]?
    var models: [HomeModel]?
    var permissions: String?
    var revision: String?
    var more: Bool?
    var boardDigest: String?
    var prefixDigest: String?
    var prefixUnchanged: Bool?
    var prefixMore: Bool?
    var pinnedOnly: Bool?
    var theme: MobileTheme?
    var tasks: [WorkTask]?
    var shifts: [WorkShift]?
    var agents: [WorkAgent]?
    var workDraft: String?
    var incomplete: Bool?
    var fastQueue: Bool?
    var receiptID: String?
    var receiptStatus: String?
}

struct WorkTask: Codable, Identifiable, Sendable {
    let id, text, generation: String
    let dueOn, session: String?
    let canDraft, linked: Bool
}

struct WorkShift: Codable, Identifiable, Sendable {
    struct Item: Codable, Identifiable, Sendable {
        let id, title, state: String
        let brief, check, session: String?
        let linked: Bool
    }
    let id, title, state, startedAt: String
    let items: [Item]
    let more: Bool
}

struct WorkAgent: Codable, Identifiable, Sendable {
    enum Activity: String, CaseIterable {
        case needsYou = "Needs you", running = "Running", ran = "Ran this week", idle = "Idle"
    }

    // A failed attempt can link to a session even when the handoff never happened.
    func activity(thisWeek: ClosedRange<Date>) -> Activity {
        // On older Macs an active turn with this header has an open provider request.
        let waiting = needsYou ?? (state == "busy" && detail == "Waiting for you")
        if state == "needsReview" || state == "unconfigured" || waiting ||
            attempts?.first?.state == "failed" || attempts?.first?.state == "interrupted" { return .needsYou }
        if state == "busy" || attempts?.first?.state == "starting" { return .running }
        if attempts?.contains(where: {
            $0.linked && ($0.state == "completed" || $0.state == "handed_off") && thisWeek.contains($0.date)
        }) == true { return .ran }
        return .idle
    }

    struct Attempt: Codable, Identifiable, Sendable {
        let id, state, trigger: String
        let at: Double
        var date: Date { Date(timeIntervalSince1970: at / 1000) }
        let session: String?
        let linked: Bool
    }
    let id, title, state: String
    let detail, project, model, session, generation: String?
    let scheduled, linked: Bool?
    let attempts: [Attempt]?
    var needsYou: Bool?

    // Older Macs also use this thread header for ordinary finished answers.
    var activityDetail: String? {
        detail == "Waiting for you" && needsYou == false ? nil : detail
    }
}

struct MessageDetail: Codable, Equatable, Sendable {
    let files: [String]?
    let images: Int?
    let markdown: [MarkdownBlock]?
}

// The wire tree comes from the same parser as the desktop thread. It contains no executable markup.
struct MarkdownBlock: Codable, Equatable, Sendable {
    let t: String
    let c: [MarkdownBlock]?
    let v: String?
    let level: Int?
    let lang: String?
    let ordered: Bool?
    let start: Int?
    let items: [[MarkdownBlock]]?
    let head: [[MarkdownBlock]]?
    let rows: [[[MarkdownBlock]]]?
    let align: [String?]?
    let summary: [MarkdownBlock]?
    let open: Bool?
    let href: String?
    let alt: String?
}

enum PilotError: Error, Equatable { case invalidAddress, oversized, missingResponse, emptyResponse, denied, inactive }

/// Local evidence that this operation did not reach stream.send.
struct MobileWriteNotAttempted: Error {
    let cause: any Error
}

protocol MobileConnection: AnyObject, Sendable {
    func send(_ request: Request, permitted: (@MainActor @Sendable () -> Bool)?) async throws -> ResultPage
    func close() async
    func isDirect() async throws -> Bool
}

/// One stream per operation. A broken stream does not imply that a write failed.
actor Phone: MobileConnection {
    let client: TailcatClient
    init(address: String, identity: Identity) throws {
        guard let addr = TailcatAddress(rawValue: address), !(try addr.parse().relayHosts.isEmpty) else { throw PilotError.invalidAddress }
        client = try TailcatClient(address: addr, identity: identity, derpMapURL: URL(string: "none"))
    }

    func close() async { await client.close() }
    func isDirect() async throws -> Bool { try await client.path().isDirect }

    static func isRecoverableReadFailure(_ error: any Error) -> Bool {
        switch error {
        case TailcatError.closed, TailcatError.timeout, TailcatError.internalError, PilotError.emptyResponse: return true
        case let partial as PartialWriteError: return isRecoverableReadFailure(partial.underlyingError)
        case let unattempted as MobileWriteNotAttempted: return isRecoverableReadFailure(unattempted.cause)
        default: return false
        }
    }

    func send(_ request: Request, permitted: (@MainActor @Sendable () -> Bool)? = nil) async throws -> ResultPage {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        let data: Data
        do { data = try encoder.encode(request) }
        catch { throw MobileWriteNotAttempted(cause: error) }
        let uploading = request.images?.isEmpty == false
        let timeout: Duration = uploading ? .seconds(90) : .seconds(10)
        let fits = uploading
            ? ["start", "reply", "queue"].contains(request.action) && data.count <= 14 * 1024 * 1024
            : (request.isControl ? data.count < 8192 : data.count <= 8192)
        guard fits else { throw PilotError.oversized }
        if let permitted, !(await permitted()) { throw PilotError.inactive }
        guard !Task.isCancelled else { throw PilotError.inactive }
        let stream = try await {
            do { return try await client.connect(port: 8642) }
            catch { throw MobileWriteNotAttempted(cause: error) }
        }()
        do {
            if let permitted, !(await permitted()) { throw PilotError.inactive }
            guard !Task.isCancelled else { throw PilotError.inactive }
            try await stream.send(data, timeout: timeout)
            try await stream.closeWrite(timeout: timeout)
            var reply = Data()
            while true {
                let bytes = try await stream.receive(timeout: timeout)
                if bytes.isEmpty { break }
                guard reply.count + bytes.count <= 65536 else { throw PilotError.missingResponse }
                reply.append(bytes)
            }
            await stream.close()
            guard !reply.isEmpty else { throw PilotError.emptyResponse }
            return try JSONDecoder().decode(ResultPage.self, from: reply)
        } catch {
            await stream.close()
            throw error
        }
    }
}
