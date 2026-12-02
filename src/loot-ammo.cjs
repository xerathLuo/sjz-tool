const { PSM } = require('tesseract.js');
const { tileGrade } = require('./loot-icons.cjs');
const { localTileBounds } = require('./loot-layout.cjs');
const { labelCrop } = require('./loot-ocr.cjs');

// Keep the model suffix, including +P and ST+, separate from the calibre.
const namePrefix = /^(?:\d+(?:\.\d+)?\s*[x×*]\s*\d+(?:mm|R)?|\.300\s*BLK|\.45\s*ACP|\.50\s*(?:BMG|AE)|\.338\s*Lap\s*Mag|\.357\s*Magnum|45-70\s*Govt|12\s*Gauge)\s*/i;
const modelKey = s => s.normalize('NFKC').toUpperCase().replace(/[^\p{L}\d+]/gu, '');

function caliber(text) {
  const s = text.normalize('NFKC').toUpperCase().trim().replace(/\s/g, '')
    .replace(/^(\d{1,2})[-,·](\d{1,2})(?=[X×*…])/, '$1.$2');
  if (/^\.?300(?:[^\d]|$)/.test(s)) return '300BLK';
  if (/^\.?45-70/.test(s)) return '45-70';
  if (/^\.?50BMG/.test(s)) return '.50BMG';
  if (/^\.?50AE/.test(s)) return '.50AE';
  const pair = s.match(/^(\d+(?:\.\d+)?)[X×*](\d*)/);
  if (pair) return pair[1].replace('.', '') + 'X' + pair[2];
  const decimal = s.match(/^\.(\d{2,3})/);
  if (decimal) return '.' + decimal[1];
  if (/^45ACP/.test(s)) return '.45';
  if (/^45[.…-]*$/.test(s)) return '45?';
  if (/^12(?:GA|$)/.test(s)) return '12GA';
  const partial = s.match(/^(\d{1,2}\.\d{1,2})(?:[^\p{L}\d]|$)/u);
  return partial ? partial[1].replace('.', '') : '';
}

function ammoCatalog(items) {
  const ammo = items.filter(i => i.lootClass?.startsWith('ammo')).map(i => {
    const prefix = i.name.match(namePrefix)?.[0] ?? '';
    const heading = caliber(prefix);
    return { ...i, model: modelKey(i.name.slice(prefix.length)), heading, family: caliber(i.lootClass.slice(4)) || heading };
  }).filter(i => i.family);
  return { ammo, ids: new Set(ammo.map(i => i.itemId)) };
}

function familyCandidates(reads, ammo) {
  const tokens = [...new Set(reads.map(caliber).filter(Boolean))];
  const matches = (i, t) => i.family === t || i.heading === t || (t === '.50' && i.heading === '.50BMG');
  const exact = ammo.filter(i => tokens.some(t => matches(i, t)));
  if (exact.length) return { pool: exact, complete: true };
  const pool = ammo.filter(i => tokens.some(t => t === '45?' ? i.family === '.45'
    : t.length >= 2 && (i.family.startsWith(t) || i.heading.startsWith(t))));
  return { pool, complete: false };
}

function distance(a, b) {
  let last = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (const c of a) {
    const next = [last[0] + 1];
    for (let j = 0; j < b.length; j++) next.push(Math.min(next[j] + 1, last[j + 1] + 1, last[j] + (c !== b[j])));
    last = next;
  }
  return last[b.length];
}

function modelText(text, model) {
  const key = modelKey(text);
  // Some .300 Blackout tiles display a separate V before TIV/TTV.
  return /^T[IT]V$/.test(model) && /^VT[IT]V$/.test(key) ? key.slice(1) : key;
}

function modelEvidence(text, model) {
  const key = modelText(text, model);
  if (!key || !model) return 0;
  if (key === model) return 3;
  if (model.length >= 3 && key.length >= 3 && key.length === model.length && distance(key, model) === 1) return 2;
  if (key.length >= 2 && model.startsWith(key) && key.length === model.length - 1) return 1;
  return 0;
}

