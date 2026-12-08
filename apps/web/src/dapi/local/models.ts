/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { qwen } from "./qwen";
import { sam } from "./sam";

import { DapiError, LOCAL_MODELS } from "@diffusionstudio/dapi";
import { z } from "zod";
import type { LocalRequest, LocalModelId } from "@diffusionstudio/dapi";
import type { ToolContext } from "../handler";
import type { LocalModel } from "./model";

/** Every local model the catalog names, by id: one missing fails the type check. */
const localModels: { readonly [M in LocalModelId]: LocalModel<M> } = {
  "sam-2.1": sam,
  "qwen3-omni-local": qwen,
};

export async function prepareLocalModel<M extends LocalModelId>(model: M, input: unknown, ctx: ToolContext) {
  const parsed = LOCAL_MODELS[model].safeParse(input);
  if (!parsed.success) throw new DapiError("invalid-input", z.prettifyError(parsed.error));
  // The same model key selects both the schema and the implementation.
  const request = parsed.data as LocalRequest<M>;
  return { request, plan: await localModels[model].prepare(request, ctx) };
}
