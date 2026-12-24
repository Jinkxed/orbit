import ImageIO
import SwiftUI

private struct ExploreContent<Value: Decodable, Content: View, Legacy: View>: View {
    @Environment(\.orbitTheme) private var theme
    let state: ExploreRead<Value>.State
    let retry: () -> Void
    var filterLocally = false
    var loadingTitle = "Contacting Mac…"
    @ViewBuilder var content: (Value) -> Content
    @ViewBuilder var legacy: () -> Legacy

    var body: some View {
        switch state {
        case .loading: ProgressView(loadingTitle).padding()
        case .ready(let value): content(value)
        case .legacy: legacy()
        case .locked:
            if filterLocally {
                Text("Searching Home. For full history, enable controls in Settings → Mobile on your Mac.")
                    .font(.footnote).foregroundStyle(theme.secondary).padding(.horizontal)
                legacy()
            } else {
                ContentUnavailableView("Mobile access is limited", systemImage: "lock",
                                       description: Text("On your Mac, open Orbit → Settings → Mobile and choose Enable controls."))
            }
        case .unavailable: status("This content is unavailable.", icon: "exclamationmark.circle")
        case .failed: status("Couldn’t load from your Mac.", icon: "wifi.exclamationmark")
        case .stale: status("This view has changed.", icon: "arrow.clockwise", button: "Start over")
        }
    }

    private func status(_ title: String, icon: String, button: String = "Try again") -> some View {
        ContentUnavailableView {
            Label(title, systemImage: icon)
        } actions: {
            Button(button, action: retry)
        }
    }
}

private func exploreState(_ value: String?) -> String? {
    switch value {
    case "working": "Working"
    case "needsYou": "Needs you"
    case "failed": "Failed"
    case "idle": "Idle"
    default: nil
    }
}

struct ExploreSearch<Legacy: View>: View {
    @Environment(\.orbitTheme) private var theme
    let device: Device
    let query: String
    let open: (String, String?, @escaping () -> Bool) -> Void
    @ViewBuilder var legacy: () -> Legacy
    @State private var read = ExploreRead<ExplorePage<ExploreSearchHit>>()
    @State private var cursors: [String?] = [nil]
    @State private var project: ExploreSearchHit?
    @State private var revision = UUID()
    @State private var loading = UUID()

    var body: some View {
        VStack(spacing: 0) {
            if let project {
                HStack {
                    Text(verbatim: project.title).font(.headline)
                    Spacer()
                    Button("All projects", systemImage: "xmark.circle") { selectProject(nil) }
                }.padding(.horizontal, 16).frame(minHeight: 44)
            }
            ExploreContent(state: read.state, retry: reset, filterLocally: true, loadingTitle: "Searching history…") { page in
                List {
                    if page.items.isEmpty {
                        if cursors.count == 1 {
                            ContentUnavailableView.search(text: project?.title ?? query)
                        } else {
                            ContentUnavailableView("No more matches", systemImage: "magnifyingglass")
                        }
                    }
                    ForEach(page.items) { hit in
                        Button {
                            if hit.kind == "project" { selectProject(hit) }
                            else if let session = hit.session {
                                let shown = revision
                                open(session, hit.anchor) { revision == shown }
                            }
                        } label: {
                            row(hit)
                        }.disabled(hit.kind != "project" && (device.session.busy || device.pendingStart != nil))
                            .listRowBackground(theme.surface)
                    }
                    if page.next != nil || cursors.count > 1 {
                        HStack {
                            Button("Previous") {
                                cursors.removeLast()
                                restart()
                            }.disabled(cursors.count < 2)
                            Spacer()
                            Button("Next") {
                                if let next = page.next {
                                    cursors.append(next)
                                    restart()
                                }
                            }.disabled(page.next == nil)
                        }.buttonStyle(.borderless).listRowBackground(theme.surface)
                    }
                }.listStyle(.plain).scrollContentBackground(.hidden)
                    .scrollDismissesKeyboard(.interactively)
                    .refreshable { await load() }
            } legacy: { legacy() }
        }
        .frame(maxHeight: .infinity)
        .task(id: revision) {
            if cursors.count == 1, project == nil {
                try? await Task.sleep(for: .milliseconds(250))
            }
            await load()
        }
    }

