// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. https://mozilla.org/MPL/2.0/
import AppKit
import AVFoundation
import VideoToolbox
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

// The hardware H.264 encoder on some Macs tops out below the native display
// width. Use hardware HEVC at those sizes to keep the capture queue responsive.
func screenCodec(width: Int, height: Int) -> AVVideoCodecType {
    for (type, codec) in [(kCMVideoCodecType_H264, AVVideoCodecType.h264),
                          (kCMVideoCodecType_HEVC, AVVideoCodecType.hevc)] {
        var session: VTCompressionSession?
        let status = VTCompressionSessionCreate(
            allocator: nil, width: Int32(width), height: Int32(height), codecType: type,
            encoderSpecification: [kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true] as CFDictionary,
            imageBufferAttributes: nil, compressedDataAllocator: nil, outputCallback: nil, refcon: nil,
            compressionSessionOut: &session)
        if status == noErr, let session {
            VTCompressionSessionInvalidate(session)
            return codec
        }
    }
    return .h264
}

// The encoding queue owns the writer and its current picture. A new picture
// closes the previous one's interval on the fixed output grid.
final class FixedRateMovie {
    private let writer: AVAssetWriter
    private let input: AVAssetWriterInput
    private let pixels: AVAssetWriterInputPixelBufferAdaptor
    private let capturePool: CVPixelBufferPool?
    private let transfer: VTPixelTransferSession?
    private var picture: CVPixelBuffer?
    private var nextFrame: Int64 = 0
    private var previousSlot: Int64?

    init(destination: URL, width: Int, height: Int, live: Bool = false) throws {
        writer = try AVAssetWriter(outputURL: destination, fileType: .mp4)
        // Emit recoverable fragments while recording instead of leaving all
        // movie metadata until the final close.
        if live { writer.movieFragmentInterval = CMTime(seconds: 2, preferredTimescale: recordingFPS) }
        input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: live ? screenCodec(width: width, height: height) : .h264, AVVideoWidthKey: width, AVVideoHeightKey: height,
            AVVideoCompressionPropertiesKey: [
                AVVideoExpectedSourceFrameRateKey: recordingFPS, AVVideoAllowFrameReorderingKey: false,
                AVVideoAverageBitRateKey: max(4_000_000, width * height * 6)
            ]
        ])
        input.expectsMediaDataInRealTime = live
        input.mediaTimeScale = recordingFPS
        var session: VTPixelTransferSession?
        if live && VTPixelTransferSessionCreate(allocator: nil, pixelTransferSessionOut: &session) != noErr {
            throw MovieError("Cannot initialize screen frame transfer.")
        }
        transfer = session
        pixels = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: live ? [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            kCVPixelBufferWidthKey as String: width, kCVPixelBufferHeightKey as String: height,
            kCVPixelBufferIOSurfacePropertiesKey as String: [:]
        ] : nil)
        writer.add(input)
        guard writer.startWriting() else { throw writer.error ?? MovieError("Cannot start the 60 fps encoder.") }
        writer.startSession(atSourceTime: .zero)
        capturePool = pixels.pixelBufferPool
    }

    func receive(_ buffer: CVPixelBuffer, at time: CMTime) throws {
        let tick = CMTimeConvertScale(time, timescale: recordingFPS, method: .roundHalfAwayFromZero)
        // Variable-refresh updates can straddle a rounding boundary. Keep the
        // following picture in the following slot if it is less than one frame
        // away. Larger gaps still hold the previous image for their full duration.
        var slot = tick.value
        if let previousSlot {
            let expected = CMTime(value: previousSlot + 1, timescale: recordingFPS)
            if CMTimeAbsoluteValue(time - expected) < CMTime(value: 1, timescale: recordingFPS) {
                slot = expected.value
            }
            slot = max(slot, previousSlot)
        }
        previousSlot = slot
        try fill(until: slot)
        picture = buffer
    }

    // Called only on the capture queue. Release the WindowServer surface
    // before the encoder needs to submit or wait for a previous output frame.
    func copyForEncoding(_ buffer: CVPixelBuffer) throws -> CVPixelBuffer {
        var copy: CVPixelBuffer?
        guard let transfer, let pool = capturePool,
              CVPixelBufferPoolCreatePixelBuffer(nil, pool, &copy) == kCVReturnSuccess, let copy,
              VTPixelTransferSessionTransferImage(transfer, from: buffer, to: copy) == noErr else {
            throw MovieError("Could not copy a screen frame to the encoder.")
        }
        return copy
    }

    func fill(until tick: Int64) throws {
        guard let picture else { return }
        while nextFrame < tick {
            let deadline = DispatchTime.now() + .seconds(10)
            while !input.isReadyForMoreMediaData {
                guard writer.status == .writing else { throw writer.error ?? MovieError("The 60 fps encoder stopped.") }
                guard DispatchTime.now() < deadline else { throw MovieError("The video encoder stopped accepting frames.") }
                Thread.sleep(forTimeInterval: 0.001)
            }
            guard pixels.append(picture, withPresentationTime: CMTime(value: nextFrame, timescale: recordingFPS)) else {
                throw writer.error ?? MovieError("Could not encode frame " + String(nextFrame) + ".")
            }
            nextFrame += 1
        }
    }

    func finish(at duration: CMTime, completion: @escaping () -> Void) throws {
        guard picture != nil, duration.isNumeric else { throw MovieError("The recording has no video frames.") }
        let tick = CMTimeConvertScale(duration, timescale: recordingFPS, method: .roundTowardPositiveInfinity)
        try fill(until: max(1, tick.value))
        writer.endSession(atSourceTime: CMTime(value: nextFrame, timescale: recordingFPS))
        picture = nil
        input.markAsFinished()
        writer.finishWriting { [self] in
            guard writer.status == .completed else { fail(writer.error?.localizedDescription ?? "Could not finalize the movie.") }
            completion()
        }
    }
}

