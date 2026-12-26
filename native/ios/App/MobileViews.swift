import SwiftUI

#if os(iOS)
import AVFoundation

private struct PrimaryAction: ButtonStyle {
    @Environment(\.orbitTheme) private var theme
    @Environment(\.isEnabled) var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.headline).foregroundStyle(theme.canvas)
            .padding(.horizontal, 18).padding(.vertical, 14)
            .frame(maxWidth: .infinity, minHeight: 50)
            .background(theme.accent, in: RoundedRectangle(cornerRadius: 17))
            .opacity(!enabled ? 0.4 : configuration.isPressed ? 0.75 : 1)
    }
}

struct HomeBrowsing {
    var search = ""
    var workSection: WorkSection = .tasks
    var agentFilter: WorkAgent.Activity?
    var expandedAgents = Set<String>()
    var position: (id: Data, anchor: UnitPoint)?
    var collapsed: Set<String> = []
    var sideFilters: [Data: SideFilter] = [:]
}

private let aiSharingNotice = "Your Mac can send messages, files and project context to OpenAI, Anthropic, Google or OpenRouter and its model providers. Delegated work can reach more than one provider. Their privacy policies apply."

private struct PairingMark: View {
    let spinning: Bool
    @State private var rotated = false

    var body: some View {
        Image("Vortex").resizable().scaledToFit().frame(width: 80)
            .rotationEffect(.degrees(rotated ? 360 : 0))
            .accessibilityHidden(true)
            .onAppear {
                guard spinning else { return }
                withAnimation(.linear(duration: 2).repeatForever(autoreverses: false)) { rotated = true }
            }
    }
}

struct MobileRoot: View {
    @Environment(\.orbitTheme) private var theme
    let device: Device
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var explore: ExploreRoute?
    @Bindable private var alerts = OrbitAlerts.shared
    @State private var showingSettings = false
    @Binding var browsing: HomeBrowsing
    @Binding var colorTheme: String

