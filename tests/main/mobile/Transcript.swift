import SwiftUI

extension ResultPage {
    func detail(at index: Int) -> MessageDetail? {
        guard let details, details.indices.contains(index) else { return nil }
        return details[index]
    }
}

#if os(iOS)
private struct SwipeExclusions: PreferenceKey {
    static let defaultValue: [CGRect] = []

    static func reduce(value: inout [CGRect], nextValue: () -> [CGRect]) {
        value.append(contentsOf: nextValue())
    }
}

struct SessionSwipe: ViewModifier {
    let back: () -> Void
    @State private var exclusions: [CGRect] = []
    // GestureState can reset before onEnded, so keep the initial hit test in State.
    @GestureState private var dragging = false
    @State private var origin: SessionDrag?

    func body(content: Content) -> some View {
        content
            .onPreferenceChange(SwipeExclusions.self) { exclusions = $0 }
            .simultaneousGesture(DragGesture(minimumDistance: 0, coordinateSpace: .global)
                .updating($dragging) { drag, dragging, _ in
                    // Live messages can move a code block or table before the finger lifts.
                    if !dragging {
                        origin = SessionDrag(start: drag.startLocation, excluding: exclusions)
                        dragging = true
                    }
                }
                .onEnded { drag in
                    if origin?.returnsToBoard(drag.translation) == true { back() }
                })
    }
}
#endif

extension View {
    // Leave horizontal drags to the editor and scrollable Markdown.
    func reservesHorizontalDrag() -> some View {
        #if os(iOS)
        background {
            GeometryReader { proxy in
                Color.clear.preference(key: SwipeExclusions.self, value: [proxy.frame(in: .global)])
            }
        }
        #else
        self
        #endif
    }
}

#if os(iOS)
struct PhoneTranscript<Row: Equatable, Content: View>: View {
    @Environment(\.orbitTheme) private var theme
    private typealias Layout = TranscriptLayout<WriteTarget>

    let incoming: TranscriptHistory<Row>
    let approval: WriteTarget?
    @ViewBuilder let content: (CGFloat, [Row]) -> Content

    @State private var layout: Layout?
    @State private var presented: TranscriptHistory<Row>?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private enum Space: Hashable { case viewport }

    private struct LayoutPreference: PreferenceKey {
        static var defaultValue: Layout? { nil }

        static func reduce(value: inout Layout?, nextValue: () -> Layout?) {
            value = nextValue() ?? value
        }
    }

    var body: some View {
        let visible = incoming.visible(keeping: presented, whileReading: approval == nil && layout?.atBottom == false)
        let hasDeferredHistory = visible != incoming
        GeometryReader { viewport in
            ScrollViewReader { scroll in
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        edge(.top)
                        content(max(0, viewport.size.height - 2 * Layout.edgeHeight), visible.rows)
                        edge(.bottom)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 20)
                    .background {
                        GeometryReader { transcript in
                            Color.clear.preference(key: LayoutPreference.self, value:
                                Layout(messageCount: visible.rows.count, revision: visible.revision, approval: approval,
                                       viewportHeight: viewport.size.height,
                                       content: transcript.frame(in: .named(Space.viewport)),
                                       hasDeferredHistory: hasDeferredHistory))
                        }
                    }
                }
                .coordinateSpace(name: Space.viewport)
                .scrollBounceBehavior(.basedOnSize)
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: visible, initial: true) { _, current in presented = current }
                .onPreferenceChange(LayoutPreference.self) { next in
                    guard let next, next.viewportHeight > 0, next != layout else { return }
                    let destination = next.destination(from: layout)
                    // Save the live rows before updating layout. A taller page can
                    // otherwise look like a scroll back before onChange runs.
                    let reachedHeldEnd = next.atBottom && hasDeferredHistory
                    if reachedHeldEnd || destination == .bottom {
                        presented = incoming
                    }
                    layout = next
                    if let destination {
                        scroll.scrollTo(destination, anchor: destination == .top ? .top : .bottom)
                    }
                }
                .overlay(alignment: .bottomTrailing) {
                    if !visible.rows.isEmpty, approval == nil, hasDeferredHistory || layout?.showsLatest == true {
                        Button {
                            // Reaching the held window’s end releases it before jumping to the live end.
                            withAnimation(reduceMotion || hasDeferredHistory ? nil : .easeOut(duration: 0.2)) {
                                scroll.scrollTo(Layout.Destination.bottom, anchor: .bottom)
                            }
                        } label: {
                            Label("Latest", systemImage: "arrow.down")
                                .font(.footnote.weight(.semibold))
                                .padding(.horizontal, 14)
                                .frame(minHeight: 44)
                                .background { Capsule().fill(theme.canvas).overlay { Capsule().fill(theme.surface) } }
                                .overlay { Capsule().strokeBorder(theme.border) }
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(theme.accent)
                        .accessibilityLabel("Jump to latest message")
                        .padding([.trailing, .bottom], 12)
                    }
                }
            }
        }
    }

    private func edge(_ destination: Layout.Destination) -> some View {
        Color.clear.frame(height: Layout.edgeHeight)
            .id(destination)
            .accessibilityHidden(true)
    }
}
#endif

