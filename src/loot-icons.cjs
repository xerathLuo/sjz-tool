const { PNG } = require('pngjs');
const jpeg = require('jpeg-js');

const SIDE = 12;
const MAX_PIXELS = 16_000_000;
const MAX_BYTES = 32 * 1024 * 1024;
const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex');

function decodeImage(bytes) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!data.length || data.length > MAX_BYTES) throw new Error('图片大小须在 32 MB 以内。');
  if (data.length >= 24 && data.subarray(0, 8).equals(pngHeader)) {
    const w = data.readUInt32BE(16);
    const h = data.readUInt32BE(20);
    if (!w || !h || w * h > MAX_PIXELS || Math.max(w, h) > 8192) throw new Error('图片过大，请裁剪物品区域后再试。');
    return PNG.sync.read(data);
  }
  if (data[0] === 255 && data[1] === 216) {
    const image = jpeg.decode(data, { useTArray: true, maxResolutionInMP: 16, maxMemoryUsageInMB: 192 });
    if (Math.max(image.width, image.height) > 8192) throw new Error('图片过大，请裁剪物品区域后再试。');
    return image;
  }
  throw new Error('请选择有效的 PNG 或 JPEG 图片。');
}

// The reference artwork has transparency. In a screenshot the same silhouette
// has to be separated from the tinted inventory tile and its text overlays.
function signature(image, box, reference = false, hideLabels = false) {
  const { width, height, data } = image;
  const { x, y, w, h } = box ?? { x: 0, y: 0, w: width, h: height };
  const n = 64;
  const rgb = new Uint8Array(n * n * 3);
  const mask = new Uint8Array(n * n);
  let transparent = false;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const at = (Math.min(height - 1, y + Math.floor((j + .5) * h / n)) * width
        + Math.min(width - 1, x + Math.floor((i + .5) * w / n))) * 4;
      const k = j * n + i;
      rgb.set(data.subarray(at, at + 3), k * 3);
      mask[k] = data[at + 3] > 64 ? 1 : 0;
      if (!mask[k]) transparent = true;
    }
  }
  if (!reference || !transparent) {
    // Use the most frequent border colour on each horizontal band. Quality
    // backgrounds vary between tiles and can have a vertical gradient.
    for (let band = 0; band < n; band += 8) {
      const colors = new Map();
      for (let j = band; j < band + 8; j++) {
        for (const i of [3, 4, 6, 8, 54, 57, 59, 60]) {
          const k = (j * n + i) * 3;
          const key = (rgb[k] >> 3) * 1024 + (rgb[k + 1] >> 3) * 32 + (rgb[k + 2] >> 3);
          colors.set(key, (colors.get(key) ?? 0) + 1);
        }
      }
      let winner = 0;
      for (const [k, count] of colors) if (count > (colors.get(winner) ?? 0)) winner = k;
      const bg = [(winner >> 10) * 8 + 4, ((winner >> 5) & 31) * 8 + 4, (winner & 31) * 8 + 4];
      for (let j = band; j < band + 8; j++) for (let i = 0; i < n; i++) {
        const k = j * n + i;
        const diff = Math.max(...bg.map((v, c) => Math.abs(rgb[k * 3 + c] - v)));
        mask[k] = i >= 2 && j >= 2 && i < n - 2 && j < n - 2 && diff > 23 ? 1 : 0;
        if (hideLabels && ((j < 15 && i < 57) || (j > 48 && (i < 15 || i > 43)))) mask[k] = 0;
      }
    }
    // Discard the small disconnected glyphs around the main object.
    const seen = new Uint8Array(mask.length);
    const parts = [];
    for (let k = 0; k < mask.length; k++) {
      if (!mask[k] || seen[k]) continue;
      const part = [k];
      seen[k] = 1;
      for (let at = 0; at < part.length; at++) {
        const p = part[at];
        for (const q of [p - 1, p + 1, p - n, p + n]) {
          if (mask[q] && !seen[q]) { seen[q] = 1; part.push(q); }
        }
      }
      parts.push(part);
    }
    const max = parts.reduce((v, part) => Math.max(v, part.length), 0);
    for (const part of parts) {
      if (part.length < Math.max(12, max * .075)) for (const k of part) mask[k] = 0;
    }
  }
  let left = n, top = n, right = 0, bottom = 0, count = 0;
  for (let k = 0; k < mask.length; k++) if (mask[k]) {
    const i = k % n, j = Math.floor(k / n);
    left = Math.min(left, i); right = Math.max(right, i);
    top = Math.min(top, j); bottom = Math.max(bottom, j);
    count++;
  }
  if (count < 24) return null;
  const dw = right - left + 1, dh = bottom - top + 1;
  const pixels = Buffer.alloc(SIDE * SIDE * 4);
  for (let j = 0; j < SIDE; j++) for (let i = 0; i < SIDE; i++) {
    const out = (j * SIDE + i) * 4;
    const sum = [0, 0, 0];
    let used = 0;
    for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
      const xx = left + Math.floor((i + (sx + .5) / 4) * dw / SIDE);
      const yy = top + Math.floor((j + (sy + .5) / 4) * dh / SIDE);
      const k = yy * n + xx;
      if (!mask[k]) continue;
      for (let c = 0; c < 3; c++) sum[c] += rgb[k * 3 + c];
      used++;
    }
    if (used) for (let c = 0; c < 3; c++) pixels[out + c] = Math.round(sum[c] / used);
    pixels[out + 3] = Math.round(255 * used / 16);
  }
  return { ratio: (dw * w) / (dh * h), pixels };
}

