import { describe, expect, it } from "vitest";
import { resourceLimit, installLimit } from "./take-review-limits";
import { reconcileScript } from "./take-review-script";

describe("local take review setup", () => {
  it("requires validated hardware and memory before offering MLX", () => {
    expect(resourceLimit("win32", "x64", 64 * 1024 ** 3)).toMatch(
      /Apple Silicon/,
    );
    expect(resourceLimit("darwin", "x64", 64 * 1024 ** 3)).toMatch(
      /Apple Silicon/,
    );
    expect(resourceLimit("darwin", "arm64", 16 * 1024 ** 3)).toMatch(/24 GiB/);
    expect(resourceLimit("darwin", "arm64", 24 * 1024 ** 3)).toBe("");
  });
  it("accounts for verified or partial files during repair", () => {
    expect(installLimit(10, 2)).toMatch(/28 GB/);
    expect(installLimit(8, 20)).toBe("");
  });
});
describe("pickup alignment", () => {
  const words = "Open settings. Set fill green. No. Set fill blue."
    .split(" ")
    .map((text, i) => ({ text, start: i, end: i + 0.5, clip: i < 6 ? 0 : 1 }));
  const plan = {
    words,
    notes: "Later correction.",
    phrases: [
      { first: 0, last: 4, reason: "Opening" },
      { first: 6, last: 8, reason: "Corrected ending" },
    ],
  };
  it("uses the accepted delivery once and keeps the earlier opening", () => {
    expect(
      reconcileScript(plan, "Open settings. Set fill blue.").phrases,
    ).toEqual([{ ...plan.phrases[0], last: 1 }, plan.phrases[1]]);
  });
  it("preserves Qwen’s choices without a script and flags missing words", () => {
    expect(reconcileScript(plan, "")).toBe(plan);
    expect(reconcileScript(plan, "Open the menu").notes).toMatch(/differ/);
  });
});
