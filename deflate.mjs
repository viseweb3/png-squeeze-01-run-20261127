// deflate.mjs — a small optimal-parsing DEFLATE compressor, emitting a zlib stream.
//
// Why not Node's zlib: zlib's deflate (level 9) is a greedy lazy matcher with
// one Huffman table per block; an optimal parser chooses, for every position,
// the literal or match that minimises the total bit cost under the block's
// Huffman costs, and re-estimates those costs from its own parse. On the
// filtered screenshot data this is worth several percent over zlib level 9.
//
// Method, per block of at most 128 KiB (DEFLATE, RFC 1951):
//   1. find, for every position, the longest match in the last 32 KiB by hash
//      chains (at most 128 candidates a position);
//   2. a greedy lazy pass over those matches gives symbol frequencies, hence
//      estimated Huffman code lengths and bit costs;
//   3. a forward dynamic-programming parse minimises total cost: at each
//      position a literal, or a match of any length whose length code differs
//      (the largest length of each length symbol, at most 29 lengths);
//   4. the parse's own frequencies give the final Huffman lengths; the parse
//      is repeated once with those costs, and the block is written with a
//      dynamic Huffman block, or a fixed one when that is smaller.
// Everything is deterministic: no clock, no randomness, no environment input.

import { adler32 } from './png.mjs';

/** Largest input block a single dynamic/fixed Huffman block covers. A large block keeps the
 *  per-block Huffman header (tens of bytes) negligible on the highly compressible
 *  filtered screenshot data; the parse itself is linear in the block. */
const BLOCK = 1 << 20;
/** Hash-chain candidates visited per position while finding matches. A long chain
 *  reaches far matches (a repeated row 1,281 bytes back, through dense hashes),
 *  which the optimal parse then weighs against near ones; the early exit in the
 *  chain walk keeps the cost near one byte comparison per candidate. */
const MAX_CHAIN = 4096;
/** Deflate window: matches reach back at most this far. */
const WINDOW = 32768;
/** Longest match deflate allows. */
const MAX_MATCH = 258;

/** Length symbol bases (symbol 257 + index) and their extra bits. */
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
/** Largest length a length symbol covers. */
const LEN_MAX = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];
/** Distance symbol bases and their extra bits. */
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

/** Length symbol (0..28) of a match length. */
function lenSym(len) {
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Distance symbol (0..29) of a match distance. */
function distSym(d) {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= d) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Reverse the low `len` bits of `code` (deflate writes Huffman codes most-significant bit first). */
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

/**
 * Huffman code lengths for `freq` (Uint32Array), each at most `maxLen`.
 *
 * A heap-built Huffman tree gives the lengths; when its longest code is over
 * the limit, every weight is halved (rounding up, never to zero) and the tree
 * is built again, until the longest code fits. Halving flattens the tree —
 * once every weight is 1 the tree is balanced, at most ceil(log2 n) deep —
 * so this always ends with a valid, complete prefix code. Deterministic:
 * heap ties break by symbol index.
 */
function codeLengths(freq, maxLen) {
  const n = freq.length;
  const used = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) used.push(s);
  const lens = new Uint8Array(n);
  if (used.length === 0) return lens;
  if (used.length === 1) {
    lens[used[0]] = 1;
    return lens;
  }
  const weights = Uint32Array.from(freq);
  for (;;) {
    // Heap of tree nodes: { f: weight, s: symbol or node index }.
    const heap = used.map((s) => ({ f: weights[s], s }));
    const kids = [];
    const less = (a, b) => (a.f !== b.f ? a.f < b.f : a.s < b.s);
    const push = (node) => {
      heap.push(node);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (!less(heap[i], heap[p])) break;
        [heap[i], heap[p]] = [heap[p], heap[i]];
        i = p;
      }
    };
    const pop = () => {
      const top = heap[0];
      const last = heap.pop();
      if (heap.length > 0) {
        heap[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1;
          const r = l + 1;
          let m = i;
          if (l < heap.length && less(heap[l], heap[m])) m = l;
          if (r < heap.length && less(heap[r], heap[m])) m = r;
          if (m === i) break;
          [heap[i], heap[m]] = [heap[m], heap[i]];
          i = m;
        }
      }
      return top;
    };
    let next = n;
    while (heap.length > 1) {
      const a = pop();
      const b = pop();
      kids[next] = [a, b];
      push({ f: a.f + b.f, s: next });
      next++;
    }
    const root = pop().s;
    // Depths from the tree.
    const stack = [[root, 0]];
    let longest = 0;
    while (stack.length > 0) {
      const [node, d] = stack.pop();
      if (node < n) {
        lens[node] = d;
        if (d > longest) longest = d;
      } else {
        const [a, b] = kids[node];
        stack.push([a.s, d + 1], [b.s, d + 1]);
      }
    }
    if (longest <= maxLen) return lens;
    // Flatten: halve every weight (rounding up, never to zero) and rebuild.
    for (const s of used) weights[s] = (weights[s] + 1) >> 1;
  }
}