    var body: some View {
        @Bindable var device = device
        VStack(spacing: 0) {
            if !device.online {
                HStack {
                    Spacer()
                    settingsButton
                }.padding(.horizontal, 14)
                pairing
            } else if device.mode == .home, device.threadID == nil, device.destination == .work || device.destination == .agents {
                MobileWorkView(device: device, section: device.destination == .agents ? .constant(.agents) : $browsing.workSection,
                               filter: $browsing.agentFilter, expanded: $browsing.expandedAgents,
                               select: selectTab, showSettings: { showingSettings = true })
                    .id(device.destination)
            } else if device.mode == .home, let home = device.home, device.destination == .home {
                // Keep the actual scroll view (including its lazy row measurements) on the stack.
                NavigationStack {
                    board(home)
                        .background(theme.canvas.ignoresSafeArea())
                        .toolbar(.hidden, for: .navigationBar)
                        .navigationDestination(isPresented: Binding(
                            get: { device.threadID != nil },
                            set: { if !$0 && device.threadID != nil { device.backToHome() } }
                        )) {
                            thread
                                .background(theme.canvas.ignoresSafeArea())
                                .toolbar(.hidden, for: .navigationBar)
                        }
                }
            } else if device.mode == .home, device.threadID == nil, let home = device.home {
                board(home)
            } else {
                thread
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .foregroundStyle(theme.primary)
        .background(theme.canvas.ignoresSafeArea())
        .tint(theme.accent)
        // Keep the animation mounted across the pop, even when the card leaves the board.
        .overlay(alignment: .top) {
            SessionDoneFeedback(count: device.completionFeedback.count).padding(.top, 8)
        }
        .onChange(of: device.completionFeedback) { _, feedback in
            if feedback.fromThread { selectTab(.home) }
        }
        .disabled(showingSettings || explore != nil || alerts.unavailable)
        .alert("Allow sharing with AI services?", isPresented: $device.showingAIConsent) {
            Button("Allow") { device.allowsAISharing = true }
            Button("Not now", role: .cancel) {}
        } message: {
            Text(aiSharingNotice + "\n\nAllow, then repeat your action to send. You can change this in Settings.")
        }
        .alert("This session is no longer available.", isPresented: $alerts.unavailable) {
            Button("OK", role: .cancel) {}
        }
        .sheet(item: $explore) { target in
            ExploreThread(device: device, route: target)
        }
        .onChange(of: phase) { _, phase in if phase != .active { explore = nil } }
        .onChange(of: device.online) { _, online in if !online { explore = nil } }
        .sheet(isPresented: $showingSettings) {
            MobileSettings(device: device, colorTheme: $colorTheme) {
                device.forget()
                browsing = HomeBrowsing()
            }
        }
    }

    private func board(_ home: HomePage) -> some View {
        Board(device: device, page: home, theme: theme, search: $browsing.search, position: $browsing.position,
              collapsed: $browsing.collapsed, sideFilters: $browsing.sideFilters,
              showHistory: { explore = $0 }, tab: device.destination, select: selectTab) {
            showingSettings = true
        }
    }

    private var thread: some View {
        VStack(spacing: 0) {
            HStack {
                if device.mode == .home {
                    Button {
                        device.backToHome()
                    } label: {
                        Label(device.destination.rawValue, systemImage: "chevron.left")
                            .lineLimit(1).frame(minHeight: 44)
                    }.disabled(device.session.busy).accessibilityIdentifier("thread.home")
                } else {
                    Text("Orbit").font(.headline)
                }
                Spacer()
                if let id = device.threadID, let page = device.session.page {
                    if let completion = page.completion {
                        ThreadCompletionButton(device: device, id: id, completion: completion,
                                               identifier: "thread.checkmark")
                            .font(.title3)
                    }
                    Button {
                        explore = ExploreRoute(session: id)
                    } label: {
                        Image(systemName: "list.bullet.rectangle")
                            .font(.title3).frame(width: 44, height: 44).contentShape(Rectangle())
                    }.buttonStyle(.plain).accessibilityLabel("Session details")
                }
                settingsButton
            }.padding(.horizontal)
            if device.session.page == nil {
                ProgressView("Opening session…").frame(maxHeight: .infinity)
            } else {
                Conversation(session: device.session, mode: device.mode, checking: device.checking) { action, target in
                    Task { await device.submit(action, shown: target) }
                }
                .modifier(SessionSwipe(back: device.backToHome))
                .id(device.threadID.map { Data($0.utf8) })
            }
        }
    }

    private func selectTab(_ tab: HomeTab) {
        guard !device.session.busy else { return }
        if device.work.pending == nil { device.work.notice = "" }
        if tab != .search { browsing.search = "" }
        if tab == .search, device.home?.pinnedOnly == true {
            Task {
                guard await device.showPinned(false) else { device.showDestination(.home); return }
                browsing.position = nil
                device.showDestination(.search)
            }
        } else {
            device.showDestination(tab)
        }
    }

    private var settingsButton: some View {
        Button { showingSettings = true } label: {
            Image(systemName: "gearshape").font(.title3)
                .frame(width: 44, height: 44).contentShape(Rectangle())
        }.buttonStyle(.plain).disabled(device.scanID != nil)
            .accessibilityLabel("Settings").accessibilityIdentifier("mobile.settings")
    }

    private var pairing: some View {
        GeometryReader { bounds in
            ScrollView {
                VStack(spacing: 20) {
                    Spacer(minLength: 30)
                    let spinning = device.connecting && device.code.isEmpty && !reduceMotion && !showingSettings
                    PairingMark(spinning: spinning).id(spinning)
                    if !device.code.isEmpty {
                        Text("Confirm on your Mac").font(.title.bold())
                        Text(verbatim: device.code).font(.system(size: 42, weight: .semibold, design: .monospaced))
                            .tracking(5).minimumScaleFactor(0.65).lineLimit(1).padding(18)
                            .background(theme.surface, in: RoundedRectangle(cornerRadius: 18))
                        Text("Enter these six digits in Orbit on your Mac, then choose Allow access.").foregroundStyle(theme.secondary)
                    } else if device.connecting {
                        Text("Connecting to your Mac…")
                            .font(.title.bold()).accessibilityAddTraits(.isHeader)
                    } else {
                        connectionOptions
                    }
                    Spacer(minLength: 50)
                }.multilineTextAlignment(.center)
                    .frame(maxWidth: 420)
                    .padding(.horizontal, 28)
                    .frame(maxWidth: .infinity, minHeight: bounds.size.height)
            }
        }
    }

    @ViewBuilder private var connectionOptions: some View {
        let test = device.credential?.mode == .pilot
        let pending = device.pendingPairing != nil
        if device.loadingFailed {
            Text("Can’t open saved connection").font(.title.bold())
        } else if pending {
            Text("Finish pairing").font(.title.bold())
            Text("If Orbit on your Mac shows **iPhone paired**, try the connection again. Otherwise, scan a new code.")
                .foregroundStyle(theme.secondary)
        } else if device.mode.isLive {
            Text("Connect to your Mac").font(.title.bold())
        } else {
            Text(test ? "Pair with Orbit Home" : "Pair with your Mac")
                .font(.title.bold()).accessibilityAddTraits(.isHeader)
            if test {
                Text("Your iPhone is paired with a test session. Scan a new code to switch to your Orbit cards.")
                    .foregroundStyle(theme.secondary)
            }
            VStack(alignment: .leading, spacing: 22) {
                pairingStep(1, "Open Orbit on your Mac", "Go to **Settings → Mobile**.")
                pairingStep(2, "Click Pair iPhone", "Review access. Click **Show QR code**.")
                pairingStep(3, "Scan with this iPhone", "Aim at the code on your Mac.")
            }
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
            .padding(18)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(theme.surface, in: RoundedRectangle(cornerRadius: 20))
            .overlay { RoundedRectangle(cornerRadius: 20).strokeBorder(theme.border) }
        }
        if !device.error.isEmpty { Text(verbatim: device.error).foregroundStyle(theme.warning) }
        if !device.startNotice.isEmpty {
            Text(verbatim: device.startNotice).foregroundStyle(theme.warning)
        }
        if device.loadingFailed {
            Button("Try again") { device.loadConnection() }.buttonStyle(PrimaryAction())
        } else if device.mode.isLive {
            Button("Reconnect") { Task { await device.reconnect() } }
                .buttonStyle(PrimaryAction()).disabled(device.navigating)
        } else {
            let scan = Button { Task { await device.scan() } } label: {
                Label("Scan QR code", systemImage: "qrcode.viewfinder")
            }.disabled(device.navigating)
            if pending {
                Button("Finish pairing") { Task { await device.resumePairing() } }
                    .buttonStyle(PrimaryAction()).disabled(device.navigating)
                scan.frame(minHeight: 44)
            } else {
                scan.buttonStyle(PrimaryAction())
            }
            if AVCaptureDevice.authorizationStatus(for: .video) == .denied,
               let url = URL(string: UIApplication.openSettingsURLString) {
                Link("Open Settings", destination: url)
            }
            if !pending && !test {
                DisclosureGroup {
                    Text("To replace the connection, choose **Revoke access** in **Settings → Mobile** on your Mac. This disconnects the paired iPhone. Then click **Pair iPhone**.")
                        .foregroundStyle(theme.secondary).padding(.top, 6)
                } label: {
                    Text("Mac says “iPhone paired”?").fontWeight(.medium).frame(minHeight: 44)
                }
                .font(.subheadline)
                .multilineTextAlignment(.leading)
            }
        }
        if test && !pending {
            Button("Reconnect to test session") { Task { await device.reconnect() } }
                .disabled(device.navigating).frame(minHeight: 44)
        }
    }

    private func pairingStep(_ number: Int, _ title: String, _ detail: LocalizedStringKey) -> some View {
        HStack(alignment: .top, spacing: 14) {
            Text(verbatim: String(number))
                .font(.subheadline.bold()).foregroundStyle(theme.accent)
                .padding(6).frame(minWidth: 30, minHeight: 30)
                .background(theme.accent.opacity(0.14), in: Circle())
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.headline)
                Text(detail).font(.subheadline).foregroundStyle(theme.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

private struct MobileSettings: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.orbitTheme) private var theme
    @Bindable private var alerts = OrbitAlerts.shared
    @State private var confirmingForget = false
    let device: Device
    @Binding var colorTheme: String
    let forget: () -> Void

    private var hasPairing: Bool { device.credential != nil || device.pendingPairing != nil }
    private var canForget: Bool { hasPairing && !(device.online ? device.session.busy : device.navigating) }

    private var connectionStatus: String {
        if device.recovering { return "Reconnecting" }
        if device.online { return device.mode == .pilot ? "Connected to test session" : "Connected to Mac" }
        if device.connecting { return "Connecting" }
        if device.loadingFailed { return "Can’t open saved connection" }
        if device.pendingPairing != nil { return "Pairing incomplete" }
        return hasPairing ? "Disconnected" : "Not paired"
    }

    var body: some View {
        @Bindable var device = device
        NavigationStack {
            Form {
                Section("Appearance") {
                    Picker("Color theme", selection: $colorTheme) {
                        Text("Follow Mac").tag("")
                        ForEach(MobileTheme.builtIns) { choice in
                            Text(verbatim: choice.label ?? choice.id).tag(choice.id)
                        }
                    }.pickerStyle(.navigationLink).accessibilityIdentifier("settings.colorTheme")
                }.listRowBackground(theme.surface)
                if device.online && device.mode == .home {
                    Section {
                        Button("Notifications & Live Activity", systemImage: "bell") { alerts.showing = true }
                            .accessibilityIdentifier("settings.updates")
                    }.listRowBackground(theme.surface)
                }
                Section {
                    Toggle("Allow sharing with AI services", isOn: $device.allowsAISharing)
                        .accessibilityIdentifier("settings.aiSharing")
                    Link("Privacy policy", destination: URL(string: "https://github.com/section4-ed/orbit/blob/main/docs/privacy.md#privacy-on-iphone")!)
                        .accessibilityIdentifier("settings.privacy")
                } header: {
                    Text("Privacy")
                } footer: {
                    Text(aiSharingNotice + " Turning this off affects future sends from this iPhone.")
                }.listRowBackground(theme.surface)
                Section("Connection") {
                    LabeledContent("Status", value: connectionStatus)
                        .foregroundStyle(theme.primary)
                        .accessibilityIdentifier("settings.connectionStatus")
                    if device.online && !device.session.route.isEmpty {
                        LabeledContent("Route", value: device.session.route).foregroundStyle(theme.primary)
                    }
                    if device.recovering {
                        Button("Reconnect") { Task { await device.reconnect() } }
                    }
                    if hasPairing {
                        Button("Forget Mac", role: .destructive) { confirmingForget = true }
                            .disabled(!canForget).accessibilityIdentifier("settings.forgetMac")
                    }
                }.listRowBackground(theme.surface)
            }
            .scrollContentBackground(.hidden)
            .background(theme.canvas)
            .sheet(isPresented: $alerts.showing) {
                AlertSettings(device: device, alerts: alerts)
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.accessibilityIdentifier("settings.done")
                }
            }
            .confirmationDialog("Forget this Mac?", isPresented: $confirmingForget, titleVisibility: .visible) {
                Button("Forget Mac", role: .destructive) {
                    guard canForget else { return }
                    forget()
                    dismiss()
                }.accessibilityIdentifier("settings.confirmForgetMac")
            } message: {
                if device.pendingStart != nil {
                    Text("This removes the connection, drafts and pending delivery check from your iPhone. Check your Mac before starting the session again. To revoke access, use Orbit on your Mac.")
                } else {
                    Text("This removes the connection and drafts from your iPhone. To revoke access, use Orbit on your Mac.")
                }
            }
        }
        .tint(theme.accent)
        .preferredColorScheme(theme.scheme)
    }
}

private struct Lane {
    let title: String
    let stacks: [HomeStack]
}

private extension Device {
    // While a conversation covers Home, its sends should not invalidate the list or start composer.
    var boardBusy: Bool { threadID != nil || session.busy }
}

private struct Board: View {
    let device: Device
    let page: HomePage
    let theme: MobileTheme
    @Binding var search: String
    @Binding var position: (id: Data, anchor: UnitPoint)?
    @Binding var collapsed: Set<String>
    @Binding var sideFilters: [Data: SideFilter]
    let showHistory: (ExploreRoute) -> Void
    let tab: HomeTab
    let select: (HomeTab) -> Void
    let showSettings: () -> Void
    @FocusState private var searching: Bool
    @FocusState private var editingStart: Bool
    @State private var nearbyOffset: Int?
    @State private var restoredPosition = false

    private var showingSearch: Bool { tab == .search }
    private var query: String { search.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var canLoadMore: Bool {
        !device.boardBusy && device.pendingStart == nil && device.session.pending == nil && !device.session.refreshNeeded
    }

    private var lanes: [Lane] {
        let stacks = page.stacks(query: query, draftStatus: device.draftStatus(for:))
        var groups = Dictionary(grouping: stacks, by: \.section)
        return stacks.compactMap { stack in
            groups.removeValue(forKey: stack.section).map { Lane(title: stack.section, stacks: $0) }
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            if showingSearch {
                searchField
            }
            if !device.homeNotice.isEmpty {
                Text(verbatim: device.homeNotice).foregroundStyle(theme.warning)
                    .padding(.horizontal, 18).padding(.vertical, 6)
                    .accessibilityIdentifier("home.notice")
            }
            ScrollViewReader { proxy in
                if query.isEmpty {
                    cards.onAppear {
                        // A pop reappears with its exact offset. Only a new board needs the fallback.
                        guard showingSearch || !restoredPosition else { return }
                        restoredPosition = true
                        if let position { proxy.scrollTo(position.id, anchor: position.anchor) }
                    }
                } else {
                    ExploreSearch(device: device, query: query, open: openSearchResult) { cards }
                        .id(Data(query.utf8))
                }
            }.id(page.pinnedOnly)
            if !searching, let draft = device.startDraft {
                StartComposer(device: device, draft: draft, editing: $editingStart)
                    .id(ObjectIdentifier(draft))
                    .layoutPriority(1)
            }
            if !searching && !editingStart {
                HomeNavigation(tab: tab, select: { next in
                    if next == .search && showingSearch { searching = true }
                    else { select(next) }
                }, showSettings: showSettings, pinFilter: pinFilter)
                .disabled(device.boardBusy)
            }
        }
        .onChange(of: page, initial: true) { _, page in
            // A lane may be collapsed or off screen when its last match disappears.
            guard !page.pinnedOnly, !sideFilters.isEmpty else { return }
            let stacks = Dictionary(uniqueKeysWithValues: page.stacks().map { ($0.id, $0) })
            sideFilters = sideFilters.filter { id, filter in
                guard let stack = stacks[id], stack.primary != nil else { return false }
                return stack.count(filter) > 0
            }
        }
    }

    private var cards: some View {
        let offset = page.nextOffset
        let canCollapse = query.isEmpty && !page.pinnedOnly
        let autoLoad = canLoadMore && !device.homeLoadFailed && (!query.isEmpty || nearbyOffset == offset)
            ? offset : nil
        return ScrollView {
            LazyVStack(spacing: 9) {
                let groups = lanes
                if groups.isEmpty && offset == nil {
                    ContentUnavailableView {
                        Label(page.pinnedOnly ? "No pinned sessions" : query.isEmpty ? "No open sessions" : "No matches",
                              systemImage: page.pinnedOnly ? "pin" : query.isEmpty ? "rectangle.stack" : "magnifyingglass")
                    } description: {
                        if page.pinnedOnly {
                            Text("Pin a session on your Mac, or enable interactive controls to pin from Home.")
                        } else {
                            Text(query.isEmpty ? "Start a session here or open a single-folder Auto session on your Mac." :
                                 "Try another name or project.")
                        }
                    }
                }
                ForEach(groups, id: \.title) { lane in
                    let hidden = canCollapse && collapsed.contains(lane.title)
                    let style = homeLaneStyle(lane.title, theme: theme)
                    let header = HStack(spacing: 8) {
                        Image(systemName: style.symbol).foregroundStyle(style.tint)
                        Text(verbatim: lane.title).font(.headline).foregroundStyle(theme.primary)
                        Text(String(lane.stacks.count)).foregroundStyle(theme.secondary).monospacedDigit()
                        Spacer()
                        if canCollapse {
                            Image(systemName: hidden ? "chevron.right" : "chevron.down").font(.caption.bold()).foregroundStyle(theme.secondary)
                        }
                    }.frame(minHeight: 44).contentShape(Rectangle()).accessibilityAddTraits(.isHeader)
                    if canCollapse {
                        Button {
                            if hidden { collapsed.remove(lane.title) } else { collapsed.insert(lane.title) }
                        } label: { header }
                        .buttonStyle(.plain).accessibilityValue(hidden ? "Collapsed" : "Expanded")
                    } else {
                        header
                    }
                    if !hidden {
                        ForEach(lane.stacks, id: \.location) { stack in
                            familyCard(stack).id(stack.id)
                                // Starting a new session or locking the phone also removes the board.
                                .onGeometryChange(for: UnitPoint?.self, of: Self.homeAnchor) { anchor in
                                    if let anchor { position = (stack.id, anchor) }
                                }
                        }
                    }
                }
                if let offset { loadMoreFooter(at: offset).id(offset) }
            }.padding(.horizontal, 18).padding(.bottom, 14)
        }
        .scrollDismissesKeyboard(.interactively)
        .refreshable { await device.update() }
        .task(id: autoLoad) {
            if let autoLoad { await device.loadMoreHome(at: autoLoad) }
        }
        .clipped()
    }

    // A family can span several screens. Remember the visible part in roughly
    // one-row steps so scrolling does not update the binding on every pixel.
    nonisolated private static func homeAnchor(_ geometry: GeometryProxy) -> UnitPoint? {
        let scroll = NamedCoordinateSpace.scrollView(axis: .vertical)
        guard let viewport = geometry.bounds(of: scroll) else { return nil }
        let frame = geometry.frame(in: scroll)
        guard frame.minY <= viewport.height / 2, frame.maxY > viewport.height / 2 else { return nil }
        let overflow = frame.height - viewport.height
        guard overflow > 0 else { return .center }
        let offset = (-frame.minY / 60).rounded() * 60
        return UnitPoint(x: 0.5, y: min(1, max(0, offset / overflow)))
    }

    private func loadMoreFooter(at offset: Int) -> some View {
        VStack(spacing: 4) {
            Color.clear.frame(height: 1).accessibilityHidden(true)
            if device.homeLoadFailed {
                Button("Retry loading sessions", systemImage: "arrow.clockwise") {
                    Task { await device.loadMoreHome(at: offset, retry: true) }
                }.frame(minHeight: 44).disabled(!canLoadMore || device.loadingMoreHome)
                    .accessibilityIdentifier("home.retryLoading")
            } else if canLoadMore && !query.isEmpty {
                ProgressView("Searching sessions…").accessibilityIdentifier("home.loadingMore")
            } else if device.loadingMoreHome {
                ProgressView("Loading sessions…").accessibilityIdentifier("home.loadingMore")
            }
        }
        .onGeometryChange(for: Bool.self) { geometry in
            let scroll = NamedCoordinateSpace.scrollView(axis: .vertical)
            guard let viewport = geometry.bounds(of: scroll) else { return false }
            return geometry.frame(in: scroll).minY <= viewport.height + 140
        } action: { nearBottom in
            if nearBottom { nearbyOffset = offset }
            else if nearbyOffset == offset { nearbyOffset = nil }
        }
        .onDisappear { if nearbyOffset == offset { nearbyOffset = nil } }
    }

    private func familyCard(_ stack: HomeStack) -> some View {
        let interactive = stack.primary != nil && query.isEmpty && !page.pinnedOnly
        let selected = interactive ? $sideFilters[stack.id] : .constant(.all)
        return HomeDraftBadges(device: device, stack: stack) { badges in
            HomeFamilyCard(stack: stack, theme: theme, selection: selected, showToggle: interactive,
                           openDisabled: device.boardBusy || device.pendingStart != nil,
                           draftStatus: { badges[$0.id] }, open: { card in
                if position?.id != stack.id { position = (stack.id, .center) }
                Task { await device.openThread(card.session) }
            }, setPin: { card in
                Task { await device.setPin(card) }
            }, setCompletion: { card, completion, choice in
                Task { await device.setSessionCompletion(completion, choice: choice, id: card.session, fromThread: false) }
            })
        }
    }

    private func openSearchResult(_ id: String, anchor: String?, current: @escaping () -> Bool) {
        let submitted = Data(query.utf8)
        Task {
            let valid = { !Task.isCancelled && Data(query.utf8) == submitted && current() }
            guard valid() else { return }
            await device.openThread(id, fromSearch: true, current: valid)
            if valid(), let anchor, device.threadID.map({ Data($0.utf8) }) == Data(id.utf8), device.session.page != nil {
                showHistory(ExploreRoute(session: id, anchor: anchor))
            }
        }
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(theme.secondary).accessibilityHidden(true)
            TextField("Search sessions, projects, messages", text: $search)
                .foregroundStyle(theme.primary)
                .focused($searching).autocorrectionDisabled().textInputAutocapitalization(.never)
                .submitLabel(.search).onSubmit { searching = false }
                .onAppear { if search.isEmpty { searching = true } }
                .accessibilityIdentifier("home.searchField")
            Button(action: closeSearch) {
                Image(systemName: "xmark.circle.fill").frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }.accessibilityLabel("Close search").accessibilityIdentifier("home.closeSearch")
        }.padding(.leading, 12).frame(minHeight: 44)
            .background(theme.surface, in: RoundedRectangle(cornerRadius: 14))
            .buttonStyle(.plain).padding(.horizontal, 14)
    }

    private func closeSearch() {
        searching = false
        search = ""
        select(.home)
    }

    private var pinFilter: Binding<Bool>? {
        guard !showingSearch, page.pinFilter != nil else { return nil }
        return Binding(get: { page.pinnedOnly }, set: selectPins)
    }

    private func selectPins(_ pinnedOnly: Bool) {
        guard page.pinnedOnly != pinnedOnly else { return }
        Task {
            if await device.showPinned(pinnedOnly) { position = nil }
        }
    }
}

// Keep each visible family's height while a conversation covers the list.
// Reading the live drafts here would redraw hidden cards on delivery updates.
private struct HomeDraftBadges<Content: View>: View {
    let device: Device
    let stack: HomeStack
    let content: ([Data: HomeDraftStatus]) -> Content
    @State private var displayed: [Data: HomeDraftStatus] = [:]

    private var current: [Data: HomeDraftStatus]? {
        guard device.threadID == nil else { return nil }
        var badges: [Data: HomeDraftStatus] = [:]
        if let primary = stack.primary, let status = device.draftStatus(for: primary) { badges[primary.id] = status }
        for child in stack.children {
            if let status = device.draftStatus(for: child) { badges[child.id] = status }
        }
        return badges
    }

    var body: some View {
        let badges = current
        content(badges ?? displayed)
            .onChange(of: badges, initial: true) { _, badges in
                if let badges, badges != displayed { displayed = badges }
            }
    }
}

struct HomeNavigation: View {
    @Environment(\.orbitTheme) private var theme
    @Environment(\.dynamicTypeSize) private var type
    let tab: HomeTab
    let select: (HomeTab) -> Void
    let showSettings: () -> Void
    var pinFilter: Binding<Bool>?

    var body: some View {
        HStack(spacing: 4) {
            if let pinFilter, pinFilter.wrappedValue {
                navigationButton("Pinned", symbol: "pin.fill", id: "home.nav.home", selected: true) {
                    pinFilter.wrappedValue = false
                }.accessibilityHint("Show all sessions")
            } else {
                tabButton(.home, symbol: tab == .home ? "house.fill" : "house")
                    .contextMenu {
                        if let pinFilter {
                            Button("Show pinned sessions", systemImage: "pin") { pinFilter.wrappedValue = true }
                        }
                    }
            }
            tabButton(.agents, symbol: "cpu")
            tabButton(.search, symbol: "magnifyingglass")
            tabButton(.work, symbol: tab == .work ? "tray.fill" : "tray")
            navigationButton("Settings", symbol: "gearshape", id: "mobile.settings", action: showSettings)
        }.frame(maxWidth: type.isAccessibilitySize ? .infinity : 330)
            .padding(.horizontal, 14).padding(.bottom, 4)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity)
            .background(theme.footer)
    }

    private func tabButton(_ item: HomeTab, symbol: String) -> some View {
        navigationButton(item.rawValue, symbol: symbol, id: "home.nav.\(item.rawValue.lowercased())",
                         selected: tab == item) { select(item) }
    }

    private func navigationButton(_ title: String, symbol: String, id: String, selected: Bool = false,
                                  action: @escaping () -> Void) -> some View {
        Button(action: action) {
            let label = theme.footerLabel(selected: selected)
            VStack(spacing: 2) {
                Image(systemName: symbol).font(.body.weight(.semibold))
                    .foregroundStyle(selected ? theme.primary : label)
                    .padding(.horizontal, 12).padding(.vertical, 4)
                    .background(selected ? theme.surface : .clear, in: Capsule())
                    .overlay { if selected { Capsule().strokeBorder(theme.border) } }
                    .accessibilityHidden(true)
                Text(title).font(.caption).lineLimit(1).minimumScaleFactor(0.75)
                    .dynamicTypeSize(...DynamicTypeSize.accessibility1)
            }.foregroundStyle(label)
                .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityLabel(title).accessibilityIdentifier(id)
            .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

private struct StartComposer: View {
    @Environment(\.orbitTheme) private var theme
    @Environment(\.dynamicTypeSize) private var type
    let device: Device
    let draft: StartDraft
    @FocusState.Binding var editing: Bool
    @State private var reviewingTarget = false
    @State private var projectsOpen = false
    @State private var projectSearch = ""
    @State private var confirmingDiscard = false

    private var needsTarget: Bool {
        draft.message.hasContent || draft.message.loading || !draft.hasApprovedSelection ||
            device.pendingStart != nil || !device.startNotice.isEmpty
    }

    var body: some View {
        let revision = draft.choices.revision
        let locked = device.boardBusy || device.pendingStart != nil
        VStack(alignment: .leading, spacing: 4) {
            if needsTarget || editing || reviewingTarget {
                // Keep dismissal reachable when the expanded editor leaves one row for options.
                HStack(alignment: .bottom, spacing: 4) {
                    ViewThatFits(in: .vertical) {
                        details.fixedSize(horizontal: false, vertical: true)
                        ScrollView { details }
                            .frame(minHeight: 44)
                            .scrollDismissesKeyboard(.never)
                    }
                    if editing || (reviewingTarget && !needsTarget) {
                        Button {
                            editing = false
                            reviewingTarget = false
                        } label: {
                            Image(systemName: "chevron.down").frame(width: 44, height: 44).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(editing ? "Dismiss keyboard" : "Close start options")
                    }
                }
            }
            MessageComposer(draft: draft.message, prompt: "Start a session", sendLabel: "Start session",
                            editing: $editing, locked: locked, supportsAttachments: draft.choices.attachments,
                            macTakesAttachments: draft.choices.attachments,
                            sendAllowed: draft.hasApprovedSelection, hasKeyboardDismiss: true) {
                Task { await device.startSession(draft, revision: revision, retryID: nil) }
            }
            .layoutPriority(1)
        }
        .padding(.horizontal, PromptLayout.margin).padding(.top, 8)
        .onChange(of: editing) { _, focused in
            // Native menus and sheets can take focus during target review.
            if focused { reviewingTarget = true }
        }
        .disabled(projectsOpen || confirmingDiscard)
        .sheet(isPresented: $projectsOpen) { projectPicker }
        .confirmationDialog("Discard this draft?", isPresented: $confirmingDiscard, titleVisibility: .visible) {
            Button("Discard draft", role: .destructive) { device.discardDraft(draft) }
                .accessibilityIdentifier("home.confirmDiscardDraft")
        }
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: 4) {
            targetDetails
            if !device.startNotice.isEmpty {
                Text(verbatim: device.startNotice).font(.footnote).foregroundStyle(theme.warning)
            }
            if device.pendingStart != nil {
                recovery
            } else if device.starting {
                ProgressView("Preparing to start…").font(.footnote)
            } else if !draft.hasApprovedSelection {
                Text(draft.choices.projects.isEmpty || draft.choices.models.isEmpty
                     ? "No projects or models available. Check Orbit on your Mac."
                     : "Review the project, model and effort before starting.")
                    .font(.footnote).foregroundStyle(theme.warning)
            }
        }
    }

    private var targetDetails: some View {
        let pending = device.pendingStart
        return VStack(alignment: .leading, spacing: 4) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 16) {
                    projectTarget(pending)
                    modelAndEffort(pending)
                }
                    .fixedSize(horizontal: true, vertical: false)
                // Give a long project path the full row before wrapping its components.
                VStack(alignment: .leading, spacing: 0) {
                    projectTarget(pending)
                    let layout = type.isAccessibilitySize
                        ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
                        : AnyLayout(HStackLayout(alignment: .top, spacing: 12))
                    layout { modelAndEffort(pending) }
                }
            }
            .disabled(device.boardBusy && pending == nil)
            HStack(spacing: 4) {
                Label {
                    Text(verbatim: pending?.permissions ?? draft.choices.permissions)
                        .fixedSize(horizontal: false, vertical: true)
                } icon: {
                    Image(systemName: "shield.lefthalf.filled")
                }
                .font(.caption).foregroundStyle(theme.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                if pending == nil && draft.message.hasContent {
                    Button(role: .destructive) { confirmingDiscard = true } label: {
                        Image(systemName: "trash").frame(width: 44, height: 44).contentShape(Rectangle())
                    }.buttonStyle(.plain).foregroundStyle(theme.secondary)
                        .accessibilityLabel("Discard draft").accessibilityIdentifier("home.discardDraft")
                        .disabled(device.boardBusy)
                }
            }
        }
    }

    @ViewBuilder private func projectTarget(_ pending: StartSubmission?) -> some View {
        if let pending {
            targetLabel("Project", symbol: "folder", value: pending.project)
        } else {
            projectControl
        }
    }

    @ViewBuilder private func modelAndEffort(_ pending: StartSubmission?) -> some View {
        if let pending {
            targetLabel("Model", symbol: "cpu", value: pending.model)
            targetLabel("Effort", symbol: "gauge.with.dots.needle.50percent", value: effortName(pending.effort))
        } else {
            modelControl
            effortControl
        }
    }

    private func targetLabel(_ name: String, symbol: String, value: String) -> some View {
        Label {
            Text(verbatim: value)
                .lineLimit(nil)
                .fixedSize(horizontal: false, vertical: true)
        } icon: {
            Image(systemName: symbol)
        }
        .font(.subheadline).foregroundStyle(theme.secondary)
        .frame(minHeight: 44)
        .accessibilityLabel(name).accessibilityValue(value)
    }

    private var projectControl: some View {
        Button {
            reviewingTarget = true
            editing = false
            projectSearch = ""
            projectsOpen = true
        } label: {
            option("Project", symbol: "folder", value: draft.selectedProject?.label, fallback: "Choose project")
        }.disabled(draft.choices.projects.isEmpty)
    }

    private var modelControl: some View {
        Menu {
            Picker("Model", selection: Binding(get: { draft.model }, set: {
                reviewingTarget = true
                draft.selectModel($0)
            })) {
                if draft.model == nil { Text("Select a model").tag(nil as String?) }
                ForEach(draft.choices.models, id: \.id) { model in
                    Text(verbatim: model.label).tag(Optional(model.id))
                }
            }
        } label: {
            option("Model", symbol: "cpu", value: draft.selectedModel?.label, fallback: "Choose model")
        }.disabled(draft.choices.models.isEmpty)
    }

    @ViewBuilder private var effortControl: some View {
        if let model = draft.selectedModel {
            if model.efforts.isEmpty, let effort = draft.effort {
                targetLabel("Effort", symbol: "gauge.with.dots.needle.50percent", value: effortName(effort))
            } else {
                let efforts = model.efforts.contains(model.effort) ? model.efforts : [model.effort] + model.efforts
                Menu {
                    Picker("Effort", selection: Binding(get: { draft.effort }, set: {
                        reviewingTarget = true
                        draft.selectEffort($0)
                    })) {
                        if draft.effort == nil { Text("Select an effort").tag(nil as String?) }
                        ForEach(efforts, id: \.self) { effort in
                            Text(verbatim: effortName(effort)).tag(Optional(effort))
                        }
                    }
                } label: {
                    option("Effort", symbol: "gauge.with.dots.needle.50percent",
                           value: draft.effort.map(effortName), fallback: "Choose effort")
                }
            }
        } else {
            targetLabel("Effort", symbol: "gauge.with.dots.needle.50percent", value: "Effort unavailable")
        }
    }

    private var projectPicker: some View {
        NavigationStack {
            let results = draft.choices.projects.filter {
                projectSearch.isEmpty || $0.label.localizedStandardContains(projectSearch)
            }
            List(results, id: \.id) { project in
                Button {
                    draft.selectProject(project.id)
                    projectsOpen = false
                } label: {
                    HStack {
                        Text(verbatim: project.label).fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .foregroundStyle(theme.primary)
                        if project.id == draft.project { Image(systemName: "checkmark").foregroundStyle(theme.accent) }
                    }.frame(minHeight: 44).contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityAddTraits(project.id == draft.project ? .isSelected : [])
                    .listRowBackground(theme.surface)
            }
            .scrollContentBackground(.hidden)
            .background(theme.canvas)
            .overlay {
                if results.isEmpty {
                    ContentUnavailableView.search(text: projectSearch).foregroundStyle(theme.primary)
                }
            }
            .searchable(text: $projectSearch, prompt: "Search projects")
            .navigationTitle("Project").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Cancel") { projectsOpen = false } }
        }
        .tint(theme.accent)
        .preferredColorScheme(theme.scheme)
        .presentationDetents([.medium, .large])
    }

    private func effortName(_ value: String) -> String { value.isEmpty ? "Default" : value.capitalized }

    private func option(_ name: String, symbol: String, value: String?, fallback: String) -> some View {
        HStack(spacing: 5) {
            Image(systemName: symbol).accessibilityHidden(true)
            Text(verbatim: value ?? fallback)
                .lineLimit(nil)
                .fixedSize(horizontal: false, vertical: true)
                .multilineTextAlignment(.leading)
            Image(systemName: "chevron.down").font(.caption2.weight(.semibold)).accessibilityHidden(true)
        }
        .font(.subheadline).foregroundStyle(theme.accent)
        .frame(minHeight: 44).contentShape(Rectangle())
        .accessibilityLabel(name).accessibilityValue(value ?? "Choose")
    }

    @ViewBuilder private var recovery: some View {
        if device.boardBusy {
            ProgressView("Contacting Mac…").font(.footnote)
        } else {
            recoveryButton("Check delivery") { Task { await device.checkStartDelivery() } }
                .disabled(device.checking)
            if device.startDelivery == .unknown {
                recoveryButton("I checked the Mac. Edit draft") { device.resumeStartEditing() }
            } else if device.startDelivery == .missing {
                if device.canRetryStart, let id = device.pendingStart?.request.id {
                    let revision = draft.choices.revision
                    recoveryButton("Retry same request") {
                        Task { await device.startSession(draft, revision: revision, retryID: id) }
                    }
                } else {
                    Text("Edit the draft to review the Mac’s current options.").font(.footnote).foregroundStyle(theme.warning)
                }
                recoveryButton("Edit draft") { device.resumeStartEditing() }
            }
        }
    }

    private func recoveryButton(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title).font(.subheadline.weight(.semibold))
                .frame(minHeight: 44).contentShape(Rectangle())
        }.buttonStyle(.plain).foregroundStyle(theme.accent)
    }
}

#endif

private func homeLaneStyle(_ section: String, theme: MobileTheme) -> (symbol: String, tint: Color) {
    switch section {
    case "Needs you": ("exclamationmark.triangle", theme.needsYou)
    case "Working": ("circle.dotted", theme.working)
    case "Recent · Idle": ("dot.circle", theme.recent)
    default: ("clock", theme.ready)
    }
}

private struct SessionMark: View {
    let card: HomeCard
    @ScaledMetric(relativeTo: .caption) private var size = 15.0

