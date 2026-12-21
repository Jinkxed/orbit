#if os(iOS)
import SwiftUI

struct MobileWorkView: View {
    let device: Device
    @Binding var section: WorkSection
    let goHome: () -> Void
    let reviewOnHome: () -> Void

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

    var body: some View {
        VStack(spacing: 8) {
            HStack {
                Button {
                    if device.work.pending == nil { device.work.notice = "" }
                    goHome()
                } label: {
                    Label("Home", systemImage: "chevron.left").frame(minHeight: 44)
                }.disabled(device.session.busy).accessibilityIdentifier("work.home")
                Spacer()
                Text("Work").font(.headline).accessibilityAddTraits(.isHeader)
                Spacer()
                Button {
                    Task { await read(page) }
                } label: {
                    Image(systemName: "arrow.clockwise").frame(width: 44, height: 44)
                }.accessibilityLabel("Refresh Work").accessibilityIdentifier("work.refresh")
            }.padding(.horizontal, 16)
            Picker("Work", selection: $section) {
                ForEach(WorkSection.allCases) { item in Text(item.title).tag(item) }
            }.pickerStyle(.segmented).padding(.horizontal, 16)
                .accessibilityIdentifier("work.segments")
                .disabled(device.session.busy)
                .onChange(of: section) {
                    editing = false
                    response = nil
                    if device.work.pending == nil { device.work.notice = "" }
                }
            recovery
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if let response {
                        switch response.status {
                        case "ok": content(response)
                        case "locked":
                            empty("Work is locked", MobileWorkState.controlsInstructions, icon: "lock")
                        case "denied", "unsupported":
                            empty("Work is unavailable", "Use a version of Orbit on your Mac that supports Work.", icon: "laptopcomputer")
                        default:
                            empty("Couldn’t load Work", "Check your Mac connection and refresh.", icon: "exclamationmark.circle")
                        }
                    } else {
                        ProgressView().frame(maxWidth: .infinity).padding()
                    }
                }.padding(.horizontal, 16).padding(.bottom, 8)
            }.scrollDismissesKeyboard(.interactively)
                .refreshable { await read(page) }
            if response?.status == "ok", section == .tasks {
                MessageComposer(draft: device.work.draft, prompt: "Add a task", sendLabel: "Save task", editing: $editing,
                                locked: locked, supportsAttachments: false, macTakesAttachments: true, sendAllowed: true) {
                    let request = Request(action: "workTaskAdd", id: UUID().uuidString, text: device.work.draft.text)
                    Task { await device.submitWork(request) }
                }.padding(.horizontal, 14).padding(.bottom, 6)
            }
        }
        .task(id: page) {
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
        guard !device.session.busy, shown == page else { return }
        let version = UUID()
        requestVersion = version
        let request = Request(action: "work", offset: shown.offset == 0 ? nil : shown.offset, workSection: shown.section.rawValue)
        do {
            let result = try await device.mobileRead(request) { requestVersion == version && page == shown }
            guard requestVersion == version, page == shown else { return }
            response = result
        } catch {
            guard !Task.isCancelled, requestVersion == version, page == shown else { return }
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
            ForEach(agents, content: agentRow)
            if response.incomplete == true { secondary("Some agents couldn’t be read on your Mac.") }
            if response.more == true { secondary("See more agents on your Mac.") }
        }
    }

    private func taskRow(_ task: WorkTask) -> some View {
        card {
            Text(verbatim: task.text).font(.subheadline.weight(.medium))
            if let due = task.dueOn { secondary("Due \(due)") }
            sessionLink(task.session, linked: task.linked)
            ViewThatFits(in: .horizontal) {
                HStack { taskActions(task) }
                VStack(alignment: .leading) { taskActions(task) }
            }.buttonStyle(.bordered).disabled(locked)
        }
    }

    @ViewBuilder private func taskActions(_ task: WorkTask) -> some View {
        if task.canDraft {
            Button("Prepare session") {
                editing = false
                Task { if await device.prefillWorkTask(task) { reviewOnHome() } }
            }.accessibilityIdentifier("work.task.prepare")
        } else {
            secondary("Open this task on your Mac to start a session.")
        }
        Button("Mark done") {
            let request = Request(action: "workTaskDone", id: UUID().uuidString, generation: task.generation, workTarget: task.id)
            Task { await device.submitWork(request) }
        }.accessibilityIdentifier("work.task.done")
    }

    private func shiftRow(_ shift: WorkShift) -> some View {
        card {
            Text(verbatim: shift.title).font(.headline).accessibilityAddTraits(.isHeader)
            if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(shift.startedAt) {
                secondary("\(label(shift.state)) · \(date.formatted(date: .abbreviated, time: .shortened))")
            } else {
                secondary(label(shift.state))
            }
            ForEach(shift.items) { item in
                Divider()
                Text(verbatim: item.title).font(.subheadline.weight(.medium))
                if item.state != "check_failed" { secondary(label(item.state)) }
                if item.state == "check_failed" || item.check == "failed" {
                    Label(item.check == "unavailable" ? "Check unavailable" : "Check failed",
                          systemImage: "exclamationmark.circle.fill")
                        .font(.footnote.weight(.semibold)).foregroundStyle(theme.warning)
                } else if let check = item.check {
                    secondary("Check \(label(check).lowercased())")
                }
                if let brief = item.brief { Text(verbatim: brief).font(.subheadline) }
                sessionLink(item.session, linked: item.linked)
            }
            if shift.more { secondary("See the full brief on your Mac.") }
        }
    }

    private func agentRow(_ agent: WorkAgent) -> some View {
        card {
            Text(verbatim: agent.title).font(.headline).accessibilityAddTraits(.isHeader)
            secondary(agent.detail ?? label(agent.state))
            if let project = agent.project, let model = agent.model { secondary("\(project) · \(model)") }
            if agent.scheduled == true { secondary("Schedule on") }
            ViewThatFits(in: .horizontal) {
                HStack { agentActions(agent) }.fixedSize(horizontal: true, vertical: false)
                VStack(alignment: .leading) { agentActions(agent) }
            }
            ForEach(agent.attempts ?? []) { attempt in
                Divider()
                let date = Date(timeIntervalSince1970: attempt.at / 1000)
                secondary("\(label(attempt.state)) · \(label(attempt.trigger)) · \(date.formatted(date: .abbreviated, time: .shortened))")
                if attempt.session != agent.session { sessionLink(attempt.session, linked: attempt.linked) }
            }
        }
    }

    @ViewBuilder private func agentActions(_ agent: WorkAgent) -> some View {
        sessionLink(agent.session, linked: agent.linked == true)
        if agent.generation != nil {
            Button("Run now") {
                agentToRun = agent
                confirmingRun = true
            }
            .buttonStyle(.bordered).disabled(locked).accessibilityIdentifier("work.agent.run")
        }
    }

    @ViewBuilder private func sessionLink(_ id: String?, linked: Bool) -> some View {
        if let id {
            Button("Open session") { Task { await device.openThread(id, fromWork: true) } }
                .buttonStyle(.bordered).disabled(locked || device.pendingStart != nil)
                .accessibilityIdentifier("work.openSession")
        } else if linked {
            secondary("Session unavailable on this phone.")
        }
    }

    private func card(@ViewBuilder content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 8, content: content)
            .frame(maxWidth: .infinity, alignment: .leading).padding(12)
            .background(theme.surface, in: RoundedRectangle(cornerRadius: 14))
            .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(theme.border).allowsHitTesting(false) }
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