function rotated(s) {
  const pixels = Buffer.alloc(s.pixels.length);
  for (let j = 0; j < SIDE; j++) for (let i = 0; i < SIDE; i++) {
    const from = (j * SIDE + i) * 4, to = (i * SIDE + SIDE - 1 - j) * 4;
    s.pixels.copy(pixels, to, from, from + 4);
  }
  return { pixels, ratio: 1 / s.ratio };
}

function similarity(a, b) {
  const aspect = Math.abs(Math.log(a.ratio / b.ratio));
  if (aspect > 1.05) return 0;
  let difference = 0, area = 0;
  for (let p = 0; p < a.pixels.length; p += 4) {
    const l = a.pixels, r = b.pixels;
    const aa = l[p + 3], ba = r[p + 3];
    const color = Math.abs(l[p] - r[p]) + Math.abs(l[p + 1] - r[p + 1]) + Math.abs(l[p + 2] - r[p + 2]);
    difference += Math.abs(aa - ba) * .76 + Math.min(aa, ba) * color / 540;
    area += Math.max(aa, ba);
  }
  return 1 - difference / Math.max(1, area) - aspect * .14;
}

function tileGrade(image, box) {
  const channels = [[], [], []];
  for (const y of [.32, .52, .68, .73]) for (const x of [.035, .055, .90, .96]) {
    const p = ((box.y + Math.floor(y * box.h)) * image.width + box.x + Math.floor(x * box.w)) * 4;
    for (let c = 0; c < 3; c++) channels[c].push(image.data[p + c]);
  }
  const [r, g, b] = channels.map(a => a.sort((x, y) => x - y)[a.length >> 1]);
  if (r - g >= 6 && g - b >= 4) return 5;
  if (r - g >= 7 && b >= g) return 6;
  if (b - g >= 5 && g - r >= 5) return 3;
  if (b - g >= 6 && r >= g - 3) return 4;
  if (g - r >= 5 && g - b >= 3) return 2;
  return null;
}

// Compare the actual tile artwork in place, omitting the title and quantity
// bands. Flat backgrounds and two similarly shaped silhouettes are insufficient.
function tileArtwork(image, box, shiftX = 0, shiftY = 0) {
  const samples = [];
  for (let j = 0; j < 8; j++) for (let i = 0; i < 10; i++) {
    const sums = [0, 0, 0];
    for (const dy of [.125, .375, .625, .875]) for (const dx of [.125, .375, .625, .875]) {
      const x = box.x + Math.floor(box.w * (.07 + shiftX + .86 * (i + dx) / 10));
      const y = box.y + Math.floor(box.h * (.28 + shiftY + .47 * (j + dy) / 8));
      const p = (y * image.width + x) * 4;
      for (let c = 0; c < 3; c++) sums[c] += image.data[p + c];
    }
    for (const sum of sums) samples.push(sum / 16);
  }
  return samples;
}

function sameArtwork(a, b) {
  const means = [0, 0, 0];
  for (let i = 0; i < a.length; i++) means[i % 3] += a[i] / (a.length / 3);
  let variance = 0, difference = 0;
  for (let i = 0; i < a.length; i++) {
    variance += (a[i] - means[i % 3]) ** 2;
    difference += (a[i] - b[i]) ** 2;
  }
  return variance > a.length * 100 && difference < variance * .10;
}

