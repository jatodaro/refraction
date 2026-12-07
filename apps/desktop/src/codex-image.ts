/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { hydrateEnv, resolveBinary } from "@diffusionstudio/agent-chat/host/env";

const macCli = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";

export async function generateCodexImage(prompt: string, references: Uint8Array[]): Promise<Uint8Array> {
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 32000) {
    throw new Error("Enter an image prompt of up to 32,000 characters.");
  }
  if (!Array.isArray(references) || references.length > 5 ||
      references.some(bytes => !(bytes instanceof Uint8Array) || bytes.byteLength > 32 * 1024 * 1024)) {
    throw new Error("Choose up to five reference images under 32 MB each.");
  }
  const host = await hydrateEnv();
  const cli = process.platform === "darwin" && !host.env.DIFFUSION_CODEX_PATH && existsSync(macCli)
    ? macCli : resolveBinary("codex", host);
  if (!cli || /\.(bat|cmd)$/i.test(cli)) throw new Error("Install the native Codex CLI and sign in with ChatGPT.");

  const cwd = await mkdtemp(join(tmpdir(), "refraction-image-"));
  try {
    const args = ["exec", "--ignore-user-config", "--disable", "shell_tool", "-c", 'forced_login_method="chatgpt"',
      "--sandbox", "read-only", "--skip-git-repo-check", "--json"];
    for (const [index, bytes] of references.entries()) {
      const file = join(cwd, `reference-${index}.png`);
      await writeFile(file, bytes);
      args.push("--image", file);
    }
    args.push("-");
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile(cli, args, { cwd, env: host.env, timeout: 600000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, out) => {
        if (err) {
          const failure = out.trim().split("\n").map(line => {
            try { return JSON.parse(line); } catch { return null; }
          }).find(event => event?.type === "turn.failed");
          reject(new Error(failure?.error?.message || "Codex image generation failed. Check your Codex CLI version, ChatGPT sign-in, and usage limits."));
        } else resolve(out);
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end("Use the built-in image generation tool exactly once. Produce one PNG using the following image description.\n\n" + prompt);
    });

    // Only accept a file generated in this invocation's own thread directory.
    const events = stdout.trim().split("\n").map(line => JSON.parse(line));
    const thread = events.find(event => event.type === "thread.started")?.thread_id;
    if (typeof thread !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(thread)) {
      throw new Error("Codex did not start an image generation session.");
    }
    const dir = join(host.env.CODEX_HOME || join(homedir(), ".codex"), "generated_images", thread);
    const outputs = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const png = outputs.find(file => file.isFile() && file.name.endsWith(".png"));
    if (!png) throw new Error("Codex finished without an image. Check that image generation is available on your account.");
    return await readFile(join(dir, png.name));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
