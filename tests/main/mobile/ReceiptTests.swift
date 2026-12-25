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
        try await checkPins()
        print("Mobile theme, receipt, start draft, Home grouping, incremental loading and pin checks passed")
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
        func batch(_ ids: [String], digest: String? = "original", more: Bool = false, theme: String = "default") throws -> HomePage {
            let cards = ids.map { id in
                HomeCard(session: id, title: id, folder: "Orbit", section: "Working", detail: "", pinned: false,
                         group: nil, parent: id == "child" ? "parent" : nil, parentTitle: nil,
                         sideSession: id == "child", differentFolder: nil)
            }
            return try HomePage(ResultPage(status: "ok", cards: cards, projects: [], models: [], permissions: "Auto",
                                           revision: "options", more: more, boardDigest: digest, theme: MobileTheme(id: theme)))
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
