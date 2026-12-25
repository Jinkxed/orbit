import CoreGraphics
import SwiftUI

@MainActor @Observable final class MobileDraft {
    struct Version {
        let draft: MobileDraft
        fileprivate let revision: Int

        @MainActor func matches(_ current: MobileDraft) -> Bool {
            draft === current && revision == current.revision
        }
    }

    final class Item: Identifiable {
        let id = UUID()
        let file: MobileAttachment
        #if os(iOS)
        private(set) lazy var preview = file.isInlineImage ? thumbnail(file.data) : nil
        #endif

        init(file: MobileAttachment) { self.file = file }
    }

    // Match the Mac's JavaScript trim() when checking whether a task has text.
    private static let taskWhitespace = CharacterSet(
        charactersIn: "\t\n\u{000B}\u{000C}\r \u{00A0}\u{1680}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}"
    ).union(CharacterSet(charactersIn: "\u{2000}"..."\u{200A}"))

    fileprivate let isTask: Bool
    @ObservationIgnored private var revision = 0
    var text: String { didSet { revision &+= 1 } }
    private(set) var items: [Item] { didSet { revision &+= 1 } }
    private(set) var loading = false
    var isDictating = false
    var problem: String?

    init(text: String = "", items: [Item] = [], isTask: Bool = false) {
        self.isTask = isTask
        self.text = text
        self.items = items
    }

    var hasContent: Bool {
        let whitespace = isTask ? Self.taskWhitespace : .whitespacesAndNewlines
        return !text.trimmingCharacters(in: whitespace).isEmpty || (!isTask && !items.isEmpty)
    }

    var textWarning: String? {
        if text.utf16.count > 1000 {
            return isTask ? "Shorten your task to 1,000 characters." : "Shorten your message to 1,000 characters."
        }
        if isTask {
            // Keep the same ASCII control-character filter as task capture on the Mac.
            let invalid = text.utf8.contains { byte in
                switch byte {
                case 0x00...0x08, 0x0B...0x0C, 0x0E...0x1F, 0x7F: true
                default: false
                }
            }
            return invalid ? "Remove unsupported characters from your task." : nil
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("/") || trimmed.hasPrefix("!") { return "Use your Mac for commands starting with / or !." }
        if text.contains("\0") { return "Remove unsupported characters from your message." }
        return nil
    }

    var canSend: Bool { readyToSend && textWarning == nil }
    fileprivate var readyToSend: Bool { hasContent && !loading && !isDictating }
    var version: Version { Version(draft: self, revision: revision) }
    var images: [MobileAttachment]? { items.isEmpty ? nil : items.map(\.file) }

    func restoreIfEmpty(_ request: Request) {
        guard !hasContent, !loading, !isDictating, let text = request.text else { return }
        self.text = text
        items = (request.images ?? []).map(Item.init)
    }

    func remove(_ id: UUID) {
        items.removeAll { $0.id == id }
        problem = nil
    }

    #if os(iOS)
    func add(_ sources: [AttachmentSource]) async {
        guard !loading, !sources.isEmpty else { return }
        loading = true
        problem = nil
        defer { loading = false }

        for source in sources {
            guard items.count < MobileAttachment.countLimit else {
                problem = "At most 10 files per message."
                break
            }
            do {
                let remaining = MobileAttachment.totalLimit - items.reduce(0) { $0 + $1.file.data.count }
                let file = try await source.read(remaining)
                let item = Item(file: file)
                guard !file.isInlineImage || item.preview != nil else { throw AttachmentReadError.unreadable }
                items.append(item)
            } catch AttachmentReadError.oversized {
                problem = "Check the 5 MB image and 10 MB total limits."
            } catch is CancellationError {
                return
            } catch {
                problem = "An attached file could not be read."
            }
        }
    }
    #endif
}

enum PromptLayout {
    static let inset: CGFloat = 10
    static let margin: CGFloat = 14
    static let radius: CGFloat = 24

