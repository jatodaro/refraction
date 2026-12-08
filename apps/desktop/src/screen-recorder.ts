import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { createInterface } from "node:readline";
import type { RecordingState } from "./recording-state";

export class ScreenRecorder {
  private child?: ChildProcessWithoutNullStreams;
  private finished = Promise.resolve();
  state: RecordingState;

  private readonly executable: string;
  private readonly directory: () => string;
  private readonly changed: (state: RecordingState) => void;
  private readonly saved: (movie: string) => void;
  private readonly reportError: (message: string) => void;

  constructor(
    supported: boolean,
    executable: string,
    directory: () => string,
    changed: (state: RecordingState) => void,
    reportError: (message: string) => void,
    saved: (movie: string) => void,
  ) {
    this.executable = executable;
    this.directory = directory;
    this.changed = changed;
    this.reportError = reportError;
    this.saved = saved;
    this.state = supported ? "idle" : "unavailable";
  }

  private set(state: RecordingState) {
    this.state = state;
    this.changed(state);
  }

  start() {
    if (this.state !== "idle") return;
    const folder = this.directory();
    mkdirSync(folder, { recursive: true });
    const child = spawn(this.executable, ["--record", folder], { stdio: "pipe" });
    this.child = child;
    this.set("starting");
    let error = "";
    let movie: string | undefined;
    child.stderr.setEncoding("utf8").on("data", chunk => { error = (error + chunk).slice(-2048); });
    child.on("error", cause => { error = cause.message; });
    // The helper may exit while Stop is being delivered (e.g. permission denied).
    child.stdin.on("error", () => {});
    createInterface({ input: child.stdout }).on("line", line => {
      if (line.startsWith("{")) {
        try {
          const path = JSON.parse(line).saved;
          if (typeof path === "string" && dirname(dirname(path)) === folder &&
              basename(path) === "screen.mp4" && basename(dirname(path)).startsWith("Recording-")) movie = path;
        } catch { /* Ignore unrelated helper output. */ }
      }
      if (line === "Recording started." && this.state === "starting") this.set("recording");
    });
    this.finished = new Promise(resolve => {
      child.once("close", code => {
        this.child = undefined;
        try {
          if (code !== 0) this.reportError(error.trim() || "The screen recorder exited unexpectedly.");
          else if (!movie || !existsSync(movie)) this.reportError("The recorder did not report a saved movie.");
          else this.saved(movie);
        } catch (cause) {
          this.reportError("Recording saved, but automatic import failed: " + (cause as Error).message);
        } finally {
          this.set("idle");
          resolve();
        }
      });
    });
  }

  stop(): Promise<void> {
    if (this.child && this.state !== "stopping") {
      this.set("stopping");
      this.child.stdin.end("\n");
    }
    return this.finished;
  }
}
