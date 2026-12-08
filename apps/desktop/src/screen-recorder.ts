import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createInterface } from "node:readline";
import type { RecordingState } from "./recording-state";

export class ScreenRecorder {
  private child?: ChildProcessWithoutNullStreams;
  private finished = Promise.resolve();
  state: RecordingState;

  private readonly executable: string;
  private readonly directory: () => string;
  private readonly changed: (state: RecordingState) => void;
  private readonly reportError: (message: string) => void;

  constructor(
    supported: boolean,
    executable: string,
    directory: () => string,
    changed: (state: RecordingState) => void,
    reportError: (message: string) => void,
  ) {
    this.executable = executable;
    this.directory = directory;
    this.changed = changed;
    this.reportError = reportError;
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
    child.stderr.setEncoding("utf8").on("data", chunk => { error = (error + chunk).slice(-2048); });
    child.on("error", cause => { error = cause.message; });
    // The helper may exit while Stop is being delivered (e.g. permission denied).
    child.stdin.on("error", () => {});
    createInterface({ input: child.stdout }).on("line", line => {
      if (line === "Recording started." && this.state === "starting") this.set("recording");
    });
    this.finished = new Promise(resolve => {
      child.once("close", code => {
        this.child = undefined;
        this.set("idle");
        resolve();
        if (code !== 0) this.reportError(error.trim() || "The screen recorder exited unexpectedly.");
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
