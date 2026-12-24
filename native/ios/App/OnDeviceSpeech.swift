#if os(iOS)
import AVFoundation
import Speech

@MainActor final class OnDeviceSpeech: DictationSource {
    private var recognizer: SFSpeechRecognizer?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var engine: AVAudioEngine?
    private var input: AVAudioInputNode?
    private var observers: [NSObjectProtocol] = []
    private var audioActive = false

    var access: DictationAccess {
        switch SFSpeechRecognizer.authorizationStatus() {
        case .notDetermined: return .request
        case .denied: return .unavailable(.speechDenied)
        case .authorized: break
        default: return .unavailable(.unavailable)
        }
        guard let recognizer = SFSpeechRecognizer(locale: .current),
              recognizer.supportsOnDeviceRecognition, recognizer.isAvailable else {
            return .unavailable(.unavailable)
        }
        switch AVAudioApplication.shared.recordPermission {
        case .granted: return .authorized
        case .undetermined: return .request
        default: return .unavailable(.microphoneDenied)
        }
    }

    func requestAccess() async throws {
        if SFSpeechRecognizer.authorizationStatus() == .notDetermined {
            _ = await withCheckedContinuation { continuation in
                SFSpeechRecognizer.requestAuthorization { @Sendable status in
                    continuation.resume(returning: status)
                }
            }
        }
        try Task.checkCancellation()
        if case .request = access, SFSpeechRecognizer.authorizationStatus() == .authorized {
            _ = await AVAudioApplication.requestRecordPermission()
        }
    }

    func start(report: @escaping @MainActor @Sendable (Result<String, DictationNotice>) -> Void) throws {
        guard let recognizer = SFSpeechRecognizer(locale: .current),
              recognizer.supportsOnDeviceRecognition, recognizer.isAvailable else {
            throw DictationNotice.unavailable
        }
        let audio = AVAudioSession.sharedInstance()
        try audio.setCategory(.record, mode: .measurement)
        try audio.setActive(true)
        audioActive = true

        let engine = AVAudioEngine()
        self.engine = engine
        let node = engine.inputNode
        let format = node.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else { throw DictationNotice.unavailable }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.taskHint = .dictation
        self.recognizer = recognizer
        self.request = request
        task = recognizer.recognitionTask(with: request) { @Sendable result, error in
            if let result, result.isFinal {
                let text = result.bestTranscription.formattedString
                Task { @MainActor in report(.success(text)) }
            } else if error != nil {
                Task { @MainActor in report(.failure(.failed)) }
            }
        }
        Self.installTap(on: node, format: format, request: request)
        input = node
        observeInterruptions(engine: engine, report: report)
        engine.prepare()
        try engine.start()
    }

    nonisolated private static func installTap(on input: AVAudioInputNode, format: AVAudioFormat,
                                                request: SFSpeechAudioBufferRecognitionRequest) {
        // AVAudioEngine delivers these buffers on its audio thread.
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            request.append(buffer)
        }
    }

    func stop() {
        guard engine != nil else { return }
        releaseMicrophone()
        request?.endAudio()
    }

    func cancel() {
        stop()
        task?.cancel()
        task = nil
        request = nil
        recognizer = nil
    }

    private func releaseMicrophone() {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers.removeAll()
        engine?.stop()
        input?.removeTap(onBus: 0)
        input = nil
        engine = nil
        if audioActive {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            audioActive = false
        }
    }

    private func observeInterruptions(
        engine: AVAudioEngine,
        report: @escaping @MainActor @Sendable (Result<String, DictationNotice>) -> Void
    ) {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification,
                                            object: nil, queue: nil) { notification in
            let type = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            guard type == AVAudioSession.InterruptionType.began.rawValue else { return }
            Task { @MainActor in report(.failure(.interrupted)) }
        })
        observers.append(center.addObserver(forName: .AVAudioEngineConfigurationChange,
                                            object: engine, queue: nil) { _ in
            Task { @MainActor in report(.failure(.interrupted)) }
        })
        observers.append(center.addObserver(forName: AVAudioSession.mediaServicesWereLostNotification,
                                            object: nil, queue: nil) { _ in
            Task { @MainActor in report(.failure(.interrupted)) }
        })
    }
}
#endif