    var body: some View {
        if let mark = card.sessionMark {
            Image(mark.asset).resizable().scaledToFit()
                .frame(width: size, height: size)
                .accessibilityLabel(Text(verbatim: mark.label))
        }
    }
}

struct TicketBadge: View {
    let tickets: MobileTickets
    let theme: MobileTheme

    var body: some View {
        if tickets.total == 1, let ticket = tickets.items.first, let url = ticket.destination {
            Link(destination: url) {
                face(ticket.id, symbol: symbol(ticket), tint: tint(ticket.state), canceled: ticket.state == "canceled")
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Open \(ticket.id) in Linear")
            .accessibilityValue(ticket.state ?? "")
            .accessibilityIdentifier("linear.ticket")
        } else if tickets.total > 1 {
            let done = tickets.done
            let color = done == tickets.total ? theme.recent : tickets.working ? theme.working : theme.secondary
            Menu {
                ForEach(tickets.items) { ticket in
                    if let url = ticket.destination {
                        Link(destination: url) { Label(ticket.id, systemImage: symbol(ticket)) }
                    }
                }
                if tickets.total > tickets.items.count {
                    Text("\(tickets.total - tickets.items.count) more on Mac")
                }
            } label: {
                face("\(done)/\(tickets.total)", symbol: "square.stack", tint: color)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Linear tickets, \(done) of \(tickets.total) done")
        }
    }

    private func symbol(_ ticket: MobileTicket) -> String {
        switch ticket.state {
        case "started": "circle.lefthalf.filled"
        case "completed": "checkmark.circle"
        case "canceled": "xmark.circle"
        case "backlog": "circle.dashed"
        default: "circle"
        }
    }

    private func tint(_ state: String?) -> Color {
        switch state {
        case "started": theme.working
        case "completed": theme.recent
        default: theme.secondary
        }
    }

    private func face(_ text: String, symbol: String, tint: Color, canceled: Bool = false) -> some View {
        HStack(spacing: 5) {
            Image(systemName: symbol).foregroundStyle(tint)
            Text(verbatim: text).strikethrough(canceled).foregroundStyle(theme.primary)
            Image(systemName: tickets.total == 1 ? "arrow.up.right" : "chevron.down")
                .font(.caption2).foregroundStyle(theme.secondary)
        }
        .font(.caption.weight(.semibold))
        .padding(.horizontal, 9).padding(.vertical, 5)
        .background(theme.tinted(tint), in: Capsule())
        .overlay(Capsule().stroke(theme.border))
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }
}

struct HomeFamilyCard: View {
    let stack: HomeStack
    let theme: MobileTheme
    @Binding var selection: SideFilter?
    let showToggle: Bool
    let openDisabled: Bool
    let draftStatus: (HomeCard) -> HomeDraftStatus?
    let open: (HomeCard) -> Void
    @Environment(\.dynamicTypeSize) private var type
    var setPin: ((HomeCard) -> Void)? = nil
    var setCompletion: ((HomeCard, SessionCompletion, SessionCompletionChoice) -> Void)? = nil
    @Environment(\.displayScale) private var displayScale
    @ScaledMetric(relativeTo: .subheadline) private var iconWidth = 18.0

    private struct Appearance: Hashable {
        let location: HomeStack.Location
        let theme: MobileTheme
    }

    var body: some View {
        VStack(spacing: 0) {
            if let primary = stack.primary {
                let hasSides = !stack.children.isEmpty && showToggle
                if primary.sideSession == true {
                    sideSession(primary, parentFolder: nil, showSideSessionLabel: true)
                    if hasSides { countsRow.padding(.horizontal, 14) }
                } else {
                    header(primary)
                    footer(primary, hasSides: hasSides)
                }
                if hasSides {
                    let drafts = stack.childDraftStatuses(draftStatus, excluding: selection)
                    if !drafts.isEmpty {
                        Text(verbatim: drafts.map(\.rawValue).joined(separator: " · "))
                            .font(.caption).foregroundStyle(theme.accent)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 14).padding(.bottom, 8)
                    }
                    if let request = stack.review, request.id != primary.id {
                        separator.padding(.horizontal, 14)
                        reviewButton(request)
                        if selection?.includes(request) != true { sideTickets(request) }
                    }
                }
            } else {
                missingParentHeader
            }
            if let selection {
                ForEach(stack.rows(selection)) { child in
                    separator.padding(.leading, 22).padding(.trailing, 14)
                    sideSession(child, parentFolder: stack.primary?.folder, showSideSessionLabel: false)
                }
            }
        }
        .background(theme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 15))
        .overlay(RoundedRectangle(cornerRadius: 15).stroke(theme.border).allowsHitTesting(false))
        // Refresh the rendered family together when its palette or lane changes.
        // The board's outer stack ID still anchors scrolling and expansion.
        .id(Appearance(location: stack.location, theme: theme))
    }

