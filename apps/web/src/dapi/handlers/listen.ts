/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { DapiError } from "@diffusionstudio/dapi";

import { listenLocally } from "../local/qwen";
import { requireAssetType, resolveAsset } from "../lib/assets";
import type { ToolHandler } from "../handler";

export const listen: ToolHandler<"listen"> = async ({ path, prompt, start, end }, ctx) => {
  const asset = await resolveAsset(ctx, path);
  requireAssetType(asset, ["AUDIO", "VIDEO"], "a video or audio asset");

  const windowed = start !== undefined || end !== undefined;
  const from = start ?? 0;
  const to = Math.min(end ?? asset.duration, asset.duration);
  if (windowed && from >= to) {
    throw new DapiError("invalid-input", `The window is empty: start (${from.toFixed(2)}s) is at or past the end (${to.toFixed(2)}s).`);
  }
  const result = await listenLocally(asset, from, to, prompt, ctx.signal);
  return windowed ? { result, start: from, end: to } : { result };
};