    static func height(editing: Bool, measured: CGFloat, lineHeight: CGFloat,
                       window: CGFloat?, available: CGFloat?) -> CGFloat {
        guard editing else { return max(44, ceil(lineHeight) + 2 * inset) }
        // Round away fractional line metrics and count soft wraps as well as returns.
        let lines = ((measured - 2 * inset) / lineHeight).rounded()
        let expanded = window.map { $0 / 2 } ?? measured
        let preferred = lines > 4 ? expanded : min(measured, expanded)
        return max(44, min(preferred, available ?? preferred))
    }
}

#if os(iOS)
import CoreTransferable
import ImageIO
import PhotosUI
import UniformTypeIdentifiers
import UIKit

private enum AttachmentReadError: Error { case unreadable, oversized }

struct AttachmentSource {
    let read: (Int) async throws -> MobileAttachment

    // Copy only the selected bytes, within the system-granted file URL's lifetime.
    nonisolated fileprivate static func file(_ url: URL, type: UTType?, name: String?, limit: Int) throws -> MobileAttachment {
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        let values = try url.resourceValues(forKeys: [.isRegularFileKey, .contentTypeKey])
        guard values.isRegularFile == true else { throw AttachmentReadError.unreadable }
        let type = type ?? values.contentType ?? UTType(filenameExtension: url.pathExtension)
        let mediaType = type?.preferredMIMEType ?? "application/octet-stream"
        let input = try FileHandle(forReadingFrom: url)
        defer { try? input.close() }
        let metadata = MobileAttachment(mediaType: mediaType, name: name ?? url.lastPathComponent, data: Data())
        let maxBytes = min(limit, metadata.sizeLimit)
        var data = Data()
        while let chunk = try input.read(upToCount: maxBytes + 1 - data.count), !chunk.isEmpty {
            data.append(chunk)
            guard data.count <= maxBytes else { throw AttachmentReadError.oversized }
        }
        if mediaType == "application/pdf" && !data.starts(with: Data("%PDF-".utf8)) {
            throw AttachmentReadError.unreadable
        }
        return MobileAttachment(mediaType: mediaType, name: metadata.name, data: data)
    }

    static func pickedFile(_ url: URL) -> Self {
        Self { limit in
            try await Task.detached { try file(url, type: nil, name: nil, limit: limit) }.value
        }
    }

    static func photo(_ item: PhotosPickerItem) -> Self {
        Self { limit in
            guard let photo = try await item.loadTransferable(type: PickedPhoto.self) else {
                throw AttachmentReadError.unreadable
            }
            guard photo.file.data.count <= limit else { throw AttachmentReadError.oversized }
            return photo.file
        }
    }

    static func pasted(_ item: NSItemProvider) -> Self {
        Self { limit in
            if let type = item.registeredContentTypes.first(where: { $0.conforms(to: .image) }) {
                let name = item.suggestedName ?? "Pasted image"
                return try await withCheckedThrowingContinuation { continuation in
                    _ = item.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, error in
                        continuation.resume(with: Result {
                            guard let url else { throw error ?? AttachmentReadError.unreadable }
                            return try file(url, type: type, name: name, limit: limit)
                        })
                    }
                }
            }
            return try await withCheckedThrowingContinuation { continuation in
                item.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { value, error in
                    continuation.resume(with: Result {
                        let url = value as? URL ?? (value as? Data).flatMap { URL(dataRepresentation: $0, relativeTo: nil) }
                        guard let url, url.isFileURL else { throw error ?? AttachmentReadError.unreadable }
                        return try file(url, type: nil, name: nil, limit: limit)
                    })
                }
            }
        }
    }
}

private struct PickedPhoto: Transferable {
    let file: MobileAttachment

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { received in
            let url = received.file
            let type = UTType(filenameExtension: url.pathExtension)
            let mediaType = type?.preferredMIMEType ?? "application/octet-stream"
            let photo = MobileAttachment(mediaType: mediaType, name: "Photo", data: Data())
            if photo.isInlineImage,
               let original = try? AttachmentSource.file(url, type: type, name: "Photo", limit: photo.sizeLimit) {
                return PickedPhoto(file: original)
            }
            // HEIC and large photos become a bounded JPEG. ImageIO downsamples before making a bitmap.
            guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
                  let image = thumbnail(from: source, maxPixels: 2400) else { throw AttachmentReadError.unreadable }
            let jpeg = NSMutableData()
            guard let destination = CGImageDestinationCreateWithData(jpeg, UTType.jpeg.identifier as CFString, 1, nil) else {
                throw AttachmentReadError.unreadable
            }
            CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
            guard CGImageDestinationFinalize(destination), jpeg.length <= MobileAttachment.imageLimit else {
                throw AttachmentReadError.oversized
            }
            return PickedPhoto(file: MobileAttachment(mediaType: "image/jpeg", name: "Photo", data: jpeg as Data))
        }
    }
}

