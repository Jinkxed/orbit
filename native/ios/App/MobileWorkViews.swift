#if os(iOS)
import SwiftUI

struct MobileWorkView: View {
    let device: Device
    @Binding var section: WorkSection
    @Binding var filter: WorkAgent.Activity?
    @Binding var expanded: Set<String>
    let select: (HomeTab) -> Void
    let showSettings: () -> Void

    @Environment(\.isEnabled) private var enabled
    @Environment(\.scenePhase) private var phase
    @Environment(\.orbitTheme) private var theme
    @State private var offset = 0
    @State private var response: ResultPage?
    @State private var requestVersion = UUID()
    @State private var agentToRun: WorkAgent?
    @State private var confirmingRun = false
    @FocusState private var editing: Bool

    private struct Page: Equatable {
        let section: WorkSection
        let offset: Int
        let revision: Int
    }

    private var page: Page { Page(section: section, offset: section == .tasks ? offset : 0, revision: device.work.revision) }
    private var locked: Bool { device.session.busy || device.work.pending != nil }

    private var tab: HomeTab { section == .agents ? .agents : .work }

    var body: some View {
        VStack(spacing: 10) {
            HStack(spacing: 8) {
                Text(tab.rawValue).font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
                Spacer()
                if section == .agents {
                    Menu {
                        Picker("Activity", selection: $filter) {
                            Text("All agents").tag(nil as WorkAgent.Activity?)
                            ForEach(WorkAgent.Activity.allCases, id: \.self) { group in
                                Text(group.rawValue).tag(Optional(group))
                            }
                        }
                    } label: {
                        Image(systemName: filter == nil ? "line.3.horizontal.decrease.circle" : "line.3.horizontal.decrease.circle.fill")
                            .frame(width: 44, height: 44)
                    }.accessibilityLabel("Filter agents").accessibilityValue(filter?.rawValue ?? "All agents")
                        .accessibilityIdentifier("agents.filter")
                }
                Button {
                    Task { await read(page) }
                } label: {
                    Image(systemName: "arrow.clockwise").frame(width: 44, height: 44)
                }.accessibilityLabel("Refresh \(tab.rawValue)").accessibilityIdentifier("work.refresh")
            }.font(.title3).padding(.horizontal, 18)
            if tab == .work {
                Picker("Work", selection: $section) {
                    Text("Tasks").tag(WorkSection.tasks)
                    Text("Shifts").tag(WorkSection.shifts)
                }.pickerStyle(.segmented).padding(.horizontal, 18)
                    .accessibilityIdentifier("work.segments")
                    .disabled(device.session.busy)
                    .onChange(of: section) {
                        editing = false
                        response = nil
                        if device.work.pending == nil { device.work.notice = "" }
                    }
            }
            recovery
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if let response {
                        switch response.status {
                        case "ok": content(response)
                        case "locked":
                            empty(tab == .agents ? "Agents are locked" : "Work is locked", MobileWorkState.controlsInstructions, icon: "lock")
                        case "denied", "unsupported":
                            empty(tab == .agents ? "Agents are unavailable" : "Work is unavailable", "Use a version of Orbit on your Mac that supports Work.", icon: "laptopcomputer")
                        default:
                            empty("Couldn’t load \(tab.rawValue)", "Check your Mac connection and refresh.", icon: "exclamationmark.circle")
                        }
                    } else {
                        ProgressView().frame(maxWidth: .infinity).padding()
                    }
                }.padding(.horizontal, 16).padding(.bottom, 8)
            }.id(section).scrollDismissesKeyboard(.interactively)
                .refreshable { await read(page) }
            VStack(spacing: 0) {
                if response?.status == "ok", section == .tasks {
                    MessageComposer(draft: device.work.draft, prompt: "Add a task", sendLabel: "Save task", editing: $editing,
                                    locked: locked, supportsAttachments: false, macTakesAttachments: true, sendAllowed: true) {
                        let request = Request(action: "workTaskAdd", id: UUID().uuidString, text: device.work.draft.text)
                        Task { await device.submitWork(request) }
                    }.padding(.horizontal, PromptLayout.margin)
                }
                if !editing {
                    HomeNavigation(tab: tab, select: select, showSettings: showSettings)
                        .disabled(device.session.busy)
                }
            }
        }
        .task(id: enabled && phase == .active ? page : nil) {
            guard enabled, phase == .active else { return }
            let shown = page
            while !Task.isCancelled {
                await read(shown)
                try? await Task.sleep(for: .seconds(3))
            }
        }
        .confirmationDialog("Run this agent now?", isPresented: $confirmingRun, titleVisibility: .visible,
                            presenting: agentToRun) { agent in
            Button("Run now") {
                guard let generation = agent.generation else { return }
                let request = Request(action: "workAgentRun", id: UUID().uuidString, generation: generation,
                                      confirmed: true, workTarget: agent.id)
                Task { await device.submitWork(request) }
            }.accessibilityIdentifier("work.confirmRun")
            Button("Cancel", role: .cancel) {}
        } message: { agent in
            Text(verbatim: "\(agent.title) · \(agent.project ?? "") · \(agent.model ?? "")\nUses the saved instructions and Auto permissions on your Mac.")
        }
    }

    private func read(_ shown: Page) async {
        guard phase == .active, device.destination == tab, device.threadID == nil,
              !device.recovering, !device.session.busy, shown == page else { return }
        let version = UUID()
        requestVersion = version
        let request = Request(action: "work", offset: shown.offset == 0 ? nil : shown.offset, workSection: shown.section.rawValue)
        do {
            let result = try await device.mobileRead(request) {
                requestVersion == version && page == shown && device.destination == tab && device.threadID == nil
            }
            guard requestVersion == version, page == shown else { return }
            response = result
        } catch {
            guard !Task.isCancelled, !device.recovering, requestVersion == version, page == shown else { return }
            response = ResultPage(status: "failed")
        }
    }

    @ViewBuilder private var recovery: some View {
        if !device.work.notice.isEmpty || device.work.pending != nil {
            VStack(alignment: .leading, spacing: 4) {
                if !device.work.notice.isEmpty {
                    Text(verbatim: device.work.notice).font(.footnote).foregroundStyle(theme.secondary)
                        .accessibilityIdentifier("work.notice")
                }
                if let pending = device.work.pending {
                    Button("Check delivery") { Task { await device.submitWork(pending, checking: true) } }
                        .accessibilityIdentifier("work.checkDelivery")
                    if device.work.outcomeUnknown {
                        Button("Dismiss after checking Mac") { device.work.pending = nil; device.work.notice = "" }
                            .accessibilityIdentifier("work.dismissDelivery")
                    }
                }
            }.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16)
                .disabled(device.session.busy)
        }
    }

    @ViewBuilder private func content(_ response: ResultPage) -> some View {
        switch section {
        case .tasks:
            let tasks = response.tasks ?? []
            if tasks.isEmpty { empty("No open tasks", "Capture a task below.", icon: "checklist") }
            ForEach(tasks, content: taskRow)
            if offset > 0 || response.more == true {
                HStack {
                    Button("Previous") { offset = max(0, offset - 16); self.response = nil }
                        .disabled(offset == 0).accessibilityIdentifier("work.tasks.previous")
                    Spacer()
                    Button("More tasks") { offset += tasks.count; self.response = nil }
                        .disabled(response.more != true).accessibilityIdentifier("work.tasks.more")
                }.buttonStyle(.bordered)
            }
        case .shifts:
            let shifts = response.shifts ?? []
            if shifts.isEmpty { empty("No recent shifts", "Runs started on your Mac appear here.", icon: "moon.stars") }
            ForEach(shifts, content: shiftRow)
            if response.more == true { secondary("See older shifts on your Mac.") }
        case .agents:
            let agents = response.agents ?? []
            if agents.isEmpty && response.incomplete != true {
                empty("No agents", "Saved agents on your Mac appear here.", icon: "cpu")
            }
            if !agents.isEmpty { agentGroups(agents) }
            if response.incomplete == true { secondary("Some agents couldn’t be read on your Mac.") }
            if response.more == true { secondary("See more agents on your Mac.") }
        }
    }

    private func taskRow(_ task: WorkTask) -> some View {
        card(task.text, icon: "checklist", tint: theme.accent) {
            if let due = task.dueOn {
                let day = try? Date.ISO8601FormatStyle(timeZone: .current).year().month().day().parse(due)
                let date = day?.formatted(date: .abbreviated, time: .omitted) ?? due
                Label("Due \(date)", systemImage: "calendar").font(.subheadline).foregroundStyle(theme.secondary)
            }
            sessionLink(task.session, linked: task.linked)
            if task.dueOn != nil || task.linked { Divider() }
            actionRow {
                if task.canDraft {
                    Button {
                        editing = false
                        Task { if await device.prefillWorkTask(task) { select(.home) } }
                    } label: {
                        actionLabel("Prepare session", icon: "square.and.pencil")
                    }.accessibilityIdentifier("work.task.prepare")
                } else {
                    secondary("Open this task on your Mac to start a session.")
                }
                Button {
                    let request = Request(action: "workTaskDone", id: UUID().uuidString, generation: task.generation, workTarget: task.id)
                    Task { await device.submitWork(request) }
                } label: {
                    actionLabel("Mark done", icon: "checkmark.circle")
                }.accessibilityIdentifier("work.task.done")
            }.disabled(locked)
        }
    }

    private func shiftRow(_ shift: WorkShift) -> some View {
        let tint = shift.state == "active" ? theme.working : shift.state == "finished" ? theme.recent : theme.ready
        return card(shift.title, icon: "moon.stars.fill", tint: tint) {
            adaptiveRow {
                Text(label(shift.state)).fontWeight(.semibold)
                if let date = (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(shift.startedAt))
                    ?? (try? Date.ISO8601FormatStyle().parse(shift.startedAt)) {
                    Text(date.formatted(date: .abbreviated, time: .shortened)).foregroundStyle(theme.secondary)
                }
            }.font(.subheadline)
            ForEach(shift.items) { item in
                Divider()
                let failed = item.state == "check_failed" || item.check == "failed" || item.state == "failed"
                let waiting = item.state == "needs_you"
                let done = item.state == "done"
                let symbol = failed || waiting ? "exclamationmark.triangle.fill" : done ? "checkmark.circle.fill" : "circle.dotted"
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: symbol)
                        .foregroundStyle(failed ? theme.warning : waiting ? theme.needsYou : done ? theme.recent : theme.working)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 5) {
                        Text(verbatim: item.title).font(.subheadline.weight(.semibold))
                        let check = item.check.map { "Check " + label($0).lowercased() }
                        Text([item.state == "check_failed" && check != nil ? nil : label(item.state), check]
                            .compactMap { $0 }.joined(separator: " · "))
                            .font(.footnote.weight(.medium)).foregroundStyle(failed ? theme.warning : theme.secondary)
                        if let brief = item.brief { Text(verbatim: brief).font(.subheadline) }
                        sessionLink(item.session, linked: item.linked)
                    }
                }
            }
            if shift.more { secondary("See the full brief on your Mac.") }
        }
    }

    private func appearance(_ group: WorkAgent.Activity) -> (symbol: String, tint: Color) {
        switch group {
        case .needsYou: ("exclamationmark.triangle", theme.needsYou)
        case .running: ("circle.dotted", theme.working)
        case .ran: ("dot.circle", theme.recent)
        case .idle: ("clock", theme.ready)
        }
    }

    @ViewBuilder private func agentGroups(_ agents: [WorkAgent]) -> some View {
        let now = Date()
        let monday = Calendar(identifier: .iso8601).dateInterval(of: .weekOfYear, for: now)?.start ?? now
        let groups = Dictionary(grouping: agents) { $0.activity(thisWeek: monday...now) }
        if let filter, groups[filter] == nil {
            Button("No agents in “\(filter.rawValue)”. Show all") { self.filter = nil }
                .frame(maxWidth: .infinity, minHeight: 44)
        }
        ForEach(WorkAgent.Activity.allCases, id: \.self) { group in
            if let rows = groups[group], filter == nil || filter == group {
                let style = appearance(group)
                HStack(spacing: 8) {
                    Image(systemName: style.symbol).foregroundStyle(style.tint)
                    Text(group.rawValue).font(.headline)
                    Text(String(rows.count)).monospacedDigit().foregroundStyle(theme.secondary)
                }
                .padding(.top, 8).accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
                ForEach(rows) { agent in
                    agentRow(agent, tint: style.tint)
                }
            }
        }
    }

    private func agentRow(_ agent: WorkAgent, tint: Color) -> some View {
        let attempts = agent.attempts ?? []
        let open = expanded.contains(agent.id)
        return card(agent.title, tint: tint) {
            if let project = agent.project {
                Label(project, systemImage: "folder").font(.subheadline)
            }
            if let model = agent.model {
                Label(model, systemImage: "cpu").font(.subheadline)
            }
            if agent.scheduled == true {
                Label("Scheduled", systemImage: "calendar.badge.clock").font(.subheadline)
            }
            if let detail = agent.activityDetail { secondary(detail) }
            if agent.activityDetail == nil || (agent.state != "ready" && agent.state != "busy") {
                secondary(label(agent.state))
            }
            if agent.generation != nil || agent.linked == true || agent.session != nil {
                actionRow {
                    sessionLink(agent.session, linked: agent.linked == true)
                    if agent.generation != nil {
                        Button {
                            agentToRun = agent
                            confirmingRun = true
                        } label: {
                            actionLabel("Run now", icon: "play.fill")
                        }.disabled(locked).accessibilityIdentifier("work.agent.run")
                    }
                }
            }
            if !attempts.isEmpty {
                Divider()
                Button {
                    if open { expanded.remove(agent.id) } else { expanded.insert(agent.id) }
                } label: {
                    HStack {
                        adaptiveRow {
                            Label("History", systemImage: "clock.arrow.circlepath")
                            if let latest = attempts.first {
                                Text("\(label(latest.state)) · \(latest.date.formatted(.relative(presentation: .named)))")
                            }
                        }
                        Spacer(minLength: 0)
                        Image(systemName: open ? "chevron.up" : "chevron.down")
                    }.font(.footnote.weight(.medium)).foregroundStyle(theme.secondary)
                        .frame(minHeight: 44).contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityValue(open ? "Expanded" : "Collapsed")
                    .accessibilityIdentifier("agent.history")
                if open {
                    ForEach(attempts) { attempt in
                        Divider()
                        Text("\(label(attempt.state)) · \(label(attempt.trigger))").font(.subheadline.weight(.medium))
                        secondary(attempt.date.formatted(date: .abbreviated, time: .shortened))
                        if attempt.session != agent.session || (attempt.session == nil && attempt.linked && agent.linked != true) {
                            sessionLink(attempt.session, linked: attempt.linked)
                        }
                    }
                }
            }
        }
    }

    private func actionLabel(_ title: String, icon: String) -> some View {
        Label(title, systemImage: icon).font(.subheadline.weight(.semibold)).foregroundStyle(theme.accent)
            .frame(minHeight: 44).contentShape(Rectangle())
    }

    private func actionRow<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        adaptiveRow(content).buttonStyle(.plain)
    }

    private func adaptiveRow<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) { content() }.fixedSize(horizontal: true, vertical: false)
            VStack(alignment: .leading, spacing: 4) { content() }
        }
    }

    @ViewBuilder private func sessionLink(_ id: String?, linked: Bool) -> some View {
        if let id {
            Button {
                Task { await device.openThread(id, fromWork: true) }
            } label: {
                actionLabel("Open session", icon: "arrow.up.right.square")
            }.buttonStyle(.plain)
                .disabled(locked || device.pendingStart != nil)
                .accessibilityIdentifier("work.openSession")
        } else if linked {
            secondary("Session unavailable on this phone.")
        }
    }

    private func card(_ title: String, icon: String? = nil, tint: Color,
                      @ViewBuilder content: () -> some View) -> some View {
        let shape = RoundedRectangle(cornerRadius: 16)
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                if let icon {
                    Image(systemName: icon).foregroundStyle(tint).accessibilityHidden(true)
                } else {
                    Image("Vortex").resizable().scaledToFit().frame(width: 28, height: 28).accessibilityHidden(true)
                }
                Text(verbatim: title).font(.headline).accessibilityAddTraits(.isHeader)
            }
            .padding(.horizontal, 14).padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading).background(theme.tinted(tint))
            VStack(alignment: .leading, spacing: 8, content: content)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16).padding(.vertical, 8)
        }
        .background(theme.surface).clipShape(shape)
        .overlay { shape.strokeBorder(theme.border).allowsHitTesting(false) }
    }

    private func secondary(_ text: String) -> some View {
        Text(verbatim: text).font(.footnote).foregroundStyle(theme.secondary)
    }

    private func empty(_ title: String, _ detail: String, icon: String) -> some View {
        ContentUnavailableView(title, systemImage: icon, description: Text(detail))
    }

    private func label(_ value: String) -> String {
        switch value {
        case "needsReview": "Review the saved agent on your Mac"
        case "unconfigured": "Set up the agent on your Mac"
        case "reference": "Reference only"
        case "unavailable": "Unavailable to run from this phone"
        case "busy": "Working"
        case "ready": "Ready"
        case "check_failed": "Check failed"
        case "needs_you": "Needs you"
        case "not_started": "Didn’t start"
        case "handed_off": "Handed off"
        default: value.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }
}
#endif
