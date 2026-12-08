import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScreenRecorder } from "./screen-recorder";

let scratch: string;
beforeEach(() => { scratch = mkdtempSync(join(tmpdir(), "recorder-test-")); });
afterEach(() => rmSync(scratch, { recursive: true, force: true }));

it.skipIf(process.platform === "win32")("shares one session and waits for the helper to finish saving", async () => {
  const helper = join(scratch, "helper");
  const saved = vi.fn();
  writeFileSync(helper, `#!/bin/sh
echo "Recording started."
read -r stop
mkdir "$2/Recording-test"
touch "$2/Recording-test/screen.mp4"
printf '{"saved":"%s/Recording-test/screen.mp4"}\\n' "$2"
`, { mode: 0o700 });
  const changed = vi.fn();
  const error = vi.fn();
  const recorder = new ScreenRecorder(true, helper, () => scratch, changed, error, saved);
  recorder.start();
  recorder.start();
  await vi.waitFor(() => expect(recorder.state).toBe("recording"));
  await Promise.all([recorder.stop(), recorder.stop()]);
  expect(changed.mock.calls.flat()).toEqual(["starting", "recording", "stopping", "idle"]);
  expect(error).not.toHaveBeenCalled();
  expect(saved.mock.calls).toEqual([[join(scratch, "Recording-test", "screen.mp4")]]);
});

it("returns to idle and reports a launch failure", async () => {
  const error = vi.fn();
  const recorder = new ScreenRecorder(true, join(scratch, "missing"), () => scratch, vi.fn(), error, vi.fn());
  recorder.start();
  await vi.waitFor(() => expect(error).toHaveBeenCalledOnce());
  expect(recorder.state).toBe("idle");
});