struct TranscriptContent: View {
    let message: String
    let detail: MessageDetail?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let blocks = detail?.markdown, !blocks.isEmpty {
                MarkdownBlocks(blocks: blocks)
            } else if !message.isEmpty {
                Text(verbatim: message).lineSpacing(4)
            }
            if let images = detail?.images, images > 0 {
                Label(images == 1 ? "Attached image" : "\(images) attached images", systemImage: "photo")
                    .font(.footnote)
            }
            if let files = detail?.files {
                ForEach(Array(files.enumerated()), id: \.offset) { _, file in
                    Label(file, systemImage: "doc").font(.footnote)
                }
            }
        }
        .font(.body)
        .textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
    }
}

private struct MarkdownBlocks: View {
    let blocks: [MarkdownBlock]

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                MarkdownBlockView(block: block)
            }
        }
    }
}

private struct MarkdownBlockView: View {
    @Environment(\.orbitTheme) private var theme
    let block: MarkdownBlock
    @State private var expanded = false

    var body: some View {
        switch block.t {
        case "h":
            Text(inline(block.c))
                .font(block.level == 1 ? .title2.bold() : .headline)
                .accessibilityAddTraits(.isHeader)
        case "code":
            VStack(alignment: .leading, spacing: 6) {
                if let language = block.lang, !language.isEmpty {
                    Text(verbatim: language).font(.caption).foregroundStyle(theme.secondary)
                }
                ScrollView(.horizontal) {
                    Text(verbatim: block.v ?? "")
                        .font(.system(.callout, design: .monospaced))
                        .fixedSize()
                }
                .reservesHorizontalDrag()
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.quaternary, in: RoundedRectangle(cornerRadius: 8))
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Code block")
        case "list":
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array((block.items ?? []).enumerated()), id: \.offset) { index, item in
                    HStack(alignment: .top, spacing: 8) {
                        Text(block.ordered == true ? "\((block.start ?? 1) + index)." : "•")
                            .monospacedDigit().foregroundStyle(theme.secondary)
                        MarkdownBlocks(blocks: item)
                    }
                }
            }
        case "quote":
            MarkdownBlocks(blocks: block.c ?? [])
                .foregroundStyle(theme.secondary)
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Rectangle().fill(.tertiary).frame(width: 3) }
        case "hr":
            Divider()
        case "table":
            ScrollView(.horizontal) {
                Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 1) {
                    tableRow(block.head ?? [], header: true)
                    ForEach(Array((block.rows ?? []).enumerated()), id: \.offset) { _, row in
                        tableRow(row, header: false)
                    }
                }
            }
            .reservesHorizontalDrag()
            .background(.quaternary, in: RoundedRectangle(cornerRadius: 8))
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Table")
        case "details":
            DisclosureGroup(isExpanded: $expanded) {
                MarkdownBlocks(blocks: block.c ?? []).padding(.top, 8)
            } label: {
                if let summary = block.summary, !summary.isEmpty { Text(inline(summary)) }
                else { Text("Details") }
            }
            .onAppear { expanded = block.open == true }
        default:
            Text(inline(block.c)).lineSpacing(4)
        }
    }

    private func tableRow(_ cells: [[MarkdownBlock]], header: Bool) -> some View {
        GridRow {
            ForEach(Array(cells.enumerated()), id: \.offset) { index, cell in
                let align = block.align.flatMap { $0.indices.contains(index) ? $0[index] : nil }
                Text(inline(cell))
                    .font(header ? .subheadline.bold() : .subheadline)
                    .multilineTextAlignment(align == "right" ? .trailing : (align == "center" ? .center : .leading))
                    .frame(minWidth: 56, idealWidth: 132, maxWidth: 180, alignment: align == "right" ? .trailing :
                            (align == "center" ? .center : .leading))
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(8)
                    .background(header ? theme.primary.opacity(0.08) : .clear)
            }
        }
    }
}

private func inline(_ nodes: [MarkdownBlock]?, intent: InlinePresentationIntent = []) -> AttributedString {
    var result = AttributedString()
    for node in nodes ?? [] {
        var run = AttributedString(node.v ?? "")
        switch node.t {
        case "br": run = AttributedString("\n")
        case "strong": run = inline(node.c, intent: intent.union(.stronglyEmphasized))
        case "em": run = inline(node.c, intent: intent.union(.emphasized))
        case "del":
            run = inline(node.c, intent: intent)
            run.strikethroughStyle = .single
        case "code":
            run.font = .system(.body, design: .monospaced)
            run.inlinePresentationIntent = intent
        case "link":
            run = inline(node.c, intent: intent)
            if let href = node.href, let url = webLink(href) { run.link = url }
        case "image":
            run = AttributedString(node.alt.flatMap { $0.isEmpty ? nil : $0 } ?? "Image")
            run.inlinePresentationIntent = intent
        default: run.inlinePresentationIntent = intent
        }
        result += run
    }
    return result
}

private func webLink(_ value: String) -> URL? {
    guard !value.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
          let url = URL(string: value), let scheme = url.scheme?.lowercased(),
          ["https", "http"].contains(scheme), url.host?.isEmpty == false,
          url.user == nil, url.password == nil else { return nil }
    return url
}
