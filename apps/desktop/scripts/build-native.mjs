/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Compiles the macOS corner-radius addon (src/native/corner_radius.m) into
// dist/corner_radius.node. Node-API is ABI-stable, so a plain clang build
// works across Electron versions; node_api symbols resolve from the Electron
// binary at load time via -undefined dynamic_lookup.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'darwin') process.exit(0);

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
mkdirSync(join(root, 'dist'), { recursive: true });

execFileSync(
  'clang',
  [
    join(root, 'src', 'native', 'corner_radius.m'),
    '-o', join(root, 'dist', 'corner_radius.node'),
    '-dynamiclib',
    '-undefined', 'dynamic_lookup',
    '-fobjc-arc',
    '-framework', 'AppKit',
    '-framework', 'QuartzCore',
    '-arch', 'arm64',
    '-arch', 'x86_64',
    '-mmacosx-version-min=11.0',
    '-DNAPI_VERSION=8',
    '-Wall',
    '-Werror',
  ],
  { stdio: 'inherit' },
);

// Package both slices so a packaged editor can record without Xcode installed.
const scratch = mkdtempSync(join(tmpdir(), 'refraction-recorder-'));
try {
  const slices = ['arm64', 'x86_64'].map(arch => {
    const output = join(scratch, arch);
    execFileSync('xcrun', ['swiftc', '-O', '-target', arch + '-apple-macos15.0',
      join(root, 'src/native/record-screen.swift'), '-o', output], { stdio: 'inherit' });
    return output;
  });
  execFileSync('xcrun', ['lipo', '-create', ...slices, '-output', join(root, 'dist/record-screen')]);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