    private func row(_ hit: ExploreSearchHit) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: hit.kind == "project" ? "folder" : hit.kind == "message" ? "text.bubble" : "rectangle.stack")
                .foregroundStyle(theme.accent).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 5) {
                Text(verbatim: hit.title).font(.headline)
                if let folder = hit.folder {
                    Text(verbatim: [folder, exploreState(hit.state)].compactMap { $0 }.joined(separator: " · "))
                        .font(.caption).foregroundStyle(theme.secondary)
                }
                if let snippet = hit.snippet {
                    Text(verbatim: snippet).font(.subheadline).lineLimit(4)
                }
            }
            Spacer(minLength: 4)
            Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(theme.secondary)
                .accessibilityHidden(true)
        }.frame(minHeight: 44).contentShape(Rectangle())
            .foregroundStyle(theme.primary)
    }

    private func selectProject(_ hit: ExploreSearchHit?) {
        project = hit
        reset()
    }

    private func reset() {
        cursors = [nil]
        restart()
    }

    private func restart() {
        read.invalidate()
        revision = UUID()
    }

    private func load() async {
        guard !Task.isCancelled else { return }
        let version = revision
        let request = UUID()
        loading = request
        let selectedProject = project?.project
        let searchText = selectedProject == nil ? query : ""
        var cursor = cursors.last ?? nil
        let current = {
            self.revision == version && self.loading == request && self.device.online && self.device.threadID == nil
        }
        await read.load(current: current) {
            while current() && !Task.isCancelled {
                let result = try await device.mobileRead(Request(action: "search", text: searchText,
                                                                 generation: cursor, project: selectedProject))
                guard result.status == "ok", let json = result.explore else { return result }
                let page = try JSONDecoder().decode(ExplorePage<ExploreSearchHit>.self, from: Data(json.utf8))
                guard page.items.isEmpty, let next = page.next else { return result }
                // A repeated cursor means the worker is still reading this batch.
                if cursor == next { try await Task.sleep(for: .milliseconds(100)) }
                cursor = next
            }
            throw PilotError.inactive
        }
    }
}

struct ExploreRoute: Identifiable {
    let session: String
    var anchor: String?
    var id: Data { Data(session.utf8) }
}

struct ExploreThread: View {
    private enum Tab: String, CaseIterable {
        case history = "History", activity = "Activity", files = "Files"
    }

    @Environment(\.orbitTheme) private var theme
    @Environment(\.dismiss) private var dismiss
    let device: Device
    let route: ExploreRoute
    @State private var tab: Tab = .history
    @State private var history = ExploreRead<ExplorePage<ExploreHistoryRow>>()
    @State private var activity = ExploreRead<ExplorePage<ExploreActivityRow>>()
    @State private var files = ExploreRead<ExplorePage<ExploreFileRow>>()
    @State private var historyPages: [String?]
    @State private var filePages: [String?] = [nil]
    @State private var selectedFile: ExploreFileRow?
    @State private var revision = UUID()

    init(device: Device, route: ExploreRoute) {
        self.device = device
        self.route = route
        _historyPages = State(initialValue: [route.anchor])
    }

