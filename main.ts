// main.ts — squeeze every screenshot in the set into the smallest PNG, losslessly.
//
// For each instance in /input/<id>/image.png (or $MAKEFUN_INPUT_DIR):
//   1. decode the stored RGBA PNG;
//   2. screen the lossless forms (palette by count and by luminance, grey,
//      grey+alpha, RGB, RGBA with a tRNS key) and their filter choices
//      (unfiltered, fixed Paeth, minimum-sum, fewest-pairs, brute force per
//      row), weighing each by zlib;
//   3. write the winner's filtered data with the smallest of three deflate
//      streams — this entry's own optimal-parsing deflate, zlib level 9, and
//      the screen's level 6 stream — as /output/<id>/image.png.
// Every pixel's red, green, blue and alpha decode back exactly, a fully
// transparent pixel's colour too. Deterministic: the same input bytes always
// give the same output bytes (no clock, no randomness, no environment input
// beyond the input/output directories).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync } from 'node:zlib';
import { decodePng } from './png.mjs';
import { pngOfForm, screen } from './squeeze.mjs';
import { deflateZlib } from './deflate.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  const best = screen(image.rgba, image.width, image.height);
  // The winner's filtered data, compressed and the smallest kept. The own
  // optimal-parsing deflate earns its keep only on the small forms (palette,
  // grey: about a megabyte of filtered data, where it beats zlib level 9 by
  // a couple of percent); on the multi-megabyte channel forms it costs
  // seconds for a fraction of a percent, so those take zlib level 9 alone.
  // Either way the run stays far inside the 60-second wall for the set.
  const streams = [best.zlib];
  if (best.data.length <= 1 << 20) streams.push(deflateZlib(best.data));
  const zlib9 = deflateSync(best.data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  streams.push(new Uint8Array(zlib9.buffer, zlib9.byteOffset, zlib9.length));
  let idat = streams[0];
  for (const s of streams) if (s.length < idat.length) idat = s;
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.width, image.height, best.form, idat));
}