private func thumbnail(_ bytes: Data) -> CGImage? {
    guard let source = CGImageSourceCreateWithData(bytes as CFData, nil) else { return nil }
    return thumbnail(from: source, maxPixels: 144)
}

private func thumbnail(from source: CGImageSource, maxPixels: Int) -> CGImage? {
    CGImageSourceCreateThumbnailAtIndex(source, 0, [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: maxPixels,
    ] as CFDictionary)
}

private struct PromptEditor: UIViewRepresentable {
    @Environment(\.orbitTheme) private var theme
    @Environment(\.isEnabled) private var isEnabled
    let draft: MobileDraft
    let editing: Bool

    final class Coordinator: NSObject, UITextViewDelegate {
        let draft: MobileDraft
        init(_ draft: MobileDraft) { self.draft = draft }

        func textViewDidChange(_ textView: UITextView) {
            draft.text = textView.text
            textView.invalidateIntrinsicContentSize()
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(draft) }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.delegate = context.coordinator
        view.backgroundColor = .clear
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.textContainer.lineFragmentPadding = 0
        view.textContainerInset = UIEdgeInsets(top: PromptLayout.inset, left: 0, bottom: PromptLayout.inset, right: 0)
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        let limit = editing ? 0 : 1
        if view.textContainer.maximumNumberOfLines != limit {
            view.textContainer.maximumNumberOfLines = limit
            view.textContainer.lineBreakMode = editing ? .byWordWrapping : .byTruncatingTail
            view.isScrollEnabled = editing
            view.invalidateIntrinsicContentSize()
        }
        view.isEditable = isEnabled
        view.textColor = UIColor(theme.primary)
        // Only replace the text for external edits, such as inserting dictation.
        // Reassigning it on refresh moves the selection and scrolls back to the caret.
        if view.text != draft.text {
            view.text = draft.text
            view.invalidateIntrinsicContentSize()
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView view: UITextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0, let font = view.font else { return nil }
        if !editing {
            return CGSize(width: width, height: PromptLayout.height(
                editing: false, measured: 0, lineHeight: font.lineHeight, window: nil, available: nil))
        }
        let fiveLines = ceil(5 * font.lineHeight) + 2 * PromptLayout.inset
        let measured = view.sizeThatFits(CGSize(width: width, height: fiveLines)).height
        let height = PromptLayout.height(editing: true, measured: measured, lineHeight: font.lineHeight,
                                         window: view.window?.bounds.height, available: proposal.height)
        return CGSize(width: width, height: height)
    }
}

// Follow the field as it grows, then turn out to meet the full-width footer.
private struct PromptRim: Shape {
    static let width: CGFloat = 6
    static let base: CGFloat = 8

    func path(in rect: CGRect) -> Path {
        let turn = PromptLayout.margin - Self.width
        let radius = PromptLayout.radius + Self.width
        let left = rect.minX + turn, right = rect.maxX - turn
        var path = Path()
        path.move(to: CGPoint(x: rect.minX, y: rect.maxY))
        path.addArc(tangent1End: CGPoint(x: left, y: rect.maxY), tangent2End: CGPoint(x: left, y: rect.minY), radius: turn)
        path.addArc(tangent1End: CGPoint(x: left, y: rect.minY), tangent2End: CGPoint(x: right, y: rect.minY), radius: radius)
        path.addArc(tangent1End: CGPoint(x: right, y: rect.minY), tangent2End: CGPoint(x: right, y: rect.maxY), radius: radius)
        path.addArc(tangent1End: CGPoint(x: right, y: rect.maxY), tangent2End: CGPoint(x: rect.maxX, y: rect.maxY), radius: turn)
        path.closeSubpath()
        return path
    }
}

struct MessageComposer: View {
    @Environment(\.orbitTheme) private var theme
    private enum Picker { case photos, files }