    private var current: Bool {
        device.online && device.threadID.map { Data($0.utf8) } == route.id
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("Session details", selection: $tab) {
                    ForEach(Tab.allCases, id: \.self) { tab in Text(tab.rawValue).tag(tab) }
                }.pickerStyle(.segmented).padding(.horizontal, 16).padding(.vertical, 8)
                if current, let completion = device.session.page?.completion {
                    HStack {
                        Text(completion.done ? "Session done" : "Session completion")
                        Spacer()
                        ThreadCompletionButton(device: device, id: route.session, completion: completion,
                                               identifier: "thread.sessionCompletion")
                    }
                    .overlay { SessionDoneFeedback(session: device.session) }
                    .padding(.horizontal, 16)
                }
                if current, !device.session.notice.isEmpty {
                    Text(verbatim: device.session.notice)
                        .font(.footnote).foregroundStyle(theme.warning).padding(.horizontal, 16)
                }
                details
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(theme.canvas.ignoresSafeArea())
            .navigationTitle("Session details").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button("Refresh", systemImage: "arrow.clockwise") { reload() }
                }
            }
        }
        .foregroundStyle(theme.primary).tint(theme.accent)
        .preferredColorScheme(theme.scheme)
        .onChange(of: tab) {
            history.invalidate()
            activity.invalidate()
            files.invalidate()
            revision = UUID()
        }
        .onChange(of: current) { _, available in if !available { dismiss() } }
        .task(id: revision) { await follow(tab) }
        .sheet(item: $selectedFile) { file in
            ExploreFilePreview(device: device, route: route, file: file)
        }
    }

    @ViewBuilder private var details: some View {
        switch tab {
        case .history:
            ExploreContent(state: history.state, retry: { historyPages = [nil]; reload() }) { page in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        Pager(earlier: page.next.map { next in { historyPages.append(next); reload() } },
                              later: historyPages.count > 1 ? { historyPages.removeLast(); reload() } : nil)
                        if page.items.isEmpty { empty("No messages", icon: "text.bubble") }
                        ForEach(page.items) { message in historyRow(message) }
                        if historyPages.first.flatMap({ $0 }) != nil || historyPages.count > 1 {
                            Button("Latest messages") { historyPages = [nil]; reload() }.frame(minHeight: 44)
                        }
                    }.padding(16)
                }.defaultScrollAnchor(.bottom).refreshable { await fetch(.history) }
            } legacy: { olderMac }
        case .activity:
            ExploreContent(state: activity.state, retry: reload) { page in
                List {
                    if let state = exploreState(page.state) {
                        Text(verbatim: state).font(.headline).foregroundStyle(theme.accent)
                            .listRowBackground(theme.surface)
                    }
                    if page.items.isEmpty { empty("No recent activity", icon: "bolt") }
                    ForEach(page.items) { item in
                        VStack(alignment: .leading, spacing: 5) {
                            Text(verbatim: item.title).font(.headline)
                            Text(Date(timeIntervalSince1970: item.at / 1000), style: .relative)
                                .font(.caption).foregroundStyle(theme.secondary)
                            if let text = item.text, !text.isEmpty { Text(verbatim: text) }
                            ForEach(item.paths ?? [], id: \.self) { path in Text(verbatim: path).font(.footnote.monospaced()) }
                        }.listRowBackground(theme.surface)
                    }
                }.listStyle(.plain).scrollContentBackground(.hidden)
                    .refreshable { await fetch(.activity) }
            } legacy: { olderMac }
        case .files:
            ExploreContent(state: files.state, retry: { filePages = [nil]; reload() }) { page in
                List {
                    if page.items.isEmpty {
                        empty(page.next == nil ? "No recorded previews" : "No previews on this page", icon: "doc")
                    }
                    ForEach(page.items) { file in
                        if file.previewID != nil {
                            Button { selectedFile = file } label: {
                                Label(file.title, systemImage: file.kind == "image" ? "photo" : "doc.text.magnifyingglass")
                                    .frame(minHeight: 44)
                            }.listRowBackground(theme.surface)
                        } else {
                            VStack(alignment: .leading, spacing: 4) {
                                Label(file.title, systemImage: "doc")
                                Text("Referenced in activity").font(.caption).foregroundStyle(theme.secondary)
                            }.listRowBackground(theme.surface)
                        }
                    }
                    Pager(earlier: page.next.map { next in { filePages.append(next); reload() } },
                          later: filePages.count > 1 ? { filePages.removeLast(); reload() } : nil)
                        .listRowBackground(theme.surface)
                }.listStyle(.plain).scrollContentBackground(.hidden)
                    .refreshable { await fetch(.files) }
            } legacy: { olderMac }
        }
    }

    private var olderMac: some View {
        ContentUnavailableView("Session details unavailable", systemImage: "macwindow",
                               description: Text("Update Orbit on your Mac for history, activity, and previews."))
    }

    private func empty(_ title: String, icon: String) -> some View {
        ContentUnavailableView(title, systemImage: icon)
    }

    private func historyRow(_ message: ExploreHistoryRow) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(message.role == "user" ? "You" : "Assistant").font(.headline)
                if message.part == true { Text("Message excerpt").font(.caption).foregroundStyle(theme.secondary) }
                Spacer()
                Text(Date(timeIntervalSince1970: message.at / 1000), style: .date)
                    .font(.caption).foregroundStyle(theme.secondary)
            }
            TranscriptContent(message: message.text, detail: message.detail)
            if let attachments = message.attachments, attachments > 0 {
                Label(attachments == 1 ? "1 attachment" : "\(attachments) attachments", systemImage: "paperclip")
                    .font(.caption).foregroundStyle(theme.secondary)
            }
        }.padding(12).background(theme.surface, in: RoundedRectangle(cornerRadius: 12))
    }

    private func reload() {
        switch tab {
        case .history: history.invalidate()
        case .activity: activity.invalidate()
        case .files: files.invalidate()
        }
        revision = UUID()
    }

    private func follow(_ tab: Tab) async {
        await fetch(tab)
        while tab == .activity, current, !Task.isCancelled {
            guard case .ready = activity.state else { return }
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            await fetch(tab)
        }
    }

    private func fetch(_ selected: Tab) async {
        let version = revision
        let valid = { self.current && self.tab == selected && self.revision == version }
        switch selected {
        case .history:
            await history.load(current: valid) {
                try await device.mobileRead(Request(action: "explore", session: route.session, text: "history",
                                                    generation: historyPages.last ?? nil))
            }
        case .activity:
            await activity.load(current: valid) {
                try await device.mobileRead(Request(action: "explore", session: route.session, text: "activity"))
            }
        case .files:
            await files.load(current: valid) {
                try await device.mobileRead(Request(action: "explore", session: route.session, text: "files",
                                                    generation: filePages.last ?? nil))
            }
        }
    }
}

