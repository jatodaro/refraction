/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { MAIN_CHANNELS } from "@desktop/main-channels";
import { mainBridge } from "./ipc";
import { jobFailure, runJob } from "./jobs";
import { uploadFile } from "./uploads";
import type { Transcript } from "@diffusionstudio/api-contract";

export async function transcribeAudio(audio: Blob, signal?: AbortSignal): Promise<{ segments: Transcript; jobId?: string }> {
  if (window.desktop) {
    const bytes = new Uint8Array(await audio.arrayBuffer());
    signal?.throwIfAborted();
    const id = crypto.randomUUID();
    const cancel = () => { void mainBridge.call(MAIN_CHANNELS.WHISPER_CANCEL, { id }); };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return { segments: await mainBridge.call(MAIN_CHANNELS.WHISPER_TRANSCRIBE, { id, bytes }) };
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  const job = await runJob({ model: "universal-3.5-pro", audio: await uploadFile(audio) }, () => {}, signal);
  if (job.status !== "succeeded") throw new Error(jobFailure(job));
  const [file] = job.assets;
  if (!file) throw new Error("The transcription returned nothing.");
  const response = await fetch(file.url, { signal });
  if (!response.ok) throw new Error(`Could not download the transcript (${response.status})`);
  return { segments: await response.json() as Transcript, jobId: job.id };
}