// Also exercise the recording encoder offline with sparse and single-frame fixtures.
@available(macOS 15, *)
func writeFixedRateMovie(source: URL, destination: URL) async throws {
    let asset = AVURLAsset(url: source)
    guard let track = try await asset.loadTracks(withMediaType: .video).first else {
        throw MovieError("The capture has no video track.")
    }
    let duration = try await track.load(.timeRange).end
    let size = try await track.load(.naturalSize)
    let movie = try FixedRateMovie(destination: destination, width: Int(size.width), height: Int(size.height))
    let reader = try AVAssetReader(asset: asset)
    let frames = AVAssetReaderTrackOutput(track: track, outputSettings: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    ])
    frames.alwaysCopiesSampleData = false
    reader.add(frames)
    guard reader.startReading() else { throw reader.error ?? MovieError("Cannot read the capture.") }
    while let sample = frames.copyNextSampleBuffer() {
        guard let image = sample.imageBuffer else { throw MovieError("Missing video image.") }
        try movie.receive(image, at: sample.presentationTimeStamp)
    }
    guard reader.status == .completed else { throw reader.error ?? MovieError("Incomplete capture.") }
    try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
        do { try movie.finish(at: duration) { done.resume() } }
        catch { done.resume(throwing: error) }
    }
}

@available(macOS 15, *)
final class LiveVideo: NSObject, SCStreamOutput {
    let queue = DispatchQueue(label: "refraction.record-screen.video", qos: .userInitiated)
    private let encoding = DispatchQueue(label: "refraction.record-screen.encode", qos: .userInitiated)
    // Bound the number of owned pixel buffers waiting behind the hardware encoder.
    private let capacity = DispatchSemaphore(value: 4)
    private let movie: FixedRateMovie
    private let started: (CMTime) -> Void
    private var origin: CMTime?
    private var stopped: CMTime?
    private var timer: DispatchSourceTimer?

    init(movie: FixedRateMovie, started: @escaping (CMTime) -> Void) {
        self.movie = movie
        self.started = started
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, stopped == nil, let image = sample.imageBuffer,
              let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
                          as? [[SCStreamFrameInfo: Any]])?.first,
              let status = info[.status] as? Int,
              status == SCFrameStatus.complete.rawValue || status == SCFrameStatus.started.rawValue else { return }
        let time = sample.presentationTimeStamp
        guard time.isNumeric else { return }
        let first = origin ?? time
        capacity.wait()
        do {
            let copy = try movie.copyForEncoding(image)
            encoding.async {
                defer { self.capacity.signal() }
                do { try self.movie.receive(copy, at: time - first) }
                catch { fail(error.localizedDescription) }
            }
        } catch { fail(error.localizedDescription) }
        if origin == nil {
            origin = first
            started(first)
            // Stationary displays can go seconds without a sample. Encode their
            // held picture continuously, allowing time for in-flight screen updates.
            let timer = DispatchSource.makeTimerSource(queue: encoding)
            self.timer = timer
            timer.schedule(deadline: .now() + .milliseconds(100), repeating: .milliseconds(50))
            timer.setEventHandler { [weak self] in
                guard let self else { return }
                let elapsed = CMClockGetTime(CMClockGetHostTimeClock()) - first - CMTime(value: 1, timescale: 10)
                let tick = CMTimeConvertScale(elapsed, timescale: recordingFPS, method: .roundTowardNegativeInfinity)
                do { try self.movie.fill(until: tick.value) }
                catch { fail(error.localizedDescription) }
            }
            timer.resume()
        }
    }

    func stop(at end: CMTime) {
        queue.async {
            self.stopped = self.stopped ?? end
            self.timer?.cancel()
        }
    }

    func finish(_ completion: @escaping () -> Void) {
        queue.async {
            guard let origin = self.origin else { fail("Screen capture ended before the first frame arrived.") }
            self.timer?.cancel()
            let duration = (self.stopped ?? CMClockGetTime(CMClockGetHostTimeClock())) - origin
            self.encoding.async {
                do { try self.movie.finish(at: duration, completion: completion) }
                catch { fail(error.localizedDescription) }
            }
        }
    }
}