private struct Pager: View {
    let earlier: (() -> Void)?
    let later: (() -> Void)?

    var body: some View {
        if earlier != nil || later != nil {
            HStack {
                if let earlier { Button("Earlier", systemImage: "chevron.up", action: earlier) }
                Spacer()
                if let later { Button("Later", systemImage: "chevron.down", action: later) }
            }.buttonStyle(.borderless).frame(minHeight: 44)
        }
    }
}

private struct ExploreFilePreview: View {
    @Environment(\.orbitTheme) private var theme
    @Environment(\.dismiss) private var dismiss
    let device: Device
    let route: ExploreRoute
    let file: ExploreFileRow
    @State private var read = ExploreRead<ExplorePreview>()
    @State private var revision = UUID()

    var body: some View {
        NavigationStack {
            ScrollView {
                ExploreContent(state: read.state, retry: { read.invalidate(); revision = UUID() }) { value in
                    preview(value.preview)
                } legacy: {
                    ContentUnavailableView("Preview unavailable", systemImage: "doc")
                }.padding(16)
            }
            .background(theme.canvas.ignoresSafeArea())
            .navigationTitle(file.title).navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
        }
        .foregroundStyle(theme.primary).tint(theme.accent)
        .preferredColorScheme(theme.scheme)
        .task(id: revision) {
            await read.load(current: { device.online && device.threadID.map { Data($0.utf8) } == route.id }) {
                try await device.mobileRead(Request(action: "explore", session: route.session, text: "preview",
                                                    generation: file.previewID))
            }
        }
    }

    @ViewBuilder private func preview(_ value: ExplorePreview.Content) -> some View {
        if value.kind == "image" {
            if let image = image(value.content) {
                Image(decorative: image, scale: 1).resizable().scaledToFit().accessibilityLabel("Embedded image")
            } else {
                ContentUnavailableView("Image unavailable", systemImage: "photo")
            }
        } else {
            VStack(alignment: .leading, spacing: 8) {
                if value.truncated == true { Text("Preview shortened").font(.caption).foregroundStyle(theme.secondary) }
                ScrollView(.horizontal) {
                    if value.kind == "diff" {
                        Text(diff(value.content))
                    } else {
                        Text(verbatim: value.content)
                    }
                }.font(.callout.monospaced()).textSelection(.enabled)
                    .padding(12).background(theme.surface, in: RoundedRectangle(cornerRadius: 12))
            }.frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func diff(_ value: String) -> AttributedString {
        var output = AttributedString()
        for (index, line) in value.split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
            if index > 0 { output += AttributedString("\n") }
            var rendered = AttributedString(String(line))
            if line.hasPrefix("+") { rendered.foregroundColor = theme.accent }
            if line.hasPrefix("-") { rendered.foregroundColor = theme.warning }
            output += rendered
        }
        return output
    }

    private func image(_ value: String) -> CGImage? {
        guard value.utf8.count <= 32_002, let data = Data(base64Encoded: value),
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetCount(source) == 1,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int, (1...4096).contains(width),
              let height = properties[kCGImagePropertyPixelHeight] as? Int, (1...4096).contains(height),
              width * height <= 4_194_304 else { return nil }
        let options = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                       kCGImageSourceThumbnailMaxPixelSize: 1200] as [CFString: Any]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }
}
