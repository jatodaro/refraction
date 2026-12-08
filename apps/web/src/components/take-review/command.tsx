import { createSignal, For, Index, onCleanup, Show } from "solid-js";
import { useWorld } from "@diffusionstudio/koota-solid";
import { useCommands, useCommand } from "@/context/commands";
import { useSelection } from "@/engine/hooks";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogPortal,
  DialogTitle,
} from "@/components/ui/dialog";
import { mainBridge } from "@/lib/ipc";
import { MAIN_CHANNELS as C } from "@desktop/main-channels";
import type { TakeProposal } from "@desktop/take-review-types";
import {
  applyReview,
  capture,
  edges,
  extract,
  wav,
  type Cut,
  type Snapshot,
} from "@/engine/take-review";
import { ReviewSetup } from "./setup";

export function ReviewTakesCommand() {
  const world = useWorld(),
    selection = useSelection();
  const [open, setOpen] = createSignal(false),
    [script, setScript] = createSignal(""),
    [setup, setSetup] = createSignal(false);
  const [busy, setBusy] = createSignal(false),
    [progress, setProgress] = createSignal(""),
    [error, setError] = createSignal("");
  const [proposal, setProposal] = createSignal<TakeProposal>(),
    [cuts, setCuts] = createSignal<Cut[]>([]);
  let snap: Snapshot,
    extracted: Awaited<ReturnType<typeof extract>> | undefined;
  let controller: AbortController | undefined,
    nativeRunning = false,
    audio: AudioContext | undefined;
  const stopAudio = () => {
    if (audio) void audio.close();
    audio = undefined;
  };
  function cancel() {
    controller?.abort();
    if (nativeRunning) void mainBridge.call(C.REVIEW_CANCEL, undefined);
    stopAudio();
  }
  function dismiss() {
    cancel();
    setOpen(false);
    setProposal(undefined);
    extracted = undefined;
  }
  onCleanup(cancel);
  const commands = useCommands();
  const begin = () => {
    snap = capture(world);
    setScript("");
    setError("");
    setSetup(false);
    setOpen(true);
    commands.close();
  };
  const ready = () => {
    selection.nodes();
    try {
      return !!window.desktop && !!capture(world);
    } catch {
      return false;
    }
  };
  useCommand({
    id: "review-takes",
    title: "Review takes locally",
    group: "Media",
    icon: "ai.remove-silences",
    ready,
    run: begin,
    bar: () => (
      <div class="flex items-center gap-2 rounded border bg-background p-2 text-sm">
        Select local clips from one recording.{" "}
        <Button disabled={!ready()} onClick={begin}>
          Review takes
        </Button>
        <Button variant="secondary" onClick={commands.close}>
          Cancel
        </Button>
      </div>
    ),
  });
  async function analyze() {
    if (busy()) return;
    const job = new AbortController();
    controller = job;
    setError("");
    setBusy(true);
    setProgress("Checking local setup…");
    let timer: ReturnType<typeof setInterval> | undefined;
    try {
      const state = await mainBridge.call(C.REVIEW_STATUS, {});
      job.signal.throwIfAborted();
      if (!state.verified) {
        setSetup(true);
        return;
      }
      setSetup(false);
      setProgress("Reading selected audio…");
      if (
        snap.clips.reduce((n, c) => n + c.range.end - c.range.start + 0.5, 0) >
        120
      )
        throw new Error("Select up to two minutes of attempts per review.");
      const result = await extract(snap, job.signal);
      job.signal.throwIfAborted();
      nativeRunning = true;
      timer = setInterval(
        () =>
          void mainBridge
            .call(C.REVIEW_STATUS, {})
            .then((s) => {
              if (!job.signal.aborted) setProgress(s.progress);
            })
            .catch(() => {}),
        500,
      );
      const plan = await mainBridge.call(C.REVIEW_RUN, {
        audio: wav(result.parts),
        ranges: snap.clips.map((c) => c.range),
        script: script(),
      });
      job.signal.throwIfAborted();
      extracted = result;
      setCuts(
        plan.phrases.map((p) => edges(p, plan.words, snap, result.parts)),
      );
      setProposal(plan);
    } catch (e) {
      if (open())
        setError(
          job.signal.aborted
            ? "Review canceled. You can retry with the same selection."
            : (e as Error).message,
        );
    } finally {
      clearInterval(timer);
      nativeRunning = false;
      setBusy(false);
    }
  }
  function edit(index: number, patch: Partial<Cut>) {
    stopAudio();
    setCuts((list) =>
      list.map((c, i) => (i === index ? { ...c, ...patch } : c)),
    );
  }
  function wordRange(index: number, first: number, last: number) {
    const words = proposal()!.words,
      clip = words[first]!.clip;
    if (words[last]?.clip !== clip || last < first) last = first;
    edit(
      index,
      edges(
        { first, last, reason: "Editor selection" },
        words,
        snap,
        extracted!.parts,
      ),
    );
  }
  function boundary(index: number, key: "start" | "end", value: number) {
    const cut = cuts()[index]!,
      { fps, range, rate } = snap.clips[cut.clip]!;
    const t =
      range.start +
      (Math.round(((value - range.start) * fps) / rate) * rate) / fps;
    if (
      Number.isFinite(t) &&
      t >= range.start &&
      t <= range.end &&
      (key === "start" ? t < cut.end : t > cut.start)
    )
      edit(index, { [key]: t });
  }
  async function play(phrases: Cut[], context = false) {
    stopAudio();
    try {
      const ctx = new AudioContext();
      audio = ctx;
      await ctx.resume();
      if (audio !== ctx) return;
      let at = ctx.currentTime + 0.05;
      for (const cut of phrases) {
        const src = snap.clips[cut.clip]!,
          part = extracted!.parts[cut.clip]!;
        const from = Math.max(
          0,
          Math.round(
            (cut.start - src.range.start - (context ? 0.35 : 0)) * 16000,
          ),
        );
        const to = Math.min(
          part.length,
          Math.round(
            (cut.end - src.range.start + (context ? 0.35 : 0)) * 16000,
          ),
        );
        if (to <= from) throw new Error("Choose a longer phrase.");
        const buffer = ctx.createBuffer(1, to - from, 16000);
        buffer.copyToChannel(part.subarray(from, to), 0);
        const node = ctx.createBufferSource();
        node.buffer = buffer;
        node.playbackRate.value = src.rate;
        node.connect(ctx.destination);
        node.start(at);
        at += buffer.duration / src.rate;
      }
    } catch (e) {
      setError((e as Error).message);
      stopAudio();
    }
  }
  async function apply() {
    try {
      setBusy(true);
      stopAudio();
      await applyReview(world, snap, cuts(), extracted!.stamp);
      dismiss();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const control = "rounded border bg-background px-2 py-1";
  return (
    <Dialog
      open={open()}
      onOpenChange={(v) => {
        if (!v) dismiss();
      }}
    >
      <DialogPortal>
        <DialogContent class="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
          <DialogTitle>
            {setup() ? "Set up local take review" : "Review takes locally"}
          </DialogTitle>
          <Show when={!proposal()}>
            <label class="grid gap-1 text-sm">
              Intended passage (optional)
              <textarea
                class={control}
                rows={3}
                value={script()}
                disabled={busy()}
                onInput={(e) => setScript(e.currentTarget.value)}
              />
            </label>
            <Show
              when={setup()}
              fallback={
                <Button disabled={busy()} onClick={analyze}>
                  Review selected takes
                </Button>
              }
            >
              <ReviewSetup onReady={analyze} />
            </Show>
            <Show when={busy()}>
              <p role="status">{progress()}</p>
              <Button variant="secondary" onClick={cancel}>
                Cancel review
              </Button>
            </Show>
          </Show>
          <Show when={proposal()}>
            {(plan) => (
              <>
                <p class="text-sm text-muted-foreground">{plan().notes}</p>
                <Index each={cuts()}>
                  {(cut, index) => (
                    <section class="grid gap-2 rounded border p-3">
                      <strong>
                        {plan()
                          .words.slice(cut().first, cut().last + 1)
                          .map((w) => w.text)
                          .join(" ")}
                      </strong>
                      <p class="text-sm">
                        Clip {cut().clip + 1} · {cut().start.toFixed(2)}–
                        {cut().end.toFixed(2)} s · {cut().reason}
                      </p>
                      <div class="flex flex-wrap gap-2">
                        <Button
                          variant="secondary"
                          onClick={() => play([cut()], true)}
                        >
                          Hear source with context
                        </Button>
                        <Button
                          variant="secondary"
                          onClick={() =>
                            setCuts((items) =>
                              items.filter((_, i) => i !== index),
                            )
                          }
                        >
                          Dismiss phrase
                        </Button>
                      </div>
                      <details>
                        <summary>
                          Choose another take or adjust boundaries
                        </summary>
                        <div class="mt-2 grid grid-cols-2 gap-2 text-sm">
                          <For each={["first", "last"] as const}>
                            {(key) => (
                              <label class="grid">
                                {key === "first" ? "First word" : "Last word"}
                                <select
                                  class={control}
                                  value={cut()[key]}
                                  onChange={(e) =>
                                    wordRange(
                                      index,
                                      key === "first"
                                        ? +e.currentTarget.value
                                        : cut().first,
                                      key === "last"
                                        ? +e.currentTarget.value
                                        : cut().last,
                                    )
                                  }
                                >
                                  <For each={plan().words}>
                                    {(w, i) => (
                                      <option
                                        value={i()}
                                        selected={i() === cut()[key]}
                                        disabled={
                                          key === "last" &&
                                          (i() < cut().first ||
                                            w.clip !== cut().clip)
                                        }
                                      >
                                        {w.start.toFixed(2)}s · {w.text}
                                      </option>
                                    )}
                                  </For>
                                </select>
                              </label>
                            )}
                          </For>
                          <For each={["start", "end"] as const}>
                            {(key) => (
                              <label class="grid">
                                {key === "start" ? "In" : "Out"} (seconds)
                                <input
                                  class={control}
                                  type="number"
                                  step={
                                    snap.clips[cut().clip]!.rate /
                                    snap.clips[cut().clip]!.fps
                                  }
                                  value={+cut()[key].toFixed(4)}
                                  onChange={(e) =>
                                    boundary(
                                      index,
                                      key,
                                      e.currentTarget.valueAsNumber,
                                    )
                                  }
                                />
                              </label>
                            )}
                          </For>
                        </div>
                      </details>
                    </section>
                  )}
                </Index>
                <div class="flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    disabled={!cuts().length}
                    onClick={() => play(cuts())}
                  >
                    Audition proposed edit
                  </Button>
                  <Button variant="secondary" onClick={stopAudio}>
                    Stop audio
                  </Button>
                  <Button disabled={busy() || !cuts().length} onClick={apply}>
                    Apply to timeline
                  </Button>
                </div>
              </>
            )}
          </Show>
          <Show when={error()}>
            <p role="alert">{error()}</p>
            <Show when={proposal()}>
              <Button
                variant="secondary"
                onClick={() => {
                  try {
                    snap = capture(world);
                    setProposal(undefined);
                    void analyze();
                  } catch (e) {
                    setError((e as Error).message);
                  }
                }}
              >
                Review current selection
              </Button>
            </Show>
          </Show>
        </DialogContent>
      </DialogPortal>
    </Dialog>
  );
}
