// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. https://mozilla.org/MPL/2.0/
import AppKit
import AVFoundation
@preconcurrency import ScreenCaptureKit

struct CursorSample: Codable, Equatable {
    let seconds: Double
    let x: Double
    let y: Double
    let visible: Bool

    init(seconds: Double, point: CGPoint, bounds: CGRect) {
        self.seconds = seconds
        x = (point.x - bounds.minX) / bounds.width
        y = (point.y - bounds.minY) / bounds.height
        visible = x >= 0 && x < 1 && y >= 0 && y < 1
    }
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

let recordingFPS: CMTimeScale = 60

struct MovieError: LocalizedError {
    var errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

// ScreenCaptureKit can omit unchanged frames. Encode on an integer frame grid
// after capture so writer backpressure cannot make the saved timeline skip a tick.
@available(macOS 15, *)
func writeFixedRateMovie(source: URL, destination: URL, minimumDuration: CMTime = .zero) async throws {
    let asset = AVURLAsset(url: source)
    guard let track = try await asset.loadTracks(withMediaType: .video).first else {
        throw MovieError("The capture has no video track.")
    }
    let duration = try await track.load(.timeRange).end
    let size = try await track.load(.naturalSize)
    let reader = try AVAssetReader(asset: asset)
    let frames = AVAssetReaderTrackOutput(track: track, outputSettings: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    ])
    frames.alwaysCopiesSampleData = false
    reader.add(frames)
    guard reader.startReading(), var current = frames.copyNextSampleBuffer() else {
        throw reader.error ?? MovieError("The capture has no readable frames.")
    }

    let writer = try AVAssetWriter(outputURL: destination, fileType: .mp4)
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
        AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: Int(size.width),
        AVVideoHeightKey: Int(size.height), AVVideoCompressionPropertiesKey: [
            AVVideoExpectedSourceFrameRateKey: recordingFPS, AVVideoAllowFrameReorderingKey: false,
            AVVideoAverageBitRateKey: max(4_000_000, Int(size.width * size.height * 6))
        ]
    ])
    input.mediaTimeScale = recordingFPS
    let pixels = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: nil)
    writer.add(input)
    guard writer.startWriting() else { throw writer.error ?? MovieError("Cannot start the 60 fps encoder.") }
    defer { if writer.status == .writing { writer.cancelWriting() } }
    writer.startSession(atSourceTime: .zero)

    let end = CMTimeConvertScale(max(duration, minimumDuration), timescale: recordingFPS, method: .roundTowardPositiveInfinity)
    guard end.isNumeric, end.value > 0 else { throw MovieError("The recording duration is invalid.") }
    var next = frames.copyNextSampleBuffer()
    for index in 0..<end.value {
        let time = CMTime(value: index, timescale: recordingFPS)
        while let sample = next, CMTimeConvertScale(sample.presentationTimeStamp, timescale: recordingFPS,
                                                     method: .roundHalfAwayFromZero) <= time {
            current = sample
            next = frames.copyNextSampleBuffer()
        }
        if reader.status == .failed { throw reader.error ?? MovieError("Could not read the capture.") }
        while !input.isReadyForMoreMediaData {
            guard writer.status == .writing else { throw writer.error ?? MovieError("The 60 fps encoder stopped.") }
            try await Task.sleep(for: .milliseconds(2))
        }
        guard let buffer = current.imageBuffer, pixels.append(buffer, withPresentationTime: time) else {
            throw writer.error ?? MovieError("Could not encode frame " + String(index) + ".")
        }
    }
    writer.endSession(atSourceTime: end)
    input.markAsFinished()
    await writer.finishWriting()
    guard writer.status == .completed else { throw writer.error ?? MovieError("Could not finalize the movie.") }
}

@available(macOS 15, *)
@MainActor
final class Recorder: NSObject, SCRecordingOutputDelegate, SCStreamDelegate {
    var stream: SCStream?
    var timer: DispatchSourceTimer?
    var cursorFile: FileHandle?
    var recordingFolder: URL?
    var hostStart: CMTime?
    var stoppedDuration: CMTime = .zero
    var bounds = CGRect.zero
    let encoder = JSONEncoder()

    func start(parent: URL) async throws {
        let displays = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true).displays
        guard let display = displays.first(where: { $0.displayID == CGMainDisplayID() }) else {
            fail("The main display is unavailable.")
        }
        bounds = CGDisplayBounds(display.displayID)
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = SCStreamConfiguration()
        config.width = Int(filter.contentRect.width * CGFloat(filter.pointPixelScale))
        config.height = Int(filter.contentRect.height * CGFloat(filter.pointPixelScale))
        config.showsCursor = false
        // Capture at the display cadence; the saved movie has its own exact 60 Hz clock.
        config.minimumFrameInterval = .zero

        let folder = parent.appendingPathComponent("Recording-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        recordingFolder = folder
        let cursorURL = folder.appendingPathComponent("cursor.jsonl")
        try Data().write(to: cursorURL, options: .withoutOverwriting)
        cursorFile = try FileHandle(forWritingTo: cursorURL)
        let metadata: [String: Any] = ["version": 1, "video": "screen.mp4", "width": config.width,
                                       "height": config.height, "coordinates": "normalized-top-left"]
        try writeLine(JSONSerialization.data(withJSONObject: metadata))
        let movie = SCRecordingOutputConfiguration()
        movie.outputURL = folder.appendingPathComponent("capture.mp4")
        let output = SCRecordingOutput(configuration: movie, delegate: self)
        let stream = SCStream(filter: filter, configuration: config, delegate: self)
        self.stream = stream
        try stream.addRecordingOutput(output)
        try await stream.startCapture()
        print("Recording in " + folder.path + ". Press Return to stop.")
        DispatchQueue.global().async {
            _ = readLine() // EOF also requests an orderly stop.
            DispatchQueue.main.async {
                if let start = self.hostStart { self.stoppedDuration = CMClockGetTime(CMClockGetHostTimeClock()) - start }
                stream.stopCapture { error in
                    if let error { fail(error.localizedDescription) }
                }
            }
        }
    }

