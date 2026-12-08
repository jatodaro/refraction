export function resourceLimit(platform: string, arch: string, memory: number) {
  if (platform !== "darwin" || arch !== "arm64")
    return "Audio inference has been validated only on Apple Silicon with MLX-VLM.";
  return memory < 24 * 1024 ** 3
    ? "This model needs at least 24 GiB of unified memory, including headroom for the editor."
    : "";
}
export function installLimit(availableGB: number, managedGB: number) {
  return availableGB + managedGB < 28
    ? "Setup needs 28 GB of disk space including existing managed files."
    : "";
}
