export type RecordingState = "unavailable" | "idle" | "starting" | "recording" | "stopping";

export const recordingLabels: Record<RecordingState, string> = {
  unavailable: "Screen recording requires macOS 15 or later",
  idle: "Start screen recording",
  starting: "Starting screen recording…",
  recording: "Stop screen recording",
  stopping: "Saving screen recording…",
};