/** Canonical Huffman codes (bit-reversed, ready to write) for `lens`. */
function canonicalCodes(lens) {
  const maxLen = Math.max(1, ...lens);
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lens) blCount[l]++;
  blCount[0] = 0;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lens.length);
  for (let s = 0; s < lens.length; s++) {
    if (lens[s] !== 0) codes[s] = reverseBits(nextCode[lens[s]]++, lens[s]);
  }
  return codes;
}

/** Bit writer: bits go in least-significant-bit first, as deflate reads them. */
class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  write(bits, len) {
    this.acc |= (bits & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  align() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  toBytes() {
    return Uint8Array.from(this.bytes);
  }
}

/** Longest match at every position of data[start, end): { bestLen, bestDist }. */
function findMatches(data, start, end) {
  const n = end - start;
  const head = new Int32Array(1 << 15).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint16Array(n);
  let prevLen = 0;
  for (let i = 0; i + 2 < n; i++) {
    const h = ((data[start + i] << 10) ^ (data[start + i + 1] << 5) ^ data[start + i + 2]) & 0x7fff;
    let cand = head[h];
    let bl = 0;
    let bd = 0;
    let chain = 0;
    // A good match just behind shortens the search, as zlib's lazy matcher
    // does: a long chain is only worth walking where matches are poor.
    const maxChain = prevLen >= 32 ? MAX_CHAIN >> 2 : MAX_CHAIN;
    const maxLen = Math.min(MAX_MATCH, n - i);
    const limit = i - WINDOW < 0 ? 0 : i - WINDOW;
    while (cand >= limit && chain++ < maxChain) {
      if (bl >= 3 && data[start + cand + bl] !== data[start + i + bl]) {
        cand = prev[cand];
        continue;
      }
      let len = 0;
      while (len < maxLen && data[start + cand + len] === data[start + i + len]) len++;
      if (len > bl) {
        bl = len;
        bd = i - cand;
        if (len >= maxLen) break;
      }
      cand = prev[cand];
    }
    if (bl >= 3) {
      bestLen[i] = bl;
      bestDist[i] = bd;
    }
    prevLen = bl;
    prev[i] = head[h];
    head[h] = i;
  }
  return { bestLen, bestDist };
}

/**
 * A greedy lazy parse over the found matches, collecting symbol frequencies
 * into litFreq (286: literals and length symbols, 256 is end-of-block) and
 * distFreq (30). Returns nothing; the frequencies are the cost estimate.
 */
function greedyFrequencies(data, start, end, bestLen, bestDist, litFreq, distFreq) {
  const n = end - start;
  let i = 0;
  while (i < n) {
    const ml = bestLen[i];
    if (ml >= 3) {
      if (i + 1 < n && bestLen[i + 1] > ml + 1) {
        litFreq[data[start + i]]++;
        i++;
        continue;
      }
      litFreq[257 + lenSym(ml)]++;
      distFreq[distSym(bestDist[i])]++;
      i += ml;
    } else {
      litFreq[data[start + i]]++;
      i++;
    }
  }
  litFreq[256]++;
}

/** Bit costs of literals, match lengths and distances under given code lengths. */
function costTables(litLens, distLens) {
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = litLens[b];
  const lenCost = new Float64Array(MAX_MATCH + 1);
  for (let len = 3; len <= MAX_MATCH; len++) {
    const s = lenSym(len);
    lenCost[len] = litLens[257 + s] + LEN_EXTRA[s];
  }
  const distCost = new Float64Array(WINDOW + 1);
  for (let d = 1; d <= WINDOW; d++) {
    const s = distSym(d);
    distCost[d] = distLens[s] + DIST_EXTRA[s];
  }
  return { litCost, lenCost, distCost };
}

/**
 * The optimal parse of data[start, end) under the cost tables: a forward
 * dynamic program; at each position a literal, or a match of any length whose
 * length code differs. Returns the operations: { lit } or { len, dist }.
 */
function optimalParse(data, start, end, bestLen, bestDist, litCost, lenCost, distCost) {
  const n = end - start;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const parent = new Int32Array(n + 1);
  const plen = new Uint16Array(n + 1);
  const pdist = new Uint16Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === Infinity) continue;
    const lit = c + litCost[data[start + i]];
    if (lit < cost[i + 1]) {
      cost[i + 1] = lit;
      parent[i + 1] = i;
      plen[i + 1] = 0;
    }
    const ml = bestLen[i];
    if (ml >= 3) {
      const dc = distCost[bestDist[i]];
      for (let s = 28; s >= 0; s--) {
        if (LEN_BASE[s] > ml) continue;
        const len = Math.min(LEN_MAX[s], ml);
        const nc = c + lenCost[len] + dc;
        if (nc < cost[i + len]) {
          cost[i + len] = nc;
          parent[i + len] = i;
          plen[i + len] = len;
          pdist[i + len] = bestDist[i];
        }
      }
    }
  }
  const ops = [];
  let j = n;
  while (j > 0) {
    const p = parent[j];
    const l = plen[j];
    if (l === 0) ops.push({ lit: data[start + j - 1] });
    else ops.push({ len: l, dist: pdist[j] });
    j = p;
  }
  ops.reverse();
  return ops;
}

