/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { hydrateEnv, which } from "@diffusionstudio/agent-chat/host/env";
import { z } from "zod";
import type { Transcript } from "@diffusionstudio/api-contract";

const word = z.object({ word: z.string(), start: z.number().nonnegative(), end: z.number().nonnegative() });
const result = z.object({ segments: z.array(z.object({ text: z.string(), words: z.array(word) })) });

export async function transcribeWithWhisper(audio: Uint8Array, signal: AbortSignal): Promise<Transcript> {
  const host = await hydrateEnv();
  const whisper = which("whisper", host);
  const ffmpeg = which("ffmpeg", host);
  if (!whisper || !ffmpeg) throw new Error("Install OpenAI Whisper and FFmpeg and make them available on PATH.");
  const cache = host.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  const model = host.env.REFRACTION_WHISPER_MODEL || join(cache, "whisper", "large-v3-turbo.pt");
  await access(model).catch(() => { throw new Error("Download the Whisper large-v3-turbo model or set REFRACTION_WHISPER_MODEL to a local Whisper .pt file."); });
  signal.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), "refraction-whisper-"));
  try {
    await writeFile(join(dir, "audio.media"), audio, { signal });
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(whisper, ["audio.media", "--model", model, "--task", "transcribe",
        "--word_timestamps", "True", "--output_format", "json", "--output_dir", dir, "--verbose", "False"],
      { cwd: dir, env: { ...host.env, PATH: dirname(ffmpeg) + delimiter + host.env.PATH }, signal, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
      let diagnostic = "";
      proc.stderr.on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-1600); });
      proc.on("error", reject);
      proc.on("close", code => code === 0 ? resolve() : reject(new Error("Whisper failed: " + diagnostic.trim())));
    });
    const json = await readFile(join(dir, "audio.json"), "utf8");
    return result.parse(JSON.parse(json)).segments.map(segment => ({
      text: segment.text.trim(),
      words: segment.words.map(({ word, start, end }) => ({ text: word.trim(), start, end })),
    }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
