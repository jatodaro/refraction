import {
  Computed,
  FrameRate,
  Selected,
  findGeometryAsset,
  getParentEntity,
  getSourceWindow,
} from "@diffusionstudio/runtime";
import type { World, Entity } from "koota";
import type {
  SourceRange,
  Phrase,
  ReviewWord,
} from "@desktop/take-review-types";
import { getDocumentEditor } from "../editor";
import { clonePeaksForSplit, cloneFramesForSplit } from "../timeline";
import { trimIn, trimOut, moveEntityTo } from "../timing";

export function capture(world: World) {
  const fps = world.get(FrameRate)?.value ?? 30;
  const clips = [...world.query(Selected)]
    .map((entity) => {
      const asset = findGeometryAsset(world, entity);
      const timing = entity.get(Computed);
      if (
        !timing ||
        !asset ||
        !(
          asset.type === "AUDIO" ||
          (asset.type === "VIDEO" && asset.channels)
        ) ||
        /^https?:/i.test(asset.source)
      )
        throw new Error(
          "Select local clips with audio from the same recording.",
        );
      const window = getSourceWindow(entity);
      return {
        entity,
        asset,
        fps,
        range: { start: window.in / fps, end: window.out / fps },
        parent: getParentEntity(entity),
        start: timing.start,
        end: timing.end,
        rate: timing.playbackRate || 1,
        origin: timing.origin,
      };
    })
    .sort((a, b) => a.range.start - b.range.start || a.start - b.start);
  if (
    !clips.length ||
    clips.some(
      (c) => c.asset.id !== clips[0]!.asset.id || c.parent !== clips[0]!.parent,
    )
  )
    throw new Error("Select clips from one recording on the same timeline.");
  const signature = JSON.stringify(
    clips.map(({ asset, entity, ...rest }) => [
      entity.id(),
      asset.id,
      asset.source,
      asset.stat,
      rest,
    ]),
  );
  return { clips, signature };
}
export type Snapshot = ReturnType<typeof capture>;
export type Cut = SourceRange & Phrase & { clip: number };

export async function extract(snapshot: Snapshot, signal: AbortSignal) {
  const file = await snapshot.clips[0]!.asset.handle.getFile();
  signal.throwIfAborted();
  const worker = new Worker(new URL("./worker.ts", import.meta.url), {
    type: "module",
  });
  let abort: () => void = () => {};
  try {
    const parts = await new Promise<Float32Array<ArrayBuffer>[]>(
      (resolve, reject) => {
        abort = () => reject(new Error("Canceled."));
        signal.addEventListener("abort", abort, { once: true });
        worker.onerror = (e) => reject(new Error(e.message));
        worker.onmessage = ({ data }) =>
          data.error ? reject(new Error(data.error)) : resolve(data.parts);
        worker.postMessage({
          file,
          ranges: snapshot.clips.map((c) => c.range),
        });
      },
    );
    return { parts, stamp: [file.size, file.lastModified].join("/") };
  } finally {
    signal.removeEventListener("abort", abort);
    worker.terminate();
  }
}

export function wav(parts: Float32Array[]) {
  const samples = parts.reduce(
    (n, p) => n + p.length,
    8000 * (parts.length - 1),
  );
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  const label = (at: number, text: string) =>
    bytes.set(new TextEncoder().encode(text), at);
  label(0, "RIFF");
  view.setUint32(4, bytes.length - 8, true);
  label(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  label(36, "data");
  view.setUint32(40, samples * 2, true);
  let at = 44;
  for (const part of parts) {
    for (const sample of part) {
      view.setInt16(
        at,
        Math.round(Math.max(-1, Math.min(1, sample)) * 32767),
        true,
      );
      at += 2;
    }
    at += 16000;
  }
  return bytes;
}

export function edges(
  p: Phrase,
  words: ReviewWord[],
  snapshot: Snapshot,
  parts: Float32Array[],
): Cut {
  const first = words[p.first]!,
    last = words[p.last]!,
    clip = first.clip;
  const { range, fps, rate } = snapshot.clips[clip]!;
  const prev = words[p.first - 1],
    next = words[p.last + 1];
  // Look for a quiet 10 ms window outside the aligned syllables, retaining breath handles.
  const edge = (anchor: number, limit: number, dir: number) => {
    const data = parts[clip]!;
    let best = anchor,
      minimum = Infinity;
    for (let d = 0.04; d <= 0.2; d += 0.005) {
      const t = anchor + dir * d;
      if (dir * (t - limit) > 0) break;
      const i = Math.round((t - range.start) * 16000);
      let energy = 0;
      for (let j = Math.max(0, i - 80); j < Math.min(data.length, i + 80); j++)
        energy += data[j]! ** 2;
      const score = energy / 160 + Math.abs(d - 0.1) * 0.00001;
      if (score < minimum) {
        minimum = score;
        best = t;
      }
    }
    return Math.max(
      range.start,
      Math.min(
        range.end,
        range.start +
          (Math.round(((best - range.start) * fps) / rate) * rate) / fps,
      ),
    );
  };
  return {
    ...p,
    clip,
    start: edge(
      first.start,
      prev?.clip === clip ? (prev.end + first.start) / 2 : range.start,
      -1,
    ),
    end: edge(
      last.end,
      next?.clip === clip ? (last.end + next.start) / 2 : range.end,
      1,
    ),
  };
}

export async function applyReview(
  world: World,
  snap: Snapshot,
  cuts: Cut[],
  stamp: string,
) {
  const file = await snap.clips[0]!.asset.handle.getFile();
  if (
    [file.size, file.lastModified].join("/") !== stamp ||
    capture(world).signature !== snap.signature
  )
    throw new Error(
      "The recording or selection changed. Review the current selection again.",
    );
  const editor = getDocumentEditor(world);
  const spans = cuts.map((c) => {
    const src = snap.clips[c.clip]!;
    const frame = (t: number) =>
      Math.round(src.start + ((t - src.range.start) * src.fps) / src.rate);
    const from = frame(c.start),
      to = frame(c.end);
    if (
      !Number.isFinite(from + to) ||
      from < src.start ||
      to > src.end ||
      to <= from
    )
      throw new Error("Check the phrase boundaries.");
    return { src, from, to };
  });
  if (!spans.length) throw new Error("Choose a phrase to keep.");
  const used = new Map<Entity, Entity>(),
    copies: Entity[] = [];
  try {
    for (const span of spans) {
      const original = span.src.entity;
      const prior = used.get(original);
      if (!prior) {
        used.set(original, original);
        continue;
      }
      const copy = editor.duplicateInPlace([prior])[0]?.copy;
      if (!copy) throw new Error("Unable to duplicate the clip.");
      copies.push(copy);
      used.set(original, copy);
      cloneFramesForSplit(original.id(), copy.id());
      clonePeaksForSplit(original.id(), copy.id());
      span.src = { ...span.src, entity: copy };
    }
  } catch (e) {
    editor.remove(copies);
    throw e;
  }
  let cursor = Math.min(...snap.clips.map((c) => c.start));
  for (const { src, from, to } of spans) {
    if (to < src.end) trimOut(world, src.entity, to);
    if (from > src.start) trimIn(world, src.entity, from);
    moveEntityTo(world, src.entity, cursor);
    cursor += to - from;
  }
  editor.remove(
    snap.clips.filter((c) => !used.has(c.entity)).map((c) => c.entity),
  );
  editor.select(spans.map((s) => s.src.entity));
}