/** Symbol frequencies of a parse's operations. */
function frequenciesOf(ops) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (const op of ops) {
    if (op.lit !== undefined) litFreq[op.lit]++;
    else {
      litFreq[257 + lenSym(op.len)]++;
      distFreq[distSym(op.dist)]++;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

/** Write one operation's symbols with the given canonical codes. */
function writeOp(bw, op, litCodes, litLens, distCodes, distLens) {
  if (op.lit !== undefined) {
    bw.write(litCodes[op.lit], litLens[op.lit]);
    return;
  }
  const ls = lenSym(op.len);
  bw.write(litCodes[257 + ls], litLens[257 + ls]);
  if (LEN_EXTRA[ls] > 0) bw.write(op.len - LEN_BASE[ls], LEN_EXTRA[ls]);
  const ds = distSym(op.dist);
  bw.write(distCodes[ds], distLens[ds]);
  if (DIST_EXTRA[ds] > 0) bw.write(op.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
}

/** The fixed Huffman lengths (RFC 1951 section 3.2.6). */
const FIXED_LIT_LENS = (() => {
  const lens = new Uint8Array(288);
  for (let s = 0; s < 144; s++) lens[s] = 8;
  for (let s = 144; s < 256; s++) lens[s] = 9;
  for (let s = 256; s < 280; s++) lens[s] = 7;
  for (let s = 280; s < 288; s++) lens[s] = 8;
  return lens;
})();
const FIXED_DIST_LENS = new Uint8Array(30).fill(5);

/** Bits one operation costs with the given code lengths. */
function opBits(op, litLens, distLens) {
  if (op.lit !== undefined) return litLens[op.lit];
  const ls = lenSym(op.len);
  const ds = distSym(op.dist);
  return litLens[257 + ls] + LEN_EXTRA[ls] + distLens[ds] + DIST_EXTRA[ds];
}

/** Bits a fixed-Huffman block of `ops` costs (header included). */
function fixedBitSize(ops) {
  let bits = 3 + FIXED_LIT_LENS[256];
  for (const op of ops) bits += opBits(op, FIXED_LIT_LENS, FIXED_DIST_LENS);
  return bits;
}

/** The code-length-code order (RFC 1951 section 3.2.7). */
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/**
 * The dynamic block's header pieces for `litLens`/`distLens`: the trimmed
 * code counts, the run-length-encoded code lengths, and the code-length code.
 */
function dynamicHeader(litLens, distLens) {
  let hlit = 257;
  for (let s = 285; s >= 257; s--) if (litLens[s] !== 0) { hlit = s + 1; break; }
  let hdist = 1;
  for (let s = 29; s >= 1; s--) if (distLens[s] !== 0) { hdist = s + 1; break; }
  const all = new Uint8Array(hlit + hdist);
  all.set(litLens.subarray(0, hlit), 0);
  all.set(distLens.subarray(0, hdist), hlit);
  const seq = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    const total = run;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(run, 138);
        seq.push({ sym: 18, extra: take - 11, bits: 7 });
        run -= take;
      }
      if (run >= 3) {
        seq.push({ sym: 17, extra: run - 3, bits: 3 });
        run = 0;
      }
      for (let k = 0; k < run; k++) seq.push({ sym: 0 });
    } else {
      seq.push({ sym: v });
      run--;
      while (run >= 3) {
        const take = Math.min(run, 6);
        seq.push({ sym: 16, extra: take - 3, bits: 2 });
        run -= take;
      }
      for (let k = 0; k < run; k++) seq.push({ sym: v });
    }
    i += total;
  }
  const clFreq = new Uint32Array(19);
  for (const e of seq) clFreq[e.sym]++;
  const clLens = codeLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  return { hlit, hdist, hclen, seq, clLens };
}

