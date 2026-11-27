// png-squeeze: a lossless PNG optimizer for 1280x720 screenshots.
//
// Reads each /input/<id>/image.png (stored RGBA PNG), re-encodes it losslessly
// in as few bytes as possible, and writes /output/<id>/image.png.
//
// How it squeezes:
//  * Colour-form reduction: a palette (<=256 distinct colours), grey (type 0)
//    or grey+alpha (type 4) when every pixel is grey, RGB (type 2) when every
//    pixel is opaque, RGBA (type 6) otherwise; a single transparent colour can
//    be keyed with tRNS instead of carrying an alpha channel.
//  * Per-row filter choice: for every row, all five PNG filters are tried and
//    the best is picked by several strategies (minimum absolute sum, fewest
//    distinct byte pairs, and brute force: each filter actually compressed
//    with zlib against the preceding 32 KiB). Candidate encodings are then
//    ranked by a fast deflate, the best few re-ranked at level 6, and the
//    winner written with zlib level 9 (two strategies, smaller kept).
//  * Everything is deterministic: fixed iteration order, no clock, no
//    randomness, no network, no files outside /input, /output and the repo.
//
// Node 22, built-ins only. One run answers all 8 instances of a set.

import { deflateSync, inflateSync, constants as z } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------- CRC32 / PNG writing

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // interlace
  return d;
}

function pngOf(chunks) {
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  let total = sig.length;
  const parts = chunks.map(([t, d]) => chunk(t, d));
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  out.set(sig, 0);
  let at = sig.length;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------- PNG decoding

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Unfilter one row (type 0..4) into `out`; `prev` is the previous raw row.
function unfilterRow(type, row, prev, bpp, out) {
  const n = row.length;
  if (type === 0) {
    out.set(row);
    return;
  }
  if (type === 1) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? out[i - bpp] : 0;
      out[i] = (row[i] + left) & 0xff;
    }
    return;
  }
  if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (row[i] + (prev ? prev[i] : 0)) & 0xff;
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? out[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      out[i] = (row[i] + ((left + up) >> 1)) & 0xff;
    }
    return;
  }
  // type 4: Paeth
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? out[i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
    out[i] = (row[i] + paeth(left, up, upLeft)) & 0xff;
  }
}

