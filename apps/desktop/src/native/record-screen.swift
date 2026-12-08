// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. https://mozilla.org/MPL/2.0/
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

@available(macOS 15, *)
final class Recorder: NSObject, SCRecordingOutputDelegate, SCStreamDelegate {
    var stream: SCStream?
    var timer: DispatchSourceTimer?
    var cursorFile: FileHandle?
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
        config.minimumFrameInterval = CMTime(value: 1, timescale: 30)

        let folder = parent.appendingPathComponent("Recording-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        let cursorURL = folder.appendingPathComponent("cursor.jsonl")
        try Data().write(to: cursorURL, options: .withoutOverwriting)
        cursorFile = try FileHandle(forWritingTo: cursorURL)
        let metadata: [String: Any] = ["version": 1, "video": "screen.mp4", "width": config.width,
                                       "height": config.height, "coordinates": "normalized-top-left"]
        try writeLine(JSONSerialization.data(withJSONObject: metadata))
        let movie = SCRecordingOutputConfiguration()
        movie.outputURL = folder.appendingPathComponent("screen.mp4")
        let output = SCRecordingOutput(configuration: movie, delegate: self)
        let stream = SCStream(filter: filter, configuration: config, delegate: self)
        self.stream = stream
        try stream.addRecordingOutput(output)
        try await stream.startCapture()
        print("Recording in " + folder.path + ". Press Return to stop.")
        DispatchQueue.global().async {
            _ = readLine() // EOF also requests an orderly stop.
            stream.stopCapture { error in
                if let error { fail(error.localizedDescription) }
            }
        }
    }

    func writeLine(_ data: Data) throws {
        try cursorFile?.write(contentsOf: data + Data([10]))
    }

    func recordingOutputDidStartRecording(_ output: SCRecordingOutput) {
        DispatchQueue.main.async {
            let timer = DispatchSource.makeTimerSource(queue: .main)
            self.timer = timer
            // Sample independently of video updates so a stationary desktop still records motion.
            let clock = CMClockGetHostTimeClock()
            let start = CMClockGetTime(clock).seconds
            let elapsed = output.recordedDuration.seconds
            let offset = elapsed.isFinite ? max(0, elapsed) : 0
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

    func recordingOutputDidFinishRecording(_ output: SCRecordingOutput) {
        DispatchQueue.main.async {
            self.timer?.cancel()
            do { try self.cursorFile?.close() }
            catch { fail(error.localizedDescription) }
            print("Recording saved.")
            exit(0)
        }
    }

    func recordingOutput(_ output: SCRecordingOutput, didFailWithError error: Error) {
        fail(error.localizedDescription)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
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
} else if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--record" {
    guard #available(macOS 15, *) else { fail("Recording requires macOS 15 or newer.") }
    let recorder = Recorder()
    Task {
        do { try await recorder.start(parent: URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)) }
        catch { fail(error.localizedDescription) }
    }
    withExtendedLifetime(recorder) { dispatchMain() }
} else {
    fail("Usage: record-screen --record EXISTING_OUTPUT_DIRECTORY | --test-coordinates")
}