/** Bits a dynamic-Huffman block of `ops` costs (header included). */
function dynamicBitSize(ops, litLens, distLens) {
  const h = dynamicHeader(litLens, distLens);
  let bits = 3 + 14 + 3 * h.hclen + litLens[256];
  for (const e of h.seq) bits += h.clLens[e.sym] + (e.bits || 0);
  for (const op of ops) bits += opBits(op, litLens, distLens);
  return bits;
}

/** Emit the operations as a fixed-Huffman block into the shared bit writer. */
function emitFixed(bw, ops, last) {
  bw.write(last ? 1 : 0, 1);
  bw.write(1, 2);
  const litCodes = canonicalCodes(FIXED_LIT_LENS);
  const distCodes = canonicalCodes(FIXED_DIST_LENS);
  for (const op of ops) writeOp(bw, op, litCodes, FIXED_LIT_LENS, distCodes, FIXED_DIST_LENS);
  bw.write(litCodes[256], FIXED_LIT_LENS[256]);
}

/** Emit the operations as a dynamic-Huffman block into the shared bit writer. */
function emitDynamic(bw, ops, last, litLens, distLens) {
  const h = dynamicHeader(litLens, distLens);
  const clCodes = canonicalCodes(h.clLens);
  bw.write(last ? 1 : 0, 1);
  bw.write(2, 2);
  bw.write(h.hlit - 257, 5);
  bw.write(h.hdist - 1, 5);
  bw.write(h.hclen - 4, 4);
  for (let k = 0; k < h.hclen; k++) bw.write(h.clLens[CL_ORDER[k]], 3);
  for (const e of h.seq) {
    bw.write(clCodes[e.sym], h.clLens[e.sym]);
    if (e.bits) bw.write(e.extra, e.bits);
  }
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  for (const op of ops) writeOp(bw, op, litCodes, litLens, distCodes, distLens);
  bw.write(litCodes[256], litLens[256]);
}

