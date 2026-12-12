// Previews for files the browser can't show as <img>: camera RAWs (the embedded JPEG every RAW
// carries), Photoshop files (the flattened composite, or the small thumbnail resource) and HEIC
// (decoded by the browser where it can, e.g. Safari). Each returns a JPEG Blob (≤ 640 px) or null.
// Runs in the browser like the video posters: shared hosting has no dcraw/ImageMagick.

const MAX = 640;
const RAW = ['cr2', 'cr3', 'nef', 'nrw', 'arw', 'srf', 'sr2', 'dng', 'raf', 'orf', 'rw2', 'pef', 'srw', '3fr', 'iiq'];
const ext = (name) => (String(name || '').split('.').pop() || '').toLowerCase();

/** 'raw' | 'psd' | 'heic' | 'ai' | null — by file name. */
export function specialKind(name) {
  const e = ext(name);
  if (RAW.includes(e)) return 'raw';
  if (e === 'psd' || e === 'psb') return 'psd';
  if (e === 'heic' || e === 'heif') return 'heic';
  if (e === 'ai') return 'ai';
  return null;
}

/** Draw a bitmap scaled to MAX (optionally rotated by a TIFF orientation 3/6/8) and encode as JPEG. */
async function toJpeg(bmp, orientation = 1) {
  const rot = orientation === 6 || orientation === 8;
  const s = Math.min(1, MAX / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * s), h = Math.round(bmp.height * s);
  const c = document.createElement('canvas');
  c.width = rot ? h : w; c.height = rot ? w : h;
  const g = c.getContext('2d');
  if (orientation === 3) { g.translate(w, h); g.rotate(Math.PI); }
  if (orientation === 6) { g.translate(h, 0); g.rotate(Math.PI / 2); }
  if (orientation === 8) { g.translate(0, w); g.rotate(-Math.PI / 2); }
  g.drawImage(bmp, 0, 0, w, h);
  if (bmp.close) bmp.close();
  return new Promise((r) => c.toBlob((b) => r(b), 'image/jpeg', 0.82));
}

/** Orientation tag (0x0112) from a TIFF header (CR2/NEF/ARW/DNG/ORF/RW2…), else 1. */
export function tiffOrientation(b) {
  const le = b[0] === 0x49 && b[1] === 0x49, be = b[0] === 0x4D && b[1] === 0x4D;
  if (!le && !be) return 1;
  const u16 = (o) => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
  const u32 = (o) => (le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0 : ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0);
  const ifd = u32(4);
  if (ifd + 2 > b.length) return 1;
  for (let i = 0, n = u16(ifd); i < n; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > b.length) break;
    if (u16(e) === 0x0112) return u16(e + 8) || 1;
  }
  return 1;
}

/** The biggest decodable embedded JPEG in the first MBs of a RAW. */
export async function rawPreview(buf) {
  const b = new Uint8Array(buf);
  const starts = [];
  for (let i = 0; i < b.length - 3 && starts.length < 12; i++) {
    if (b[i] === 0xFF && b[i + 1] === 0xD8 && b[i + 2] === 0xFF) starts.push(i);
  }
  // From each start to the end of the buffer: a JPEG decoder stops at its own end marker, and a
  // preview with a tiny thumbnail inside its EXIF still decodes as the big one.
  let best = null;
  for (const s of starts) {
    try {
      const bmp = await createImageBitmap(new Blob([b.subarray(s)], { type: 'image/jpeg' }));
      if (!best || bmp.width > best.width) { if (best && best.close) best.close(); best = bmp; } else if (bmp.close) bmp.close();
      if (best.width >= 1600) break;
    } catch { /* raw sensor data that happened to look like a JPEG start */ }
  }
  if (!best || best.width < 160) return null;
  let o = tiffOrientation(b);
  if (o === 1) { // CR3: the orientation sits in the CMT1 box (a TIFF header)
    for (let i = 0; i < Math.min(b.length - 8, 65536); i++) if (b[i] === 0x43 && b[i + 1] === 0x4D && b[i + 2] === 0x54 && b[i + 3] === 0x31) { o = tiffOrientation(b.subarray(i + 4)); break; }
  }
  // Embedded previews are stored unrotated; only turn when the picture isn't already portrait.
  if ((o === 6 || o === 8) && best.height > best.width) o = 1;
  return toJpeg(best, o);
}