    private var separator: some View {
        Rectangle().fill(theme.border).frame(height: 1 / displayScale)
    }

    private var missingParentHeader: some View {
        let child = stack.children.first
        let title = child?.parentTitle ?? ""
        return Label {
            VStack(alignment: .leading, spacing: 3) {
                Text(stack.children.count == 1 ? "Side session" : "Side sessions").fontWeight(.semibold)
                if !title.isEmpty { Text(verbatim: title) }
                // Older phones use the first 80 UTF-16 units of the parent title as the group.
                if let group = child?.group, !group.isEmpty, group != title,
                   !(group.utf16.count >= 79 && title.utf16.starts(with: group.utf16)) {
                    Text(verbatim: group)
                }
            }
        } icon: { Image(systemName: "square.stack") }
        .font(.caption).foregroundStyle(theme.secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 14).padding(.top, 9).padding(.bottom, 3)
        .accessibilityAddTraits(.isHeader)
    }

    private var countsLine: some View {
        HStack(spacing: 2) { buttons }.fixedSize(horizontal: true, vertical: false)
    }

    private var countsRow: some View {
        ViewThatFits(in: .horizontal) {
            countsLine
            VStack(alignment: .trailing, spacing: 0) { buttons }
        }.frame(maxWidth: .infinity, alignment: .trailing)
    }

