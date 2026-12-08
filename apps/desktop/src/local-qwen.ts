import { app, dialog } from "electron";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  createReadStream,
  createWriteStream,
} from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir, totalmem } from "node:os";
import { basename, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { hydrateEnv, which } from "@diffusionstudio/agent-chat/host/env";
import { z } from "zod";
import { mainBridge } from "./main-manager";
import { MAIN_CHANNELS as C } from "./main-channels";
import { acquireQwenJobLock, spawnQwenWorker } from "./qwen-job-lock";
import { resourceLimit, installLimit } from "./local-qwen-limits";

import type { QwenStatus } from "./local-qwen-types";

const GB = 1e9;
const MODEL = "mlx-community/Qwen3-Omni-30B-A3B-Instruct-4bit";
const OFFLINE = ["-p", "(version 1)(allow default)(deny network*)"];
const UV_URL =
  "https://files.pythonhosted.org/packages/bf/f3/6b9fac39e5b65fa47dba872dcf171f1470490cd645343e8334f20f73885b/uv-0.9.11-py3-none-macosx_11_0_arm64.whl";
const UV_HASH =
  "48548a23fb5a103b8955dfafff7d79d21112b8e25ce5ff25e3468dc541b20e83";
// Keep the original data path so existing model installations stay usable.
const root = () => join(app.getPath("userData"), "take-review");
const resources = () =>
  join(app.isPackaged ? process.resourcesPath : app.getAppPath(), "local-qwen");
const managed = () => join(root(), "managed");
const python = () => join(managed(), "env/bin/python");
const hostEnv = hydrateEnv();
let holdWindow: () => () => void;
let active:
  { controller: AbortController; lock: number; id?: string } | undefined;
let progress = "";
let verified = "";
type Weight = {
  folder: string;
  repo: string;
  rev: string;
  name: string;
  size: number;
  hash: string;
};
const weights = async (): Promise<Weight[]> =>
  JSON.parse(await readFile(join(resources(), "weights.json"), "utf8"));
const selected = async () =>
  (await readFile(join(root(), "launcher"), "utf8").catch(() => "")).trim();
async function launcher() {
  const choice = await selected();
  if (choice) return choice;
  if (existsSync(join(managed(), "complete"))) return python();
  return which("qwen-listen", await hostEnv);
}

async function size(dir: string): Promise<number> {
  let total = 0;
  for (const f of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, f.name);
    if (f.isDirectory()) total += await size(path);
    if (f.isFile()) total += (await stat(path)).size;
  }
  return total;
}
let installedBytes = 0;
let externalBytes = 0;
async function status(measure = false): Promise<QwenStatus> {
  const disk = await statfs(app.getPath("userData"));
  const exe = await launcher();
  const limitation = resourceLimit(process.platform, process.arch, totalmem());
  if (measure && !active) {
    installedBytes = await size(managed());
    externalBytes =
      exe === which("qwen-listen", await hostEnv)
        ? await size(join(homedir(), ".local/share/qwen-audio"))
        : 0;
  }
  return {
    supported: !limitation,
    limitation,
    launcher: exe,
    managed: existsSync(managed()),
    verified: !!exe && verified === exe,
    progress,
    running: !!active,
    installedGB: installedBytes / GB,
    externalGB: externalBytes / GB,
    diskGB: (disk.bavail * disk.bsize) / GB,
    memoryGB: totalmem() / GB,
    downloadGB:
      (await weights()).reduce((sum, f) => sum + f.size, 0) / GB + 1.5,
  };
}
async function task<T>(work: (signal: AbortSignal) => Promise<T>, id?: string) {
  if (process.platform !== "darwin")
    throw new Error("Local Qwen requires an Apple Silicon Mac.");
  if (active) throw new Error("A local Qwen operation is already running.");
  const release = holdWindow();
  let lock: number | undefined;
  try {
    lock = acquireQwenJobLock();
    active = { controller: new AbortController(), lock, id };
    return await work(active.controller.signal);
  } finally {
    if (lock !== undefined) closeSync(lock);
    active = undefined;
    progress = "";
    release();
  }
}
async function command(
  bin: string,
  args: string[],
  signal: AbortSignal,
  cwd: string,
  online = false,
) {
  signal.throwIfAborted();
  const { env } = await hostEnv;
  signal.throwIfAborted();
  if (!active) throw new Error("Local processing requires a Qwen job lock.");
  const lock = active.lock;
  const executable = online ? bin : "/usr/bin/sandbox-exec";
  const parameters = online ? args : [...OFFLINE, bin, ...args];
  return new Promise<string>((resolve, reject) => {
    const child = spawnQwenWorker(lock, executable, parameters, {
      cwd,
      env: {
        ...env,
        TMPDIR: cwd,
        HF_HUB_OFFLINE: "1",
        TRANSFORMERS_OFFLINE: "1",
        HF_HUB_DISABLE_TELEMETRY: "1",
        UV_PYTHON_INSTALL_DIR: join(managed(), "python"),
        UV_CACHE_DIR: join(managed(), "uv-cache"),
      },
    });
    const stop = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
    };
    signal.addEventListener("abort", stop, { once: true });
    let out = "",
      err = "";
    child.stdout!.on("data", (b) => {
      out = (out + b).slice(-2_000_000);
    });
    child.stderr!.on("data", (b) => {
      err = (err + b).slice(-1800);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      signal.removeEventListener("abort", stop);
      if (signal.aborted) reject(new Error("Canceled."));
      else if (code !== 0)
        reject(new Error(err.trim() || `Local process failed (${code}).`));
      else resolve(out);
    });
  });
}
async function digest(
  path: string,
  hash: string,
  bytes: number,
  signal: AbortSignal,
) {
  const h = createHash(hash.length === 40 ? "sha1" : "sha256");
  if (hash.length === 40) h.update(`blob ${bytes}\0`);
  for await (const b of createReadStream(path, { signal })) h.update(b);
  return h.digest("hex");
}
async function download(
  url: string,
  file: string,
  hash: string,
  bytes: number,
  signal: AbortSignal,
  report: (n: number) => void,
) {
  if (existsSync(file) && (await digest(file, hash, bytes, signal)) === hash) {
    report(bytes);
    return;
  }
  const response = await fetch(url, { signal });
  if (!response.ok || !response.body)
    throw new Error(
      `Download failed (${response.status}) for ${basename(file)}.`,
    );
  const partial = file + ".part";
  let n = 0;
  try {
    await pipeline(
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      new Transform({
        transform(chunk, _enc, done) {
          n += chunk.length;
          report(n);
          done(null, chunk);
        },
      }),
      createWriteStream(partial),
      { signal },
    );
    if ((await digest(partial, hash, bytes, signal)) !== hash)
      throw new Error(`Checksum failed for ${basename(file)}. Retry setup.`);
    await rename(partial, file);
  } finally {
    await rm(partial, { force: true });
  }
}
async function temporary<T>(fn: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "local-qwen-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
async function listen(
  exe: string,
  audio: string,
  prompt: string,
  dir: string,
  signal: AbortSignal,
) {
  if (exe === python())
    return command(
      exe,
      [join(resources(), "infer.py"), join(managed(), "qwen"), audio, prompt],
      signal,
      dir,
    );
  const file = join(dir, "answer.json");
  await command(
    exe,
    [audio, "--prompt", prompt, "--max-tokens", "900", "--output", file],
    signal,
    dir,
  );
  return z.string().parse(JSON.parse(await readFile(file, "utf8")).text);
}
async function verify(exe: string, signal: AbortSignal) {
  progress = "Checking speech recognition with networking blocked…";
  await temporary(async (dir) => {
    const audio = join(resources(), "check.wav");
    const heard = await listen(
      exe,
      audio,
      "Transcribe only the spoken words.",
      dir,
      signal,
    );
    if (!(/umbrella/i.test(heard) && /slow/i.test(heard)))
      throw new Error(
        "The offline speech check did not recognize the sample. Repair the runtime or choose another installation.",
      );
  });
  verified = exe;
}
async function install(signal: AbortSignal) {
  const state = await status();
  const limitation =
    state.limitation ||
    installLimit(state.diskGB, (await size(managed())) / GB);
  if (limitation) throw new Error(limitation);
  verified = "";
  const dir = managed();
  await mkdir(dir, { recursive: true });
  await rm(join(dir, "complete"), { force: true });
  progress = "Downloading the verified Python installer…";
  const wheel = join(dir, "uv.whl");
  await download(UV_URL, wheel, UV_HASH, 0, signal, () => {});
  await command(
    "/usr/bin/unzip",
    ["-oq", wheel, "-d", join(dir, "bootstrap")],
    signal,
    dir,
    true,
  );
  const uv = join(dir, "bootstrap", "uv-0.9.11.data", "scripts", "uv");
  await chmod(uv, 0o755);
  progress = "Installing private Python and audio dependencies…";
  await command(
    uv,
    [
      "venv",
      "--allow-existing",
      "--python",
      "3.12",
      "--managed-python",
      join(dir, "env"),
    ],
    signal,
    dir,
    true,
  );
  await command(
    uv,
    [
      "pip",
      "install",
      "--python",
      python(),
      "mlx-vlm==0.8.1",
      "mlx==0.32.4",
      "soundfile",
      "librosa",
    ],
    signal,
    dir,
    true,
  );
  const files = await weights();
  const total = files.reduce((s, f) => s + f.size, 0);
  let done = 0;
  for (const f of files) {
    await mkdir(join(dir, f.folder), { recursive: true });
    const destination = join(dir, f.folder, f.name);
    const cached = [
      join(
        homedir(),
        ".cache/huggingface/hub",
        "models--" + f.repo.replace("/", "--"),
        "snapshots",
        f.rev,
        f.name,
      ),
      join(homedir(), ".local/share", "qwen-audio/model", f.name),
    ].find(existsSync);
    if (cached && !existsSync(destination)) {
      progress = `Verifying cached ${f.name}…`;
      try {
        await copyFile(
          cached,
          destination + ".part",
          constants.COPYFILE_FICLONE,
        );
        if (
          (await digest(destination + ".part", f.hash, f.size, signal)) ===
          f.hash
        ) {
          await rename(destination + ".part", destination);
          done += f.size;
          continue;
        }
      } finally {
        await rm(destination + ".part", { force: true });
      }
    }
    await download(
      `https://huggingface.co/${f.repo}/resolve/${f.rev}/${f.name}`,
      join(dir, f.folder, f.name),
      f.hash,
      f.size,
      signal,
      (n) => {
        progress = `Downloading and verifying ${f.name} · ${((done + n) / GB).toFixed(2)} / ${(total / GB).toFixed(2)} GB`;
      },
    );
    done += f.size;
  }
  await verify(python(), signal);
  await writeFile(join(dir, "complete"), MODEL);
  await writeFile(join(root(), "launcher"), python());
  installedBytes = await size(dir);
}
export function registerLocalQwen(hold: () => () => void) {
  holdWindow = hold;
  mainBridge.handle(C.QWEN_STATUS, ({ measure }) => status(measure));
  mainBridge.handle(C.QWEN_SETUP, async ({ action }) => {
    if (active) throw new Error("Cancel the running operation first.");
    if (action === "remove") {
      if (!existsSync(managed())) return;
      return task(async () => {
        await rm(managed(), { recursive: true, force: true });
        if ((await selected()) === python())
          await rm(join(root(), "launcher"), { force: true });
        verified = "";
        installedBytes = 0;
      });
    }
    const state = await status();
    if (!state.supported) throw new Error(state.limitation);
    if (action === "choose") {
      const answer = await dialog.showOpenDialog({
        title: "Select qwen-listen",
        properties: ["openFile"],
      });
      if (!answer.canceled) {
        await mkdir(root(), { recursive: true });
        await writeFile(join(root(), "launcher"), answer.filePaths[0]!);
        verified = "";
      }
    } else if (action === "install") await task(install);
    else if (state.launcher)
      await task((signal) => verify(state.launcher!, signal));
    else
      throw new Error(
        "Choose a qwen-listen executable or install the managed runtime.",
      );
  });
  mainBridge.handle(C.QWEN_LISTEN, ({ id, audio, prompt }) =>
    task(async (signal) => {
      const limitation = resourceLimit(
        process.platform,
        process.arch,
        totalmem(),
      );
      if (limitation) throw new Error(limitation);
      const exe = await launcher();
      if (!exe || !existsSync(exe))
        throw new Error(
          "Set up Local Qwen in Settings → General before analyzing audio.",
        );
      if (!audio.length || audio.length > 120 * 32000 + 4096)
        throw new Error("Choose up to two minutes of audio.");
      return temporary(async (dir) => {
        const path = join(dir, "audio.wav");
        await writeFile(path, audio, { signal });
        const answer = (
          await listen(
            exe,
            path,
            prompt ||
              "Describe the speech, music and other sounds in this recording.",
            dir,
            signal,
          )
        ).trim();
        if (!answer) throw new Error("Local Qwen returned no analysis.");
        return answer;
      });
    }, id),
  );
  mainBridge.handle(C.QWEN_CANCEL, ({ id }) => {
    if (active && active.id === id) active.controller.abort();
  });
  app.on("before-quit", () => active?.controller.abort());
}