/** PackBits (PSD RLE) one row. */
function unpackRow(src, pos, len, out) {
  let i = pos, o = 0;
  const end = pos + len;
  while (i < end && o < out.length) {
    const n = src[i++];
    if (n < 128) { for (let k = 0; k <= n && o < out.length; k++) out[o++] = src[i++]; }
    else if (n > 128) { const v = src[i++]; for (let k = 0; k < 257 - n && o < out.length; k++) out[o++] = v; }
  }
}

/** Flattened composite of an 8-bit RGB/gray PSD/PSB, sampled down while decoding; else the thumbnail resource. */
export async function psdPreview(buf) {
  const v = new DataView(buf), u = new Uint8Array(buf);
  if (buf.byteLength < 34 || v.getUint32(0) !== 0x38425053) return null; // "8BPS"
  const psb = v.getUint16(4) === 2;
  const ch = v.getUint16(12), h = v.getUint32(14), w = v.getUint32(18), depth = v.getUint16(22), mode = v.getUint16(24);
  let o = 26;
  o += 4 + v.getUint32(o); // color mode data
  const resStart = o + 4, resEnd = resStart + v.getUint32(o);
  o = resEnd;
  if (o + 8 <= buf.byteLength) o += (psb ? 8 + Number(v.getBigUint64(o)) : 4 + v.getUint32(o)); // layers: skipped
  const composite = depth === 8 && (mode === 3 || mode === 1) && o + 2 <= buf.byteLength;
  if (composite) {
    try {
      const comp = v.getUint16(o); o += 2;
      const nch = mode === 3 ? Math.min(ch, 3) : 1;
      const k = Math.max(1, Math.ceil(Math.max(w, h) / MAX));
      const w2 = Math.floor(w / k), h2 = Math.floor(h / k);
      const img = new ImageData(w2, h2);
      const row = new Uint8Array(w);
      const cw = psb ? 4 : 2;
      const counts = comp === 1 ? o : -1;
      let data = comp === 1 ? o + ch * h * cw : o;
      for (let c = 0; c < ch; c++) {
        for (let y = 0; y < h; y++) {
          const len = comp === 1 ? (psb ? v.getUint32(counts + (c * h + y) * 4) : v.getUint16(counts + (c * h + y) * 2)) : w;
          if (c < nch && y % k === 0 && y / k < h2) {
            if (comp === 1) unpackRow(u, data, len, row); else row.set(u.subarray(data, data + w));
            const yy = y / k;
            for (let x = 0; x < w2; x++) {
              const p = (yy * w2 + x) * 4, val = row[x * k];
              if (nch === 1) { img.data[p] = img.data[p + 1] = img.data[p + 2] = val; } else img.data[p + c] = val;
              img.data[p + 3] = 255;
            }
          }
          data += len;
        }
      }
      return toJpeg(await createImageBitmap(img));
    } catch { /* fall through to the thumbnail resource */ }
  }
  // Image resource 1036 (or old 1033): a small JPEG Photoshop keeps for file browsers.
  for (let p = resStart; p + 12 < Math.min(resEnd, buf.byteLength);) {
    if (v.getUint32(p) !== 0x3842494D) break; // "8BIM"
    const id = v.getUint16(p + 4);
    let q = p + 6;
    const nameLen = u[q]; q += 1 + nameLen + ((1 + nameLen) % 2);
    const size = v.getUint32(q); q += 4;
    if ((id === 1036 || id === 1033) && size > 28) {
      try { return toJpeg(await createImageBitmap(new Blob([u.subarray(q + 28, q + size)], { type: 'image/jpeg' }))); } catch { return null; }
    }
    p = q + size + (size % 2);
  }
  return null;
}

/** HEIC: whatever the browser can decode itself (Safari does, Chrome doesn't). */
export async function imagePreview(blob) {
  try { return await toJpeg(await createImageBitmap(blob)); } catch { return null; }
}
