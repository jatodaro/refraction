import { describe, expect, it } from "vitest";
import { resourceLimit, installLimit } from "./local-qwen-limits";

describe("local Qwen setup", () => {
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
