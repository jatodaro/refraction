import { spawn, spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync } from "node:fs";

// All Refraction profiles and macOS users contend on the same inode. Never
// unlink it on release: another instance may already have opened it.
const machineLock = "/private/tmp/com.refraction.qwen-job.lock";

export function acquireQwenJobLock(path = machineLock): number {
  const fd = openSync(
    path,
    constants.O_RDONLY |
      constants.O_CREAT |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
    0o644,
  );
  try {
    if (!fstatSync(fd).isFile()) throw new Error("Invalid Qwen job lock file.");
    // macOS lockf's fd form locks the inherited open file description. The
    // kernel releases it when the last holder (app or worker) exits.
    const result = spawnSync("/usr/bin/lockf", ["-s", "-t", "0", "3"], {
      stdio: ["ignore", "ignore", "pipe", fd],
    });
    if (result.status === 75)
      throw new Error(
        "Another Refraction instance is running a local review job. Retry when it finishes.",
      );
    if (result.error) throw result.error;
    if (result.status !== 0)
      throw new Error("Unable to lock local take review on this Mac.");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

// The shell keeps fd 3 while waiting for the worker, even if the worker
// closes inherited descriptors. It survives an abrupt Electron exit.
export function spawnReviewWorker(
  fd: number,
  bin: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) {
  return spawn(
    "/bin/sh",
    ["-c", '"$@" 3<&-; exit $?', "take-review", bin, ...args],
    {
      ...options,
      detached: true,
      stdio: ["ignore", "pipe", "pipe", fd],
    },
  );
}