/** Emit the data as stored (uncompressed) blocks into the shared bit writer. */
function emitStored(bw, data, start, end, last) {
  bw.write(last ? 1 : 0, 1);
  bw.write(0, 2);
  bw.align();
  let at = start;
  for (;;) {
    const take = Math.min(65535, end - at);
    const isLast = last && at + take >= end;
    bw.bytes.push(isLast ? 1 : 0, take & 0xff, take >>> 8, ~take & 0xff, (~take >>> 8) & 0xff);
    for (let k = 0; k < take; k++) bw.bytes.push(data[at + k]);
    at += take;
    if (at >= end) break;
  }
}

/** Bits a stored block of `len` bytes costs from the writer's current position. */
function storedBitSize(bw, len) {
  const chunks = Math.max(1, Math.ceil(len / 65535));
  const pad = (8 - ((bw.nbits + 3) % 8)) % 8;
  return 3 + pad + 8 * (5 * chunks + len);
}

/** Compress one block of data[start, end) into the shared bit writer, in the smallest of dynamic, fixed or stored. */
function compressBlock(bw, data, start, end, last) {
  if (end - start === 0) {
    // An empty final block: a fixed empty block.
    bw.write(last ? 1 : 0, 1);
    bw.write(1, 2);
    const litCodes = canonicalCodes(FIXED_LIT_LENS);
    bw.write(litCodes[256], FIXED_LIT_LENS[256]);
    return;
  }
  const { bestLen, bestDist } = findMatches(data, start, end);
  // Estimate costs from a greedy lazy parse.
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  greedyFrequencies(data, start, end, bestLen, bestDist, litFreq, distFreq);
  let litLens = codeLengths(litFreq, 15);
  let distLens = codeLengths(distFreq, 15);
  if (distFreq.every((f) => f === 0)) {
    // No match at all: a valid dynamic block still needs one distance code.
    distLens = new Uint8Array(30);
    distLens[0] = 1;
  }
  let ops;
  for (let pass = 0; pass < 2; pass++) {
    const { litCost, lenCost, distCost } = costTables(litLens, distLens);
    ops = optimalParse(data, start, end, bestLen, bestDist, litCost, lenCost, distCost);
    const f = frequenciesOf(ops);
    litLens = codeLengths(f.litFreq, 15);
    distLens = codeLengths(f.distFreq, 15);
    if (f.distFreq.every((x) => x === 0)) {
      distLens = new Uint8Array(30);
      distLens[0] = 1;
    }
  }
  const dynBits = dynamicBitSize(ops, litLens, distLens);
  const fixBits = fixedBitSize(ops);
  const stoBits = storedBitSize(bw, end - start);
  if (stoBits <= dynBits && stoBits <= fixBits) emitStored(bw, data, start, end, last);
  else if (dynBits <= fixBits) emitDynamic(bw, ops, last, litLens, distLens);
  else emitFixed(bw, ops, last);
}

/**
 * The zlib stream (RFC 1950) of `data`: header, optimal-parsing deflate blocks,
 * Adler-32. Deterministic: the same bytes in give the same bytes out.
 */
export function deflateZlib(data) {
  const bw = new BitWriter();
  if (data.length === 0) {
    compressBlock(bw, data, 0, 0, true);
  } else {
    for (let off = 0; off < data.length; off += BLOCK) {
      const end = Math.min(data.length, off + BLOCK);
      compressBlock(bw, data, off, end, end === data.length);
    }
  }
  bw.align();
  const body = bw.toBytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}