// Check the shortlist against the original coloured tile. This preserves the
// position and size of small objects whose text overlaps their silhouette.
function placedScore(image, box, ref) {
  const { x, y, w, h } = box, { data, width } = image;
  const background = (Math.floor(y + h * .60) * width + Math.floor(x + w * .05)) * 4;
  const bg = [data[background], data[background + 1], data[background + 2]];
  let best = 0, angle = ref;
  for (let turn = 0; turn < 4; turn++) {
    if (turn) angle = rotated(angle);
    for (const scale of [.47, .57, .68, .79, .91]) {
      const ww = Math.min(w, h * angle.ratio) * scale, hh = ww / angle.ratio;
      for (const center of [.50, .56]) {
        let dot = 0, model = 0, observed = 0;
        for (let j = 0; j < SIDE; j++) for (let i = 0; i < SIDE; i++) {
          const xx = w * .5 + ((i + .5) / SIDE - .5) * ww;
          const yy = h * center + ((j + .5) / SIDE - .5) * hh;
          if (yy >= h || (yy < h * .21 && xx < w * .77) || (yy > h * .80 && xx > w * .63)) continue;
          const at = (Math.floor(y + yy) * width + Math.floor(x + xx)) * 4;
          const p = (j * SIDE + i) * 4, alpha = angle.pixels[p + 3] / 255;
          for (let c = 0; c < 3; c++) {
            const m = alpha * (angle.pixels[p + c] - bg[c]), v = data[at + c] - bg[c];
            dot += m * v; model += m * m; observed += v * v;
          }
        }
        if (model && observed > model * .12) best = Math.max(best, dot / Math.sqrt(model * observed));
      }
    }
  }
  return best;
}

function rankIcons(s, refs, box, image, namedId) {
  if (!s) return [];
  const rotations = [s];
  for (let i = 1; i < 4; i++) rotations.push(rotated(rotations[i - 1]));
  const best = [];
  let named;
  for (const ref of refs) {
    const footprint = ref.cols / ref.rows, tile = box.w / box.h;
    const shape = Math.min(Math.abs(Math.log(footprint / tile)), Math.abs(Math.log(footprint * tile)));
    let score = 0;
    for (const angle of rotations) score = Math.max(score, similarity(angle, ref));
    score -= Math.min(.11, shape * .09);
    if (ref.itemId === namedId) named = { itemId: ref.itemId, score, ref };
    if (score < .39 || (best.length === 24 && score <= best[23].score)) continue;
    best.push({ itemId: ref.itemId, score, ref });
    best.sort((a, b) => b.score - a.score);
    if (best.length > 24) best.pop();
  }
  // OCR can name a specific reference even when rotating the tile shifts
  // the initial silhouette. Compare that reference with the original pixels.
  if (named && !best.some(b => b.itemId === namedId)) best.push(named);
  if (image) for (const b of best) {
    const placed = placedScore(image, box, b.ref);
    b.score = b.score * .35 + placed * .65;
  }
  return best.sort((a, b) => b.score - a.score).slice(0, 5).map(({ itemId, score }) => ({ itemId, score }));
}

function parseIconOverrides(serialized) {
  const parsed = JSON.parse(serialized);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new SyntaxError('无效的图标索引');
  const encodedSize = Math.ceil(SIDE * SIDE * 4 / 3) * 4;
  for (const icon of Object.values(parsed)) {
    if (!icon || typeof icon.pixels !== 'string' || icon.pixels.length !== encodedSize || !/^[A-Za-z0-9+/]+$/.test(icon.pixels)
      || !Number.isFinite(icon.ratio) || icon.ratio <= 0 || !(icon.cols > 0) || !(icon.rows > 0)) throw new SyntaxError('无效的图标特征');
  }
  return parsed;
}

function encodeIcon(bytes, spec) {
  const s = signature(decodeImage(bytes), null, true);
  if (!s) throw new Error('参考图没有清晰的物品图案。');
  return { ...spec, ratio: Number(s.ratio.toFixed(4)), pixels: s.pixels.toString('base64') };
}

module.exports = { decodeImage, encodeIcon, parseIconOverrides, rankIcons, sameArtwork, signature, tileArtwork, tileGrade, MAX_BYTES };
