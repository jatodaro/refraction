import { once } from "node:events";
import { closeSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireQwenJobLock, spawnReviewWorker } from "./qwen-job-lock";

describe.skipIf(process.platform !== "darwin")(
  "machine-wide Qwen admission",
  () => {
    let dir: string;
    let path: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "refraction-job-test-"));
      path = join(dir, "shared.lock");
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("refuses a contender, even after the app releases its descriptor while a worker is alive", async () => {
      const app = acquireQwenJobLock(path);
      const child = spawnReviewWorker(app, "/bin/sleep", ["30"], {
        cwd: dir,
        env: {},
      });
      const stopped = once(child, "close");
      try {
        expect(() => acquireQwenJobLock(path)).toThrow(/Another Refraction/);
      } finally {
        closeSync(app);
      }
      try {
        expect(() => acquireQwenJobLock(path)).toThrow(/Another Refraction/);
      } finally {
        process.kill(-child.pid!, "SIGKILL");
        await stopped;
      }
      closeSync(acquireQwenJobLock(path));
    });

    it("releases the worker's lock on normal completion and failure", async () => {
      for (const bin of ["/usr/bin/true", "/usr/bin/false"]) {
        const app = acquireQwenJobLock(path);
        const worker = spawnReviewWorker(app, bin, [], { cwd: dir, env: {} });
        closeSync(app);
        const [code] = await once(worker, "close");
        expect(code).toBe(bin.endsWith("true") ? 0 : 1);
      }
      closeSync(acquireQwenJobLock(path));
    });
  },
);
