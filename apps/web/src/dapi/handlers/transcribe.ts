/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { DapiError } from "@diffusionstudio/dapi";
import { encodeSceneAudio, hasAudio } from "@/engine/scene-audio";
import { requireScene } from "../lib/scene";
import { transcribeAudio } from "@/lib/transcription";
import { sha256 } from "@/lib/uploads";
import { requireAssetType, resolveAsset } from "../lib/assets";
import { audioFile } from "../lib/audio";
import { apiError, requireSignIn } from "../lib/remote";

import type { Transcript } from "@diffusionstudio/api-contract";
import type { ToolHandler } from "../handler";

/** Transcripts by the sha256 of the audio sent, for this app session: asking again costs nothing. */
const transcripts = new Map<string, Transcript>();

/** The asset's audio, transcribed locally on desktop; the main process writes the transcript to its file. */
export const transcribe: ToolHandler<"transcribe"> = async ({ path, scene }, ctx) => {
  if (!!scene === !!path) throw new DapiError("invalid-input", "Supply exactly one of path or scene.");
  if (!window.desktop) await requireSignIn();
  let audio: Blob;
  if (scene) {
    const { world, project } = ctx.requireSession();
    const target = requireScene(world, scene, "transcribe");
    if (!hasAudio(world, target)) throw new DapiError("invalid-input", "The scene has no audible clips.");
    audio = await encodeSceneAudio(world, target, project.dir());
  } else {
    const asset = await resolveAsset(ctx, path!);
    requireAssetType(asset, ["AUDIO", "VIDEO"], "a video or audio asset");
    audio = await audioFile(asset);
  }
  const key = await sha256(audio);
  ctx.signal.throwIfAborted();
  let segments = transcripts.get(key);
  if (!segments) {
    try {
      ({ segments } = await transcribeAudio(audio, ctx.signal));
    } catch (error) {
      throw apiError(error);
    }
    transcripts.set(key, segments);
  }
  if (!segments.some((segment) => segment.words.length > 0)) {
    throw new Error("No speech detected: the audio does not appear to contain recognizable speech.");
  }
  return { segments };
};
