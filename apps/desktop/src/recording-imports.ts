// A recording may finish while the editor reloads or Refraction quits.
// Keep each delivery until its project's editor acknowledges insertion.
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export class RecordingImports {
  private readonly directory: () => string;

  constructor(directory: () => string) { this.directory = directory; }

  add(dir: string, movie: string) {
    const folder = this.directory();
    mkdirSync(folder, { recursive: true });
    const path = join(folder, basename(dirname(movie)) + ".json");
    writeFileSync(path + ".tmp", JSON.stringify({ dir, movie }));
    renameSync(path + ".tmp", path);
  }

  list(dir: string): string[] {
    let entries: string[];
    try { entries = readdirSync(this.directory()); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return entries.filter(name => name.endsWith(".json")).flatMap(name => {
      const item = JSON.parse(readFileSync(join(this.directory(), name), "utf8"));
      return item.dir === dir ? [item.movie as string] : [];
    });
  }

  acknowledge(dir: string, movie: string) {
    if (this.list(dir).includes(movie)) {
      rmSync(join(this.directory(), basename(dirname(movie)) + ".json"));
    }
  }
}