    @ViewBuilder private var buttons: some View {
        ForEach(SideFilter.allCases, id: \.self) { filter in
            let n = stack.count(filter)
            if n > 0 {
                countButton(filter, n)
            }
        }
    }

    private func countButton(_ filter: SideFilter, _ count: Int) -> some View {
        let selected = selection == filter
        let expanded = filter.isExpanded(selection)
        let (icon, color, suffix): (String, Color, String) = switch filter {
        case .all: ("square.stack", theme.primary, "")
        case .needsYou: ("exclamationmark.triangle", theme.needsYou, " awaiting you")
        case .working: ("circle.dotted", theme.working, " working")
        case .recent: ("circle.fill", theme.recent, " with new output")
        }
        let label = (count == 1 ? "1 side session" : "\(count) side sessions") + suffix
        return Button {
            selection = filter.toggled(from: selection)
        } label: {
            HStack(spacing: 5) {
                Image(systemName: icon).font(filter == .recent ? .caption2 : .subheadline)
                Text("\(count)").font(.subheadline.weight(selected && filter != .all ? .heavy : .semibold)).monospacedDigit()
                if filter == .all {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.caption.bold()).foregroundStyle(theme.secondary)
                }
            }
            .foregroundStyle(color).padding(.horizontal, 5)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: label))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityValue(expanded ? "Expanded" : "Collapsed")
        .accessibilityIdentifier("home.sides.\(filter.rawValue)")
    }

    private func reviewButton(_ child: HomeCard) -> some View {
        Button { open(child) } label: {
            HStack(spacing: 9) {
                Image(systemName: "arrow.turn.down.right").foregroundStyle(theme.secondary).frame(width: iconWidth)
                sessionLayout {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: child.title).font(.subheadline.weight(.medium))
                            .lineLimit(type.isAccessibilitySize ? nil : 2)
                        if !child.detail.isEmpty {
                            Text(verbatim: child.detail).font(.caption).foregroundStyle(theme.secondary)
                        }
                    }.frame(maxWidth: .infinity, alignment: .leading)
                    HStack(spacing: 4) {
                        Text(child.detail == "Review on Mac" ? "View" : "Review")
                        Image(systemName: "arrow.right")
                    }.font(.subheadline.weight(.semibold)).foregroundStyle(theme.needsYou)
                        .padding(.leading, 8)
                }
            }
            .foregroundStyle(theme.primary).padding(.vertical, 7).padding(.horizontal, 14)
            .frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain).disabled(openDisabled)
        .accessibilityIdentifier("home.review")
    }

    // At accessibility sizes, keep the full title width and move actions below it.
    private var sessionLayout: AnyLayout {
        type.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 0))
            : AnyLayout(HStackLayout(spacing: 0))
    }

    private func sessionActions(_ card: HomeCard) -> some View {
        HStack(spacing: 0) {
            pinControl(card)
            completionControl(card)
        }
    }

    @ViewBuilder private func sideSession(_ card: HomeCard, parentFolder: String?, showSideSessionLabel: Bool) -> some View {
        sessionLayout {
            Button {
                open(card)
            } label: {
                ChildRow(theme: theme, card: card, status: draftStatus(card), parentFolder: parentFolder,
                         showSideSessionLabel: showSideSessionLabel)
                    .contentShape(Rectangle()).accessibilityElement(children: .combine)
            }.buttonStyle(.plain).disabled(openDisabled)
            sessionActions(card)
        }
        sideTickets(card)
    }

    private func sideTickets(_ card: HomeCard) -> some View {
        ticket(card).frame(maxWidth: .infinity, alignment: .trailing).padding(.horizontal, 14)
    }

    @ViewBuilder private func pinControl(_ card: HomeCard) -> some View {
        if let pin = card.pin, let setPin {
            let action = pin.pinned ? "Unpin" : "Pin"
            let symbol = pin.pinned ? "pin.fill" : "pin"
            let title = pin.group.map { "\(action) group \($0)" } ?? "\(action) \(card.title)"
            Button {
                setPin(card)
            } label: {
                VStack(spacing: 2) {
                    Image(systemName: symbol)
                    if pin.group != nil {
                        Text(pin.pinned ? "Unpin group" : "Pin group").font(.caption2)
                    }
                }.padding(.horizontal, 6)
                    .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            }.buttonStyle(.plain)
                .foregroundStyle(pin.pinned ? theme.accent : theme.secondary)
                .disabled(openDisabled)
                .accessibilityLabel(Text(verbatim: title))
                .accessibilityIdentifier(pin.pinned ? "home.unpin" : "home.pin")
        }
    }

    @ViewBuilder private func completionControl(_ card: HomeCard) -> some View {
        if let completion = card.completion, let setCompletion {
            SessionCompletionButton(completion: completion, title: card.title, identifier: "home.sessionCompletion") { value, choice in
                setCompletion(card, value, choice)
            }.disabled(openDisabled)
        }
    }

    private func header(_ card: HomeCard) -> some View {
        let style = homeLaneStyle(stack.section, theme: theme)
        return sessionLayout {
            Button { open(card) } label: {
                HStack(spacing: 9) {
                    Image(systemName: style.symbol).foregroundStyle(style.tint)
                        .font(.subheadline).frame(width: iconWidth).accessibilityHidden(true)
                    Text(verbatim: card.title).font(.body.weight(.semibold))
                        .lineLimit(type.isAccessibilitySize ? nil : 3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if card.pinned && card.pin == nil {
                        Image(systemName: "pin.fill").font(.caption).accessibilityLabel("Pinned")
                    }
                }.padding(.horizontal, 14).padding(.vertical, 9)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
            }.buttonStyle(.plain).disabled(openDisabled)
            sessionActions(card)
        }.foregroundStyle(theme.primary).background(theme.tinted(style.tint))
    }

    // Keep the project at the leading inset and the ticket at the trailing inset.
    // Move the filters out first, then let long project names use the full width.
    private func footer(_ card: HomeCard, hasSides: Bool) -> some View {
        ViewThatFits(in: .horizontal) {
            if hasSides {
                HStack(spacing: 12) {
                    details(card)
                    countsLine
                    ticket(card).fixedSize(horizontal: true, vertical: false)
                }
            }
            VStack(spacing: 0) {
                if card.tickets != nil {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 12) {
                            details(card)
                            ticket(card).fixedSize(horizontal: true, vertical: false)
                        }
                        VStack(alignment: .trailing, spacing: 0) {
                            details(card)
                            ticket(card)
                        }
                    }
                } else {
                    details(card)
                }
                if hasSides {
                    separator
                    countsRow
                }
            }
        }.padding(.horizontal, 14)
    }

    @ViewBuilder private func ticket(_ card: HomeCard) -> some View {
        if let tickets = card.tickets {
            TicketBadge(tickets: tickets, theme: theme)
        }
    }

    private func details(_ card: HomeCard) -> some View {
        Button { open(card) } label: {
            HStack(alignment: .top, spacing: 9) {
                if card.sessionMark != nil {
                    SessionMark(card: card).frame(width: iconWidth)
                }
                VStack(alignment: .leading, spacing: 3) {
                    if !card.folder.isEmpty { Text(verbatim: card.folder) }
                    if let group = card.group, !group.isEmpty { Label(group, systemImage: "square.stack") }
                    if let status = draftStatus(card) { Text(verbatim: status.rawValue).foregroundStyle(theme.accent) }
                    if !card.detail.isEmpty { Text(verbatim: card.detail).foregroundStyle(theme.needsYou) }
                    if let since = card.workingSince, card.section == "Working" {
                        Text("Working \(Date(timeIntervalSince1970: since / 1000), style: .timer)")
                            .monospacedDigit().foregroundStyle(theme.working)
                    } else if card.section != stack.section {
                        Text(verbatim: card.section)
                    }
                    if card.unseen == true { Text("New output").foregroundStyle(theme.recent) }
                }
            }
            .font(.subheadline).foregroundStyle(theme.secondary)
            .padding(.vertical, 7).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }.buttonStyle(.plain).disabled(openDisabled)
    }
}