function resolveModel(reads, pool) {
  const scores = pool.map(item => {
    const hits = reads.map(r => modelEvidence(r.text, item.model));
    const best = Math.max(0, ...hits);
    return { item, best, count: hits.filter(n => n === best && n > 0).length };
  }).sort((a, b) => b.best - a.best || b.count - a.count);
  const [a, b] = scores;
  if (!a?.best || a.best === b?.best || (a.best < 3 && a.count < 2)) return null;
  // Two nearly identical models must differ in characters the OCR actually
  // saw. In particular an obscured X/T after "FMJ S" supplies no such vote.
  for (const other of pool) {
    const model = a.item.model;
    if (other === a.item || model.length !== other.model.length || distance(model, other.model) !== 1) continue;
    const at = [...model].findIndex((c, i) => c !== other.model[i]);
    if (!reads.some(r => modelEvidence(r.text, model) >= 2 && modelText(r.text, model)[at] === model[at])) return null;
  }
  return a.item;
}

// Find the right-aligned group of digits on their shared baseline. The
// artwork above a stack can otherwise become a spurious leading digit.
function countBounds(image, box) {
  const { w, h } = box;
  const ink = (x, y) => {
    const p = ((box.y + y) * image.width + box.x + x) * 4;
    const r = image.data[p], g = image.data[p + 1], b = image.data[p + 2];
    return Math.min(r, g, b) > 105 && Math.max(r, g, b) - Math.min(r, g, b) < 35;
  };
  const end = Math.floor(w * .975), start = Math.floor(w * .73);
  let bottom = -1, top = -1;
  for (let y = Math.floor(h * .97); y >= Math.floor(h * .60); y--) {
    let n = 0;
    for (let x = start; x <= end; x++) n += ink(x, y);
    if (n >= 2) {
      if (bottom < 0) bottom = y;
      top = y;
    } else if (bottom >= 0 && top - y >= 2) break;
  }
  if (bottom < h * .78 || bottom - top < h * .075) return null;
  // A pale ammo carton can touch the top of a digit. Bound the height by
  // the bottom padding of this UI font before looking for the left edge.
  const padding = h - 1 - bottom;
  const height = Math.min(bottom - top + 1, Math.round(h * .27), Math.max(Math.round(h * .14), padding * 2 + 5));
  let left = -1;
  for (let x = end; x >= Math.floor(w * .2); x--) {
    let occupied = false;
    for (let y = bottom - Math.round(height * .42); y <= bottom; y++) if (ink(x, y)) { occupied = true; break; }
    if (occupied) left = x;
    else if (left >= 0 && left - x >= Math.max(4, height * .55)) break;
  }
  if (left < 0 || end - left < 2) return null;
  return { x: Math.max(1, left - 2) / w, y: Math.max(1, bottom - height - 2) / h,
    w: (end - left + 5) / w, h: (height + 6) / h };
}