    let draft: MobileDraft
    let prompt: String
    let sendLabel: String
    let editing: FocusState<Bool>.Binding
    let locked: Bool
    let supportsAttachments: Bool
    /// Whether the Mac can take attachments at all. A newer Mac can still refuse them here, as while a session works.
    let macTakesAttachments: Bool
    let sendAllowed: Bool
    var hasKeyboardDismiss = false
    let send: () -> Void
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.verticalSizeClass) private var height
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL
    @Environment(\.mobilePlayback) private var playback
    @State private var dictation = MobileDictation(source: OnDeviceSpeech())
    @State private var showingOptions = false
    @State private var nextPicker: Picker?
    @State private var pickingFiles = false
    @State private var pickingPhotos = false
    @State private var photos: [PhotosPickerItem] = []

    private var canAdd: Bool {
        !locked && !draft.isDictating && !draft.loading && draft.items.count < MobileAttachment.countLimit
    }

    private var canSend: Bool {
        sendAllowed && !locked && draft.canSend && (supportsAttachments || draft.items.isEmpty)
    }

    var body: some View {
        let textWarning = draft.textWarning
        let renderedCanSend = sendAllowed && !locked && draft.readyToSend &&
            textWarning == nil && (supportsAttachments || draft.items.isEmpty)
        return VStack(alignment: .leading, spacing: 4) {
            if !draft.items.isEmpty { previews }
            dictationStatus
            if draft.loading { ProgressView("Reading attachments…").font(.footnote) }
            if let problem = draft.problem {
                Text(verbatim: problem).font(.footnote).foregroundStyle(theme.warning)
            }
            // A validation change while typing should resize the space above the field.
            if let warning = !macTakesAttachments && !draft.items.isEmpty
                ? "Update Orbit on your Mac to send attachments." : textWarning {
                Text(verbatim: warning).font(.footnote).foregroundStyle(theme.warning)
            }
            HStack(alignment: .bottom, spacing: 2) {
                if supportsAttachments {
                    Button {
                        playback?.stop()
                        editing.wrappedValue = false
                        showingOptions = true
                    } label: {
                        circle("plus", foreground: canAdd ? theme.primary : theme.secondary, background: theme.surface)
                    }
                    .accessibilityLabel("Add attachment")
                    .disabled(!canAdd)
                }
                PromptEditor(draft: draft, editing: editing.wrappedValue)
                    .focused(editing)
                    .disabled(locked)
                    .overlay(alignment: .topLeading) {
                        if draft.text.isEmpty {
                            Text(type.isAccessibilitySize && !draft.isTask ? "Message" : prompt)
                                .lineLimit(1)
                                .foregroundStyle(theme.secondary)
                                .padding(.top, PromptLayout.inset)
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                    }
                    .padding(.leading, supportsAttachments ? 0 : 10)
                    .accessibilityLabel(draft.isTask ? prompt : "Message")
                if height == .compact && editing.wrappedValue && !hasKeyboardDismiss { dismissKeyboard }
                microphone
                Button {
                    guard canSend else { return }
                    dictation.cancel()
                    editing.wrappedValue = false
                    send()
                } label: {
                    circle("arrow.up", foreground: renderedCanSend ? theme.canvas : theme.secondary,
                           background: renderedCanSend ? theme.accent : theme.surface)
                }
                .accessibilityLabel(sendLabel)
                .disabled(!renderedCanSend)
            }
            .overlay(alignment: .topTrailing) {
                // A tall draft can leave no transcript to drag down to dismiss the keyboard.
                if height != .compact && editing.wrappedValue && !hasKeyboardDismiss {
                    ViewThatFits(in: .vertical) {
                        dismissKeyboard.padding(.bottom, 44)
                        Color.clear.allowsHitTesting(false)
                    }
                }
            }
            .padding(3)
            .background(theme.surface, in: RoundedRectangle(cornerRadius: PromptLayout.radius))
            .overlay {
                RoundedRectangle(cornerRadius: PromptLayout.radius)
                    .strokeBorder(editing.wrappedValue ? theme.accent.opacity(0.55) : theme.border)
                    .allowsHitTesting(false)
            }
            .padding(.top, PromptRim.width)
            .padding(.bottom, PromptRim.base)
            .background {
                VStack(spacing: 0) {
                    PromptRim().fill(theme.footer)
                    Color.clear.frame(height: PromptRim.base).background(theme.footer)
                }
                .padding(.horizontal, -PromptLayout.margin)
                .allowsHitTesting(false)
            }
            .layoutPriority(1)
        }
        .buttonStyle(.plain)
        .onDisappear { dictation.cancel() }
        .onChange(of: ObjectIdentifier(draft)) { _, _ in dictation.cancel() }
        // Sheets can cover this view without unmounting it or deactivating the scene.
        .onChange(of: locked || !isEnabled) { _, blocked in
            if blocked { dictation.cancel() }
        }
        .onChange(of: scenePhase) { _, phase in
            // Permission alerts may make the scene inactive while access is being requested.
            if phase == .background { dictation.cancel() }
            else if phase == .inactive { dictation.interrupt() }
        }
        .onChange(of: dictation.phase) { _, phase in
            switch phase {
            case .recording: AccessibilityNotification.Announcement("Recording").post()
            case .review: AccessibilityNotification.Announcement("Dictation ready to use").post()
            default: break
            }
        }
        .onChange(of: dictation.notice) { _, notice in
            if let notice { AccessibilityNotification.Announcement(notice.message).post() }
        }
        .sheet(isPresented: $showingOptions, onDismiss: openPicker) { options }
        .fileImporter(isPresented: $pickingFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            switch result {
            case .success(let urls): Task { await draft.add(urls.map(AttachmentSource.pickedFile)) }
            case .failure: draft.problem = "An attached file could not be read."
            }
        }
        .photosPicker(isPresented: $pickingPhotos, selection: $photos,
                      maxSelectionCount: max(1, MobileAttachment.countLimit - draft.items.count),
                      matching: .images, preferredItemEncoding: .compatible)
        .onChange(of: photos) { _, selection in
            guard !selection.isEmpty else { return }
            photos = []
            Task { await draft.add(selection.map(AttachmentSource.photo)) }
        }
    }

    private var dismissKeyboard: some View {
        Button { editing.wrappedValue = false } label: {
            circle("chevron.down", foreground: theme.secondary, background: theme.surface)
        }
        .accessibilityLabel("Dismiss keyboard")
    }

    private var microphone: some View {
        let recording = dictation.phase == .recording
        let enabled = !locked && scenePhase == .active && (recording || !draft.isDictating)
        let foreground = enabled ? theme.primary : theme.secondary
        return Button {
            guard enabled, isEnabled else { return }
            playback?.stop()
            if recording {
                dictation.stop(for: draft)
            } else {
                editing.wrappedValue = false
                dictation.start(for: draft)
            }
        } label: {
            circle(recording ? "stop.fill" : "mic", foreground: recording ? .white : foreground,
                   background: recording ? .red : theme.surface)
        }
        .accessibilityLabel(recording ? "Stop recording" : "Dictate message")
        .accessibilityIdentifier(recording ? "composer.voice.stop" : "composer.voice.mic")
        .disabled(!enabled)
    }

    @ViewBuilder private var dictationStatus: some View {
        if dictation.phase != .idle {
            VStack(alignment: .leading, spacing: 2) {
                Group {
                    switch dictation.phase {
                    case .recording:
                        Label("Recording", systemImage: "record.circle.fill").foregroundStyle(.red)
                    case .requesting: ProgressView("Requesting access…")
                    case .finishing: ProgressView("Transcribing on iPhone…")
                    case .review: Text("Dictated text").fontWeight(.semibold)
                    case .idle: EmptyView()
                    }
                }
                .accessibilityIdentifier("composer.voice.status")
                if dictation.phase == .review {
                    ScrollView {
                        Text(verbatim: dictation.transcript)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .accessibilityIdentifier("composer.voice.transcript")
                    }
                    .scrollBounceBehavior(.basedOnSize)
                    .frame(maxHeight: 100)
                }
                let actions = type.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
                    : AnyLayout(HStackLayout(spacing: 18))
                actions {
                    if dictation.phase == .review {
                        Button {
                            guard !locked, scenePhase == .active else { return }
                            dictation.useText(in: draft)
                        } label: {
                            voiceAction("Use text", color: theme.accent)
                        }
                        .accessibilityIdentifier("composer.voice.use")
                        .disabled(locked || scenePhase != .active)
                    }
                    Button { dictation.cancel() } label: {
                        voiceAction("Cancel dictation", color: theme.secondary)
                    }
                    .accessibilityIdentifier("composer.voice.cancel")
                }
            }
            .font(.subheadline)
            .padding(.horizontal, 12)
            .padding(.top, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(theme.surface, in: RoundedRectangle(cornerRadius: 14))
        } else if let notice = dictation.notice {
            VStack(alignment: .leading, spacing: 0) {
                Text(verbatim: notice.message)
                    .foregroundStyle(notice == .ready ? theme.secondary : theme.warning)
                    .accessibilityIdentifier("composer.voice.notice")
                if notice.opensSettings {
                    Button {
                        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                    } label: {
                        voiceAction("Open Settings", color: theme.accent)
                    }
                    .accessibilityIdentifier("composer.voice.settings")
                }
            }
            .font(.footnote)
            .padding(.horizontal, 10)
        }
    }

    private func voiceAction(_ title: LocalizedStringKey, color: Color) -> some View {
        Text(title).fontWeight(.semibold).foregroundStyle(color)
            .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
    }

    private func circle(_ symbol: String, foreground: Color, background: Color) -> some View {
        Image(systemName: symbol)
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(foreground)
            .frame(width: 34, height: 34)
            .background(background, in: Circle())
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
    }

    private var previews: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                ForEach(draft.items) { item in
                    HStack(spacing: 6) {
                        if let image = item.preview {
                            Image(uiImage: UIImage(cgImage: image))
                                .resizable().scaledToFill().frame(width: 36, height: 36)
                                .clipped().cornerRadius(6)
                                .accessibilityLabel(Text(verbatim: item.file.name))
                        } else {
                            Label(item.file.name, systemImage: "doc")
                                .lineLimit(1).frame(maxWidth: 150)
                        }
                        Button { draft.remove(item.id) } label: {
                            Image(systemName: "xmark.circle.fill").frame(width: 44, height: 44)
                        }
                        .accessibilityLabel("Remove \(item.file.name)")
                        .disabled(locked)
                    }
                    .foregroundStyle(theme.primary)
                    .padding(.leading, 6).background(theme.surface, in: RoundedRectangle(cornerRadius: 8))
                    .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(theme.border).allowsHitTesting(false) }
                }
            }
        }
        .scrollIndicators(.hidden)
    }

    private var options: some View {
        NavigationStack {
            List {
                Button("Photos", systemImage: "photo.on.rectangle") { choose(.photos) }
                    .listRowBackground(theme.surface)
                Button("Files", systemImage: "folder") { choose(.files) }
                    .listRowBackground(theme.surface)
                PasteButton(supportedContentTypes: [.image, .fileURL]) { items in
                    let sources = items.map(AttachmentSource.pasted)
                    showingOptions = false
                    Task { await draft.add(sources) }
                }.listRowBackground(theme.surface)
            }
            .scrollContentBackground(.hidden)
            .background(theme.canvas)
            .buttonStyle(.automatic)
            .disabled(!supportsAttachments || !canAdd)
            .navigationTitle("Add attachment")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Cancel") { showingOptions = false } }
        }
        .tint(theme.accent)
        .preferredColorScheme(theme.scheme)
        .presentationDetents([.medium, .large])
    }

    private func choose(_ picker: Picker) {
        nextPicker = picker
        showingOptions = false
    }

    private func openPicker() {
        defer { nextPicker = nil }
        guard supportsAttachments, canAdd else { return }
        switch nextPicker {
        case .photos: pickingPhotos = true
        case .files: pickingFiles = true
        case nil: break
        }
    }
}
#endif
