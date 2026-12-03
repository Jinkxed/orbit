// orbit-speech: on-device transcription of one utterance for Orbit's turn-by-turn voice.
//
// Reads raw PCM on stdin (16 kHz, mono, signed 16-bit little endian) and transcribes it with the Speech
// framework's SpeechTranscriber (macOS 26). Writes one JSON object per line on stdout:
//   {"type":"preparing"}              the locale's speech model is downloading (first use only)
//   {"type":"ready"}                  the model is loaded and audio is being consumed
//   {"type":"partial","text":"..."}   the text so far: finalized text plus the current volatile guess
//   {"type":"final","text":"..."}     once, after stdin closes and the analyzer finalizes; exit 0 follows
//   {"type":"error","message":"..."}  on failure; a nonzero exit follows
//
// Build: node scripts/build-speech.mjs (swiftc -parse-as-library -O).

import AVFoundation
import Foundation
import Speech

/// The input format Orbit streams: 16 kHz mono Int16, interleaved (STT_SAMPLE_RATE in src/shared/voice.ts).
let inputSampleRate = 16_000.0

/// Serializes stdout so lines from the results task and the main task never interleave.
let outLock = NSLock()

func emit(_ object: [String: String]) {
  guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes]) else { return }
  outLock.lock()
  defer { outLock.unlock() }
  FileHandle.standardOutput.write(data + Data([0x0A]))
}

struct HelperError: Error, CustomStringConvertible {
  let description: String
}

/// Turns stdin bytes into buffers in the analyzer's format; keeps a stray odd byte for the next chunk.
final class PCMConverter {
  let source: AVAudioFormat
  let target: AVAudioFormat
  let converter: AVAudioConverter?
  private var carry = Data()

  init(target: AVAudioFormat) throws {
    guard let source = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: inputSampleRate, channels: 1, interleaved: true) else {
      throw HelperError(description: "Could not describe the input audio format")
    }
    self.source = source
    self.target = target
    if source == target {
      converter = nil
    } else {
      guard let c = AVAudioConverter(from: source, to: target) else {
        throw HelperError(description: "Could not convert audio to \(target)")
      }
      converter = c
    }
  }

  func convert(_ chunk: Data) throws -> AVAudioPCMBuffer? {
    var bytes = carry + chunk
    let usable = bytes.count - bytes.count % 2
    carry = usable < bytes.count ? bytes.suffix(from: usable) : Data()
    bytes = bytes.prefix(usable)
    let frames = AVAudioFrameCount(usable / 2)
    if frames == 0 { return nil }
    guard let input = AVAudioPCMBuffer(pcmFormat: source, frameCapacity: frames) else { return nil }
    input.frameLength = frames
    bytes.withUnsafeBytes { raw in
      if let dst = input.int16ChannelData?[0], let src = raw.baseAddress {
        memcpy(dst, src, usable)
      }
    }
    guard let converter else { return input }

    let ratio = target.sampleRate / source.sampleRate
    let capacity = AVAudioFrameCount((Double(frames) * ratio).rounded(.up)) + 32
    guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return nil }
    var fed = false
    var error: NSError?
    let status = converter.convert(to: output, error: &error) { _, inputStatus in
      if fed {
        inputStatus.pointee = .noDataNow
        return nil
      }
      fed = true
      inputStatus.pointee = .haveData
      return input
    }
    if status == .error { throw HelperError(description: error?.localizedDescription ?? "Audio conversion failed") }
    return output.frameLength > 0 ? output : nil
  }
}

/// Reads stdin on its own thread (a blocking read must not hold a cooperative task thread) and hands each chunk on.
func readStdin(_ onChunk: @escaping @Sendable (Data) -> Void, onEnd: @escaping @Sendable () -> Void) {
  let thread = Thread {
    let size = 8192
    let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: size)
    defer { buffer.deallocate() }
    while true {
      let n = read(STDIN_FILENO, buffer, size)
      if n > 0 {
        onChunk(Data(bytes: buffer, count: n))
      } else if n == 0 || errno != EINTR {
        break
      }
    }
    onEnd()
  }
  thread.start()
}

func run() async throws {
  let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale.current) ?? Locale(identifier: "en-US")
  // Without fastResults the volatile results all arrive only after the audio ends; with it, about once a second.
  let transcriber = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults], attributeOptions: [])

  // assetInstallationRequest returns a request even when the model is on disk, and running it costs about half a
  // second, so it runs only for a locale that is not installed yet.
  let installed = await SpeechTranscriber.installedLocales.contains { $0.identifier(.bcp47) == locale.identifier(.bcp47) }
  if !installed, let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
    emit(["type": "preparing"])
    try await request.downloadAndInstall()
  }

  guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
    throw HelperError(description: "No audio format is available for \(locale.identifier) transcription")
  }
  let converter = try PCMConverter(target: format)
  let analyzer = SpeechAnalyzer(modules: [transcriber])
  try await analyzer.prepareToAnalyze(in: format)

  let (inputs, continuation) = AsyncStream<AnalyzerInput>.makeStream()

  // Finalized segments accumulate; a volatile result is the current guess for the audio after them.
  let results = Task { () throws -> String in
    var finalized = ""
    for try await result in transcriber.results {
      let text = String(result.text.characters)
      if result.isFinal { finalized += text }
      let soFar = result.isFinal ? finalized : finalized + text
      emit(["type": "partial", "text": soFar.trimmingCharacters(in: .whitespacesAndNewlines)])
    }
    return finalized.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  try await analyzer.start(inputSequence: inputs)
  emit(["type": "ready"])

  // Conversion runs on the reader thread; the converter is only touched there.
  let failure = LockedError()
  let ended = AsyncStream<Void>.makeStream()
  readStdin({ chunk in
    do {
      if let buffer = try converter.convert(chunk) { continuation.yield(AnalyzerInput(buffer: buffer)) }
    } catch {
      failure.set(error)
    }
  }, onEnd: {
    continuation.finish()
    ended.continuation.finish()
  })
  for await _ in ended.stream {}
  if let error = failure.get() { throw error }

  try await analyzer.finalizeAndFinishThroughEndOfInput()
  let text = try await results.value
  emit(["type": "final", "text": text])
}

final class LockedError: @unchecked Sendable {
  private let lock = NSLock()
  private var error: Error?
  func set(_ e: Error) { lock.lock(); if error == nil { error = e }; lock.unlock() }
  func get() -> Error? { lock.lock(); defer { lock.unlock() }; return error }
}

extension PCMConverter: @unchecked Sendable {}

@main
struct OrbitSpeech {
  static func main() async {
    do {
      try await run()
      exit(0)
    } catch {
      emit(["type": "error", "message": (error as? HelperError)?.description ?? error.localizedDescription])
      exit(1)
    }
  }
}