async function readAmmo(image, detected, labels, visual, catalog, getEnglish) {
  if (!catalog.ammo.length || Math.abs(detected.w / detected.h - 1) > .22) return null;
  const looksLikeAmmo = catalog.ids.has(visual[0]?.itemId);
  if (!looksLikeAmmo && !labels.some(l => caliber(l) || /^\s*\.?\d{1,3}[.x×*]/i.test(l))) return null;
  const box = localTileBounds(image, detected);
  const worker = await getEnglish();
  async function read(x, y, w, h, mode, alphabet, psm = PSM.SINGLE_LINE) {
    const img = labelCrop(image, box.x + Math.round(box.w * x), box.y + Math.round(box.h * y),
      box.w * Math.min(w, 1 - x), box.h * Math.min(h, 1 - y), mode);
    return (await worker.recognize(img, { tessedit_pageseg_mode: psm, tessedit_char_whitelist: alphabet })).data;
  }
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+-';
  const heads = [...labels];
  for (const [y, h, mode] of [[.042, .18, 'glyphs'], [.05, .25, true]]) {
    heads.push((await read(.035, y, .94, h, mode, letters + 'abcdefghijklmnopqrstuvwxyz.*×')).text.trim());
  }
  const { pool, complete } = familyCandidates(heads, catalog.ammo);
  if (!pool.length) return null;
  const grade = tileGrade(image, box);
  const graded = pool.filter(i => !grade || i.grade === grade);
  const options = graded.length ? graded : pool;
  const variants = [];
  for (const [y, h, mode] of [[.24, .18, 'glyphs'], [.232, .19, 'contrast'], [.335, .24, 'glyphs'], [.32, .285, 'contrast']]) {
    variants.push(await read(.045, y, .93, h, mode, letters));
  }
  if (!complete && grade && !resolveModel(variants, options)) {
    // In a compact tile the model starts at the left, over the carton.
    // Isolating that word avoids reading the rest of the artwork as letters.
    for (const [y, h, w] of [[.30, .27, .60], [.28, .30, .67]]) {
      variants.push(await read(.04, y, w, h, 'contrast', letters, PSM.SINGLE_WORD));
    }
  }
  const named = resolveModel(variants, pool);
  const explicitModels = new Set(pool.filter(i => variants.some(v => modelEvidence(v.text, i.model) === 3)).map(i => i.model));
  const conflict = explicitModels.size > 1 || (grade && named && named.grade !== grade);
  let item = resolveModel(variants, options);
  if (!item && grade && options.length > 1 && new Set(options.map(i => i.family)).size === 1) {
    // Read the first two letters in isolation when the artwork crosses the
    // rest of the word. Shared prefixes (e.g. FMJ SX/ST) cannot cast a vote.
    const votes = new Map();
    for (const [y, h, w] of [[.23, .19, .25], [.34, .23, .38], [.30, .27, .38]]) {
      const result = await read(.055, y, w, h, 'glyphs', letters, PSM.SINGLE_WORD);
      const prefix = modelKey(result.text);
      if (prefix.length !== 2 || result.confidence < 30) continue;
      const matches = options.filter(i => i.model.startsWith(prefix));
      if (matches.length === 1) votes.set(matches[0], (votes.get(matches[0]) ?? 0) + 1);
    }
    if (votes.size === 1) {
      const [[candidate, count]] = votes;
      if (count >= 2) item = candidate;
    }
  }
  if (!item && complete && grade && graded.length === 1) item = graded[0];
  if (!graded.length || conflict) item = null;
  const bounds = countBounds(image, box);
  let quantity = null;
  if (bounds) {
    const digits = [];
    for (const mode of ['glyphs', 'contrast']) {
      const result = await read(bounds.x, bounds.y, bounds.w, bounds.h, mode, '0123456789xX./+');
      const match = result.text.trim().match(/^(?:[xX]\s*)?([1-9]\d{0,6})$/);
      if (match) digits.push(match[1]);
    }
    if (digits.length === 2 && digits[0] === digits[1]) quantity = Number(digits[0]);
  }
  const candidates = new Set([item?.itemId, named?.itemId, ...visual.filter(v => options.some(i => i.itemId === v.itemId)).map(v => v.itemId),
    ...options.map(i => i.itemId)].filter(Boolean));
  const head = heads.find(t => caliber(t) && options.some(i => caliber(t) === i.family || caliber(t) === i.heading)) ?? labels[0];
  const suffix = item && variants.find(v => modelEvidence(v.text, item.model) >= 2);
  return { box, text: [head, suffix?.text.trim()].filter(Boolean).join(' '), quantity, selectedId: item?.itemId ?? null,
    candidates: [...candidates].slice(0, 5) };
}

module.exports = { ammoCatalog, readAmmo };
