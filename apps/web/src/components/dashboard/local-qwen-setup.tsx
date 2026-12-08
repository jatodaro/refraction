import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { Button } from "@/components/ui/button";
import { mainBridge } from "@/lib/ipc";
import { MAIN_CHANNELS as C } from "@desktop/main-channels";
import type { QwenStatus } from "@desktop/local-qwen-types";

export function LocalQwenSetup() {
  const [state, setState] = createSignal<QwenStatus>(),
    [busy, setBusy] = createSignal(false),
    [error, setError] = createSignal("");
  const refresh = async (measure = false) =>
    setState(await mainBridge.call(C.QWEN_STATUS, { measure }));
  onMount(() => {
    void refresh(true).catch((e) => setError(e.message));
  });
  onCleanup(() => {
    if (busy()) void mainBridge.call(C.QWEN_CANCEL, {});
  });
  async function action(action: "install" | "verify" | "choose" | "remove") {
    if (
      action === "remove" &&
      !window.confirm(
        "Remove the app-managed model and runtime from this device?",
      )
    )
      return;
    setBusy(true);
    setError("");
    const timer = setInterval(() => void refresh().catch(() => {}), 500);
    try {
      await mainBridge.call(C.QWEN_SETUP, { action });
      await refresh(true);
      setBusy(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      clearInterval(timer);
      setBusy(false);
      void refresh().catch(() => {});
    }
  }
  return (
    <div class="grid gap-3 text-sm">
      <Show when={state()} fallback="Checking this device…">
        {(s) => (
          <>
            <p>
              Qwen3-Omni 30B (4-bit) analyzes audio on this Mac through MLX-VLM.
            </p>
            <p class="text-muted-foreground">
              {s().memoryGB.toFixed(0)} GB memory · {s().diskGB.toFixed(1)} GB
              available · {s().installedGB.toFixed(1)} GB app-managed
            </p>
            <Show when={s().launcher}>
              <p class="break-all">
                {s().verified ? "Verified offline" : "Detected runtime"} ·{" "}
                {s().launcher}
                {s().externalGB > 0 &&
                  " · " +
                    s().externalGB.toFixed(1) +
                    " GB supplied installation"}
              </p>
            </Show>
            <Show when={s().supported} fallback={<p>{s().limitation}</p>}>
              <p>
                Managed setup downloads up to {s().downloadGB.toFixed(1)} GB and
                requires 28 GB of disk space. Compatible cached files are
                reused.
              </p>
              <div class="flex flex-wrap gap-2">
                <Show when={s().launcher}>
                  <Button
                    variant="secondary"
                    disabled={busy()}
                    onClick={() => action("verify")}
                  >
                    Verify existing setup
                  </Button>
                </Show>
                <Button
                  variant="secondary"
                  disabled={busy()}
                  onClick={() => action("choose")}
                >
                  Choose qwen-listen…
                </Button>
                <Button
                  disabled={busy() || s().diskGB + s().installedGB < 28}
                  onClick={() => action("install")}
                >
                  {s().managed
                    ? "Repair managed setup"
                    : "Download and install"}
                </Button>
              </div>
            </Show>
            <Show when={s().managed}>
              <Button
                variant="secondary"
                disabled={busy()}
                onClick={() => action("remove")}
              >
                Remove app-managed files
              </Button>
            </Show>
            <Show when={busy()}>
              <p role="status">{s().progress || "Checking setup…"}</p>
              <Button
                variant="secondary"
                onClick={() => mainBridge.call(C.QWEN_CANCEL, {})}
              >
                Cancel setup
              </Button>
            </Show>
          </>
        )}
      </Show>
      <Show when={error()}>
        <p role="alert">
          {error()} Choose another installation or retry setup.
        </p>
      </Show>
    </div>
  );
}
