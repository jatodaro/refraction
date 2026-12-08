import { MAIN_CHANNELS } from "@desktop/main-channels";
import { DapiError } from "@diffusionstudio/dapi";
import { mainBridge } from "@/lib/ipc";
import { requireAssetType, resolveAsset } from "../lib/assets";
import { audioFile } from "../lib/audio";
import type { AudioAsset, VideoAsset } from "@diffusionstudio/assets";
import type { LocalModel } from "./model";

export async function listenLocally(asset: AudioAsset | VideoAsset, start: number, end: number, prompt: string | undefined, signal: AbortSignal): Promise<string> {
  if (!window.desktop) throw new Error("Open Refraction desktop to use local Qwen.");
  if (end - start > 120) throw new DapiError("invalid-input", "Use listen with a start and end to analyze up to two minutes at a time.");
  signal.throwIfAborted();
  const file = await audioFile(asset, start, end, true, signal);
  const audio = new Uint8Array(await file.arrayBuffer());
  signal.throwIfAborted();
  const id = crypto.randomUUID();
  const cancel = () => { void mainBridge.call(MAIN_CHANNELS.QWEN_CANCEL, { id }); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await mainBridge.call(MAIN_CHANNELS.QWEN_LISTEN, { id, audio, prompt });
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export const qwen: LocalModel<"qwen3-omni-local"> = {
  async prepare({ media, prompt }, ctx) {
    const asset = await resolveAsset(ctx, media.path);
    requireAssetType(asset, ["AUDIO", "VIDEO"], "an audio or video asset");
    return {
      etaSeconds: Math.ceil(asset.duration),
      async run(job) {
        job.start();
        const result = await listenLocally(asset, 0, asset.duration, prompt, job.signal);
        return { files: [{ filename: "analysis.md", blob: new Blob([result], { type: "text/markdown" }) }] };
      },
    };
  },
};