#if os(iOS)
struct ThreadCompletionButton: View {
    let device: Device
    let id: String
    let completion: SessionCompletion
    let identifier: String

    var body: some View {
        SessionCompletionButton(completion: completion, title: device.session.page?.title ?? "Session",
                                identifier: identifier, load: {
            await device.threadCompletion(for: id)
        }) { value, choice in
            Task { await device.setSessionCompletion(value, choice: choice, id: id, fromThread: true) }
        }
        .disabled(device.connecting || device.session.busy || device.session.pending != nil || device.session.refreshNeeded)
        .id(id)
    }
}

private struct SessionDoneFeedback: View {
    @Environment(\.orbitTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let count: Int

    var body: some View {
        KeyframeAnimator(initialValue: 0.0, trigger: count) { progress in
            if progress > 0 && progress < 1 {
                Label("Done", systemImage: "checkmark.circle.fill")
                    .font(.headline).foregroundStyle(theme.primary)
                    .padding(.horizontal, 18).padding(.vertical, 10)
                    .background(theme.surface, in: RoundedRectangle(cornerRadius: 14))
                    .overlay { if !reduceMotion { lap(progress) } }
                    .shadow(color: .black.opacity(0.2), radius: 6, y: 2)
            }
        } keyframes: { _ in
            MoveKeyframe(0)
            LinearKeyframe(1, duration: 1.06)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    // Match the Mac's 900 ms lap, with each trailing particle starting 1/80 of a lap later.
    private func lap(_ progress: Double) -> some View {
        ZStack {
            ForEach(0..<14, id: \.self) { index in
                let distance = min(1, max(0, progress * 1.06 / 0.9 - Double(index) / 80))
                let color: Color = index == 0 ? .white : index.isMultiple(of: 3) ? .cyan : .mint
                RoundedRectangle(cornerRadius: 14)
                    .trim(from: max(0, distance - 0.002), to: distance)
                    .stroke(color, style: StrokeStyle(lineWidth: index == 0 ? 6 : 4 - CGFloat(index) * 0.22, lineCap: .round))
                    .shadow(color: .mint, radius: 3)
                    .opacity(distance > 0 && distance < 1 ? 1 - Double(index) * 0.065 : 0)
            }
        }
        .opacity(min(1, progress * 20, (1 - progress) * 6))
    }
}
#endif

struct SessionCompletionButton: View {
    let completion: SessionCompletion
    let title: String
    let identifier: String
    var load: (() async -> SessionCompletion?)? = nil
    let apply: (SessionCompletion, SessionCompletionChoice) -> Void
    @State private var shown: SessionCompletion?
    @State private var presenting = false
    @State private var loading = false

    private var dialogTitle: String {
        guard let shown else { return completion.label }
        if shown.family != nil { return shown.done ? "Finish the side sessions?" : "Mark side sessions done too?" }
        return shown.label
    }

    var body: some View {
        Button {
            if let load {
                loading = true
                Task {
                    defer { loading = false }
                    if let value = await load() { present(value) }
                }
            } else {
                present(completion)
            }
        } label: {
            Group {
                if loading { ProgressView() }
                else { Image(systemName: completion.done ? "checkmark.circle.fill" : "checkmark.circle") }
            }.frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(loading)
        .accessibilityLabel("\(completion.label) · \(title)")
        .accessibilityIdentifier(identifier)
        .confirmationDialog(dialogTitle, isPresented: $presenting, titleVisibility: .visible, presenting: shown) { value in
            let individual = value.family == nil ? value.label : value.done ? "Reopen parent" : "Parent only"
            Button(individual) { apply(value, value.done ? .reopen : .mark) }
            if value.family != nil {
                Button("Mark all done") { apply(value, .family) }
            }
            Button("Cancel", role: .cancel) {}
        } message: { value in
            if let family = value.family {
                let count = family.sideCount == 1 ? "1 open side session" : "\(family.sideCount) open side sessions"
                Text("This includes \(count) available on this iPhone. Running sessions keep working.")
            } else if !value.done {
                Text("Running sessions keep working.")
            }
        }
    }

    private func present(_ value: SessionCompletion) {
        shown = value
        presenting = true
    }
}

private struct ChildRow: View {
    let theme: MobileTheme
    let card: HomeCard
    let status: HomeDraftStatus?
    let parentFolder: String?
    let showSideSessionLabel: Bool

    private var statusColor: Color {
        if card.unseen == true { return theme.recent }
        if card.section == "Needs you" || card.section == "Working" {
            return homeLaneStyle(card.section, theme: theme).tint
        }
        return theme.secondary
    }
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        HStack(spacing: 9) {
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: card.title).font(.subheadline.weight(.medium))
                    .lineLimit(type.isAccessibilitySize ? nil : 2)
                let labels = [showSideSessionLabel ? "Side session" : "", card.unseen == true ? "New output" : card.section,
                              card.detail, status?.rawValue ?? ""]
                    .filter { !$0.isEmpty }
                HStack(spacing: 4) {
                    SessionMark(card: card).foregroundStyle(theme.secondary)
                    Text(verbatim: labels.joined(separator: " · "))
                    if let since = card.workingSince, card.section == "Working" {
                        Text(Date(timeIntervalSince1970: since / 1000), style: .timer).monospacedDigit()
                    }
                }.font(.caption).foregroundStyle(statusColor)
                if let folder = card.folderLabel(relativeTo: parentFolder) {
                    Text(verbatim: folder).font(.caption).foregroundStyle(theme.secondary)
                }
                if let group = card.pin?.group {
                    Label(group, systemImage: "square.stack").font(.caption).foregroundStyle(theme.secondary)
                }
            }.frame(maxWidth: .infinity, alignment: .leading)
            if card.pinned && card.pin == nil {
                Image(systemName: "pin.fill").accessibilityLabel("Pinned")
            }
        }.foregroundStyle(theme.primary).font(.caption)
            .padding(.leading, 22).padding(.trailing, 14).padding(.vertical, 6)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
    }
}