// Decode a bit-depth-8, non-interlaced PNG into RGBA bytes.
function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) {
    throw new Error('not a PNG');
  }
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let bitDepth = 8;
  let interlace = 0;
  let plte = null;
  let trns = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0 || !(colourType in CHANNELS)) {
    throw new Error('unsupported PNG (bit depth / interlace / colour type ' + colourType + ')');
  }
  const ch = CHANNELS[colourType];
  const bpp = colourType === 3 ? 1 : ch;
  const stride = width * bpp;
  const total = idat.reduce((a, b) => a + b.length, 0);
  const zipped = new Uint8Array(total);
  let off = 0;
  for (const part of idat) {
    zipped.set(part, off);
    off += part.length;
  }
  const raw = inflateSync(zipped);
  const rgba = new Uint8Array(width * height * 4);
  let prev = null;
  let pos = 0;
  const rowBuf = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const ftype = raw[pos++];
    const row = raw.subarray(pos, pos + stride);
    pos += stride;
    unfilterRow(ftype, row, prev, bpp, rowBuf);
    const base = y * width * 4;
    if (colourType === 6) {
      rgba.set(rowBuf, base);
    } else if (colourType === 2) {
      for (let x = 0, s = 0; x < width; x++, s += 3) {
        rgba[base + x * 4] = rowBuf[s];
        rgba[base + x * 4 + 1] = rowBuf[s + 1];
        rgba[base + x * 4 + 2] = rowBuf[s + 2];
        rgba[base + x * 4 + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const g = rowBuf[x];
        rgba[base + x * 4] = g;
        rgba[base + x * 4 + 1] = g;
        rgba[base + x * 4 + 2] = g;
        rgba[base + x * 4 + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0, s = 0; x < width; x++, s += 2) {
        const g = rowBuf[s];
        rgba[base + x * 4] = g;
        rgba[base + x * 4 + 1] = g;
        rgba[base + x * 4 + 2] = g;
        rgba[base + x * 4 + 3] = rowBuf[s + 1];
      }
    } else {
      // palette
      for (let x = 0; x < width; x++) {
        const idx = rowBuf[x];
        rgba[base + x * 4] = plte[idx * 3];
        rgba[base + x * 4 + 1] = plte[idx * 3 + 1];
        rgba[base + x * 4 + 2] = plte[idx * 3 + 2];
        rgba[base + x * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev = rowBuf.slice();
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- Image analysis

// What an image holds: opaque? grey? its distinct colours (null when >256).
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every non-opaque pixel is that exact value at alpha 0, and
// no opaque pixel uses the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// Palette entries in trial order: transparent entries first (by alpha),
// then by `order` ('count' = most frequent first, 'luminance' = darkest
// first, 'first' = first appearance in scan order).
function paletteOrder(colours, order, firstSeen) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return firstSeen.get(x.word) - firstSeen.get(y.word);
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order, firstSeen) {
  const entries = paletteOrder(colours, order, firstSeen);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// Every colour form the image can be written in exactly, each with the
// filter strategies worth trying for it.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  // First-appearance order for the 'first' palette trial.
  let firstSeen = null;
  if (colours !== null) {
    firstSeen = new Map();
    const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length >>> 2);
    for (let i = 0; i < u32.length; i++) if (!firstSeen.has(u32[i])) firstSeen.set(u32[i], i);
    for (const order of ['count', 'luminance', 'first']) {
      const p = paletteForm(rgba, colours, order, firstSeen);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        filters: order === 'count' ? [0] : [0, 'minsum', 'brute'],
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------- Filtering

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
    return;
  }
  if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (prev ? prev[i] : 0)) & 0xff;
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      out[i] = (cur[i] - ((left + up) >> 1)) & 0xff;
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
    out[i] = (cur[i] - paeth(left, up, upLeft)) & 0xff;
  }
}

// Sum of absolute values of a filtered row read as signed bytes.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const PAIR_SEEN = new Uint32Array(65536);
let pairStamp = 0;
function pairsOf(row) {
  let n = 0;
  const stamp = ++pairStamp;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (PAIR_SEEN[pair] !== stamp) {
      PAIR_SEEN[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;

// Filter `samples` (height rows of width*bpp) by `choice`: a fixed filter
// type, 'minsum', 'pairs' or 'brute'. Returns the filtered byte stream
// (each row behind its filter byte).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1));
      else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- Screening + encoding

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Pick the smallest PNG for one image: screen every form/filter choice at
// a fast deflate level, re-rank the best few at level 6, write the winner
// at level 9 (two strategies, smaller kept).
function encodeImage(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const overhead = chunkBytes(form);
    const ranked = [];
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const quick = deflateSync(data, { level: 1, memLevel: 8 }).length + overhead;
      ranked.push({ choice, data, quick });
    }
    ranked.sort((a, b) => a.quick - b.quick);
    // Re-rank at level 6 the best three by the fast level, always including
    // the two principled per-row strategies (they can be mis-ranked by
    // the fast level yet win at full compression).
    const shortlist = ranked.slice(0, 3);
    for (const cand of ranked) {
      if ((cand.choice === 'brute' || cand.choice === 'minsum') && !shortlist.includes(cand)) shortlist.push(cand);
    }
    const mids = [];
    for (const cand of shortlist) {
      const mid = deflateSync(cand.data, { level: 6, memLevel: 8 }).length + overhead;
      mids.push({ cand, mid });
    }
    mids.sort((a, b) => a.mid - b.mid);
    // Final level-9 write (two strategies) for the best two at level 6;
    // keep the smallest complete file, chunk overhead included.
    for (const { cand, mid } of mids.slice(0, 2)) {
      const a = deflateSync(cand.data, { level: 9, memLevel: 9, strategy: z.Z_DEFAULT_STRATEGY });
      const b = deflateSync(cand.data, { level: 9, memLevel: 9, strategy: z.Z_FILTERED });
      const bytes = Math.min(a.length, b.length) + overhead;
      if (best === null || bytes < best.bytes) {
        best = { form, data: cand.data, bytes, zlib: a.length <= b.length ? a : b };
      }
    }
  }
  const chunks = [['IHDR', ihdr(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(best.zlib)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- Main

for (const id of readdirSync(INPUT).sort()) {
  const dir = join(INPUT, id);
  let st;
  try {
    st = statSync(dir);
  } catch {
    continue;
  }
  if (!st.isDirectory()) continue;
  const image = decodePng(new Uint8Array(readFileSync(join(dir, 'image.png'))));
  if (image.width !== WIDTH || image.height !== HEIGHT) throw new Error(id + ': expected 1280x720, got ' + image.width + 'x' + image.height);
  const out = encodeImage(image.rgba, image.width, image.height);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), out);
}