    func writeLine(_ data: Data) throws {
        try cursorFile?.write(contentsOf: data + Data([10]))
    }

    nonisolated func recordingOutputDidStartRecording(_ output: SCRecordingOutput) {
        DispatchQueue.main.async {
            FileHandle.standardOutput.write(Data("Recording started.\n".utf8))
            let timer = DispatchSource.makeTimerSource(queue: .main)
            self.timer = timer
            // Sample independently of video updates so a stationary desktop still records motion.
            let clock = CMClockGetHostTimeClock()
            let start = CMClockGetTime(clock).seconds
            let elapsed = output.recordedDuration.seconds
            let offset = elapsed.isFinite ? max(0, elapsed) : 0
            self.hostStart = CMTime(seconds: start - offset, preferredTimescale: 1_000_000_000)
            timer.schedule(deadline: .now(), repeating: .milliseconds(16))
            timer.setEventHandler {
                guard let point = CGEvent(source: nil)?.location else { return }
                let sample = CursorSample(seconds: CMClockGetTime(clock).seconds - start + offset,
                                          point: point, bounds: self.bounds)
                do { try self.writeLine(self.encoder.encode(sample)) }
                catch { fail(error.localizedDescription) }
            }
            timer.resume()
        }
    }

    nonisolated func recordingOutputDidFinishRecording(_ output: SCRecordingOutput) {
        DispatchQueue.main.async {
            self.timer?.cancel()
            do { try self.cursorFile?.close() }
            catch { fail(error.localizedDescription) }
            guard let folder = self.recordingFolder else { fail("Missing recording folder.") }
            let source = folder.appendingPathComponent("capture.mp4")
            let temporary = folder.appendingPathComponent("screen.partial.mp4")
            let duration = max(output.recordedDuration.isNumeric ? output.recordedDuration : .zero, self.stoppedDuration)
            Task {
                do {
                    try await writeFixedRateMovie(source: source, destination: temporary, minimumDuration: duration)
                    try FileManager.default.moveItem(at: temporary, to: folder.appendingPathComponent("screen.mp4"))
                    try? FileManager.default.removeItem(at: source)
                    print("Recording saved.")
                    exit(0)
                } catch {
                    try? FileManager.default.removeItem(at: temporary)
                    fail("Could not save at 60 fps. Original capture: " + source.path + "\n" + error.localizedDescription)
                }
            }
        }
    }

    nonisolated func recordingOutput(_ output: SCRecordingOutput, didFailWithError error: Error) {
        fail(error.localizedDescription)
    }

    nonisolated func stream(_ stream: SCStream, didStopWithError error: Error) {
        fail(error.localizedDescription)
    }
}

if CommandLine.arguments.dropFirst() == ["--test-coordinates"] {
    let display = CGRect(x: -1440, y: 120, width: 1440, height: 900)
    let center = CursorSample(seconds: 0.25, point: CGPoint(x: -720, y: 570), bounds: display)
    precondition(center.x == 0.5 && center.y == 0.5 && center.visible)
    precondition(!CursorSample(seconds: 1, point: CGPoint(x: 0, y: 120), bounds: display).visible)
    let data = try JSONEncoder().encode(center)
    let decoded = try JSONDecoder().decode(CursorSample.self, from: data)
    precondition(decoded == center)
    print("Cursor coordinates and serialization passed.")
} else if CommandLine.arguments.count == 4 && CommandLine.arguments[1] == "--finalize" {
    guard #available(macOS 15, *) else { fail("Recording requires macOS 15 or newer.") }
    Task {
        do {
            try await writeFixedRateMovie(source: URL(fileURLWithPath: CommandLine.arguments[2]),
                                          destination: URL(fileURLWithPath: CommandLine.arguments[3]))
            exit(0)
        } catch { fail(error.localizedDescription) }
    }
    RunLoop.main.run()
} else {
    let testEventLoop = CommandLine.arguments.dropFirst() == ["--test-event-loop"]
    guard testEventLoop || (CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--record") else {
        fail("Usage: record-screen --record EXISTING_OUTPUT_DIRECTORY | --test-coordinates | --test-event-loop")
    }
    guard #available(macOS 15, *) else { fail("Recording requires macOS 15 or newer.") }

    // ScreenCaptureKit creates an AppKit status item on the main queue.
    // Keep its callbacks on the physical main thread with an AppKit event loop.
    let application = NSApplication.shared
    application.setActivationPolicy(.accessory)
    let recorder = MainActor.assumeIsolated { Recorder() }
    Task { @MainActor in
        if testEventLoop {
            guard pthread_main_np() != 0 else { fail("AppKit callback ran off the main thread.") }
            let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
            NSStatusBar.system.removeStatusItem(item)
            print("Main-thread status item passed.")
            exit(0)
        }
        do { try await recorder.start(parent: URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)) }
        catch { fail(error.localizedDescription) }
    }
    withExtendedLifetime(recorder) { application.run() }
}
