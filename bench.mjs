// bench.mjs — demo/benchmark: run main.ts on a set of screenshots and print
// before/after sizes per instance.
//
// Usage (from the repository root):
//   MAKEFUN_INPUT_DIR=<dir> node bench.mjs [output-dir]
// With no input dir given it uses the kit's practice set beside this repo
// (../png-squeeze-01-run-20261127-kit/practice/input) when it exists.
// Output goes to [output-dir] (default /tmp/out-png-squeeze-01-run-20261127).
// It prints each instance's stored input bytes, the answer's bytes, the
// saving, and the total — the numbers in the README's benchmark table come
// from this script plus the kit scorer's points.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const input = process.env.MAKEFUN_INPUT_DIR ?? join(root, '..', 'png-squeeze-01-run-20261127-kit', 'practice', 'input');
const output = process.argv[2] ?? '/tmp/out-png-squeeze-01-run-20261127';
if (!existsSync(input)) {
  console.error(`no input set at ${input} (set MAKEFUN_INPUT_DIR)`);
  process.exit(1);
}
mkdirSync(output, { recursive: true });
const started = Date.now();
execFileSync(process.execPath, [join(root, 'main.ts')], {
  env: { ...process.env, MAKEFUN_INPUT_DIR: input, MAKEFUN_OUTPUT_DIR: output },
  stdio: 'inherit',
});
const ms = Date.now() - started;
const ids = readdirSync(input).sort();
let totalIn = 0;
let totalOut = 0;
console.log('instance  stored bytes  squeezed bytes  saved');
for (const id of ids) {
  const inBytes = statSync(join(input, id, 'image.png')).size;
  const outBytes = statSync(join(output, id, 'image.png')).size;
  totalIn += inBytes;
  totalOut += outBytes;
  const saved = ((1 - outBytes / inBytes) * 100).toFixed(1);
  console.log(`${id}  ${String(inBytes).padStart(12)}  ${String(outBytes).padStart(14)}  ${saved}%`);
}
console.log(`total     ${String(totalIn).padStart(12)}  ${String(totalOut).padStart(14)}  ${((1 - totalOut / totalIn) * 100).toFixed(1)}%`);
console.log(`ran ${ids.length} instances in ${(ms / 1000).toFixed(1)}s (limit 60s)`);