@available(macOS 15, *)
@MainActor
final class Recorder: NSObject, SCStreamDelegate {
    var stream: SCStream?
    var video: LiveVideo?
    var timer: DispatchSourceTimer?
    var cursorFile: FileHandle?
    var recordingFolder: URL?
    var finishing = false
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
        config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        // Native cadence works well on a fixed-refresh display. On ProMotion
        // it can deliver bursts followed by 33 ms gaps even during 60 fps motion.
        // Request a paced stream with a little headroom for presentation jitter.
        let screen = NSScreen.screens.first {
            ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == display.displayID
        }
        if let screen, screen.minimumRefreshInterval > 0,
           screen.minimumRefreshInterval < screen.maximumRefreshInterval {
            config.minimumFrameInterval = CMTime(value: 15, timescale: 1000)
        } else {
            config.minimumFrameInterval = .zero
        }
        config.queueDepth = 6

        let folder = parent.appendingPathComponent("Recording-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        recordingFolder = folder
        let cursorURL = folder.appendingPathComponent("cursor.jsonl")
        try Data().write(to: cursorURL, options: .withoutOverwriting)
        cursorFile = try FileHandle(forWritingTo: cursorURL)
        let metadata: [String: Any] = ["version": 1, "video": "screen.mp4", "width": config.width,
                                       "height": config.height, "coordinates": "normalized-top-left"]
        try writeLine(JSONSerialization.data(withJSONObject: metadata))
        let movie = try FixedRateMovie(destination: folder.appendingPathComponent("screen.partial.mp4"),
                                       width: config.width, height: config.height, live: true)
        let video = LiveVideo(movie: movie) { origin in
            DispatchQueue.main.async { self.startCursor(at: origin) }
        }
        self.video = video
        let stream = SCStream(filter: filter, configuration: config, delegate: self)
        self.stream = stream
        try stream.addStreamOutput(video, type: .screen, sampleHandlerQueue: video.queue)
        try await stream.startCapture()
        print("Recording in " + folder.path + ". Press Return to stop.")
        DispatchQueue.global().async {
            _ = readLine()
            DispatchQueue.main.async {
                self.video?.stop(at: CMClockGetTime(CMClockGetHostTimeClock()))
                self.timer?.cancel()
                stream.stopCapture { error in
                    if let error { fail(error.localizedDescription) }
                    DispatchQueue.main.async { self.finish() }
                }
            }
        }
    }

    func writeLine(_ data: Data) throws {
        try cursorFile?.write(contentsOf: data + Data([10]))
    }

    func startCursor(at origin: CMTime) {
        FileHandle.standardOutput.write(Data("Recording started.\n".utf8))
        let timer = DispatchSource.makeTimerSource(queue: .main)
        self.timer = timer
        timer.schedule(deadline: .now(), repeating: .milliseconds(16))
        timer.setEventHandler {
            guard let point = CGEvent(source: nil)?.location else { return }
            let sample = CursorSample(seconds: max(0, (CMClockGetTime(CMClockGetHostTimeClock()) - origin).seconds),
                                      point: point, bounds: self.bounds)
            do { try self.writeLine(self.encoder.encode(sample)) }
            catch { fail(error.localizedDescription) }
        }
        timer.resume()
    }

    func finish() {
        guard !finishing, let folder = recordingFolder, let video else { return }
        finishing = true
        timer?.cancel()
        do { try cursorFile?.close() } catch { fail(error.localizedDescription) }
        video.finish {
            do {
                let saved = folder.appendingPathComponent("screen.mp4")
                try FileManager.default.moveItem(at: folder.appendingPathComponent("screen.partial.mp4"), to: saved)
                let result = try JSONEncoder().encode(["saved": saved.path])
                FileHandle.standardOutput.write(result + Data([10]))
                exit(0)
            } catch { fail(error.localizedDescription) }
        }
    }

    nonisolated func stream(_ stream: SCStream, didStopWithError error: Error) {
        if (error as NSError).code == SCStreamError.Code.userStopped.rawValue {
            DispatchQueue.main.async { self.finish() }
        } else { fail(error.localizedDescription) }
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
