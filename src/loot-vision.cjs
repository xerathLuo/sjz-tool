const { labelCrop } = require('./loot-ocr.cjs');
const { join } = require('node:path');
const { createWorker, OEM, PSM } = require('tesseract.js');
const { PNG } = require('pngjs');
const { decodeImage, rankIcons, sameArtwork, signature, tileArtwork, tileGrade } = require('./loot-icons.cjs');

const { tileBoxes, inventoryLayout, containsBox, fitsFootprint, sameBox, sectionForBox } = require('./loot-layout.cjs');
const { ammoCatalog, readAmmo } = require('./loot-ammo.cjs');

const shortNames = new Map([
  ['播放器', '15030010008'], ['战斗兴奋剂', '14070000008'], ['阿萨拉酒壶', '15080050016'],
  ['海盗金币', '15080050009'], ['海盗银币', '15080050008'], ['海盗铜币', '15080050007'],
  ['akm性能组合', '13020000355'],
  ['斗牛无托', '13020000625'], ['调控房', '15050100013'],
]);
const singleValuables = new Set(['15080050016', '15080050009', '15080050008', '15080050007']);

function normalized(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function navigationLabel(label) {
  return /^(?:行动收获|击[败杀]列表|更多|返回|esc返回|返回esc)$/.test(normalized(label));
}

function oneLetterApart(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length <= b.length) j++;
    if (b.length <= a.length) i++;
  }
  return edits + a.length - i + b.length - j <= 1;
}

function textRanks(text, names) {
  const query = normalized(text);
  if (query.length < 2) return [];
  const best = [];
  for (const { itemId, key } of names) {
    if (key.length < 2) continue;
    let score = 0;
    if (query === itemId || key === query) score = 1;
    else if (query.includes(key)) score = .86 + .10 * key.length / query.length;
    else if (key.includes(query) && (/\p{Script=Han}/u.test(query) || query.length >= 3)) score = .72 + .17 * query.length / key.length;
    else if (query.length >= 4 && oneLetterApart(query, key)) score = .88;
    else if (query.length >= 3 && key.length >= 3) {
      let common = 0;
      for (let i = 0; i < query.length - 1; i++) if (key.includes(query.slice(i, i + 2))) common++;
      if (common >= 2) score = .5 + .32 * common / Math.max(query.length - 1, key.length - 1);
      const prefix = query.match(/^\p{Script=Han}{2,}/u)?.[0];
      if (prefix && key.includes(prefix.slice(0, 2))) score = Math.max(score, .70);
    }
    if (score >= .62) best.push({ itemId, score });
  }
  const unique = new Map();
  for (const rank of best.sort((a, b) => b.score - a.score)) {
    if (!unique.has(rank.itemId)) unique.set(rank.itemId, rank);
    if (unique.size === 8) break;
  }
  return [...unique.values()];
}

function explicitQuantity(text) {
  const value = text.normalize('NFKC').replace(/[✕✖]/g, '×');
  const match = value.match(/(?:数量\s*[:：]?\s*|(?:^|[^\d.])[xX×]\s*)(\d{1,7})(?![\d./a-zA-Z])/);
  if (!match || /^\s*\//.test(value.slice(match.index + match[0].length))) return null;
  if (/[xX×]/.test(match[0]) && /(?:^|[^\p{L}\d])\d+(?:[.,]\d+)?\s*$/u.test(value.slice(0, match.index + 1))) return null;
  return Number(match[1]) > 0 ? Number(match[1]) : null;
}

function caliberPrefix(text) {
  const match = text.trim().match(/^(\d{1,2}(?:\.\d{1,2})?)\s*(?:[x×*]\s*(\d{0,2})|…|\.{2,})/i);
  return match ? match[1] + 'x' + (match[2] ?? '') : '';
}

function ocrLines(data) {
  return (data.blocks ?? []).flatMap(b => b.paragraphs.flatMap(p => p.lines));
}

function finishRow(box, text, quantity, visual, written) {
  const scores = new Map();
  for (const t of written) scores.set(t.itemId, Math.max(t.score, scores.get(t.itemId) ?? 0));
  written = [...scores].map(([itemId, score]) => ({ itemId, score })).sort((a, b) => b.score - a.score);
  const merged = new Map();
  for (const v of visual) merged.set(v.itemId, v.score);
  for (const t of written) {
    const icon = visual.find(v => v.itemId === t.itemId);
    const score = icon ? Math.min(1.09, Math.max(t.score, icon.score) + .09) : t.score;
    merged.set(t.itemId, Math.max(score, merged.get(t.itemId) ?? 0));
  }
  const ordered = [...merged].sort((a, b) => b[1] - a[1]);
  const [first, second] = ordered;
  const ambiguousText = written.length > 1 && written[0].score - written[1].score < .055;
  const selected = first && first[1] >= .79 && first[1] - (second?.[1] ?? 0) >= .035
    && !(written[0]?.score === 1 && written[1]?.score === 1)
    && (!ambiguousText || (visual[0]?.itemId === first[0] && visual[0].score >= .78));
  const candidates = new Set([first?.[0], written[0]?.itemId, visual[0]?.itemId].filter(Boolean));
  for (const [id] of ordered) if (candidates.size < 5) candidates.add(id);
  return { box, text, quantity, candidates: [...candidates], selectedId: selected ? first[0] : null };
}

function selectItem(row, itemId) {
  row.selectedId = itemId;
  row.candidates = [itemId, ...row.candidates.filter(id => id !== itemId)].slice(0, 5);
}

function settleTiles(tiles, image, items, index, singleIcon) {
  const byId = new Map(items.map(i => [i.itemId, i]));
  const aliases = [...shortNames].filter(([, id]) => byId.has(id));
  const aliasIds = new Set(aliases.map(([, id]) => id));
  for (const tile of tiles) {
    const { row, labels, visual } = tile;
    const keys = new Set(labels.map(normalized));
    const exact = new Set(aliases.filter(([label]) => keys.has(label)).map(([, id]) => id));
    for (const id of row.candidates) {
      if (keys.has(normalized(byId.get(id).name)) || keys.has(id)) exact.add(id);
    }
    tile.grade = tileGrade(image, row.box);
    if (exact.size > 1) { tile.conflict = true; row.selectedId = null; continue; }
    const [direct] = exact;
    if (direct) {
      if (aliasIds.has(direct) || row.selectedId === direct) {
        selectItem(row, direct);
        tile.anchor = direct;
      } else {
        tile.conflict = true;
        row.selectedId = null;
      }
      continue;
    }
    const best = visual[0], spec = index[best?.itemId];
    const matches = aliases.filter(([label, id]) => id === best?.itemId && /^\p{Script=Han}/u.test(label) && [...keys].some(k =>
      k.length >= 3 && label.length >= 3 && k.includes(label.slice(0, 3))));
    const shape = row.box.w / row.box.h, aspect = spec && spec.cols / spec.rows;
    const fits = spec && Math.min(Math.abs(Math.log(shape / aspect)), Math.abs(Math.log(shape * aspect))) < .24;
    const otherMetal = aliases.some(([label, id]) => label.startsWith('海盗') && id !== best?.itemId
      && [...keys].some(k => k.includes(label.slice(0, 3))));
    if (otherMetal && aliases.some(([label, id]) => label.startsWith('海盗') && id === best?.itemId)) {
      tile.conflict = true; row.selectedId = null; continue;
    }
    if (matches.length && fits && best.score >= .57 && tile.grade === byId.get(best.itemId).grade) {
      selectItem(row, best.itemId);
      tile.anchor = best.itemId;
    } else if (aliasIds.has(row.selectedId) && !(singleIcon && best?.itemId === row.selectedId
      && best.score >= .85 && best.score - (visual[1]?.score ?? 0) >= .07
      && (!tile.grade || tile.grade === byId.get(best.itemId).grade))) {
      // A shared prefix such as 海盗 and a similar coin silhouette cannot resolve the metal.
      row.selectedId = null;
    }
  }
  const anchors = tiles.filter(t => t.anchor);
  for (const tile of tiles) {
    const { row } = tile;
    if (tile.anchor || tile.conflict || !tile.grade) continue;
    const votes = new Set();
    for (const a of anchors) {
      const b = a.row.box;
      if (a.grade !== tile.grade || byId.get(a.anchor).grade !== tile.grade
        || Math.abs(b.w / row.box.w - 1) > .09 || Math.abs(b.h / row.box.h - 1) > .09
        || !tile.visual.some(v => v.itemId === a.anchor)) continue;
      a.art ??= tileArtwork(image, b);
      // Border detection can move a thumbnail by a couple of pixels.
      tile.samples ??= [0, -.022, .022].flatMap(x => [0, -.022, .022].map(y => tileArtwork(image, row.box, x, y)));
      if (tile.samples.some(art => sameArtwork(a.art, art))) votes.add(a.anchor);
    }
    if (votes.size === 1) {
      const [id] = votes;
      if (!row.selectedId || row.selectedId === id) selectItem(row, id);
      else row.selectedId = null;
    } else if (votes.size > 1) row.selectedId = null;
  }
}

function textRows(lines, names) {
  const rows = [];
  const words = lines.flatMap(l => l.words ?? []);
  const column = words.find(w => normalized(w.text) === '数量')?.bbox;
  const counts = lines.filter(l => /^(?:数量\s*[:：]?|[xX×])\s*\d+\s*$/u.test(l.text.trim()));
  for (const line of lines) {
    const { x0, y0, x1, y1 } = line.bbox;
    if (counts.includes(line)) continue;
    let quantity = explicitQuantity(line.text);
    const sameRow = b => Math.abs((b.y0 + b.y1 - y0 - y1) / 2) < (y1 - y0) * .60;
    if (quantity === null) {
      const right = counts.filter(l => l.bbox.x0 >= x1 && sameRow(l.bbox)).sort((a, b) => a.bbox.x0 - b.bbox.x0)[0];
      if (right && !lines.some(l => l.bbox.x0 >= x1 && l.bbox.x0 < right.bbox.x0 && sameRow(l.bbox))) {
        quantity = explicitQuantity(right.text);
      }
    }
    if (quantity === null && column && y0 > column.y0) {
      const number = words.find(w => /^\d{1,7}$/.test(w.text.trim())
        && Math.abs((w.bbox.y0 + w.bbox.y1 - y0 - y1) / 2) < (y1 - y0) * .7
        && Math.abs((w.bbox.x0 + w.bbox.x1 - column.x0 - column.x1) / 2) < (column.x1 - column.x0));
      if (number) quantity = Number(number.text);
    }
    const label = line.text.trim().replace(/\s*(?:数量\s*[:：]?|[xX×])\s*\d+\s*$/u, '');
    if (navigationLabel(label)) continue;
    const written = textRanks(label, names);
    if (!written.length) continue;
    rows.push(finishRow({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, label, quantity, [], written));
  }
  return rows;
}

async function readGun(image, box, pitch, slot, guns, worker, compact = false) {
  const eligible = slot ? guns : guns.filter(g => fitsFootprint(box, pitch, g.spec));
  if (!eligible.length) return null;
  const read = async (dx, dy, w, h, neutral) => (await worker.recognize(labelCrop(image,
    box.x + Math.round(dx), box.y + Math.round(dy), Math.min(w, box.w - dx), h, neutral))).data.text.trim();
  if (compact && slot) {
    const title = await read(2, 1, box.w - 4, Math.min(box.h * .32, pitch * .29), true);
    const key = normalized(title), matches = eligible.filter(g => key === g.model || key === g.key);
    if (matches.length === 1) {
      const id = matches[0].itemId;
      return { box, text: title, selectedId: id, candidates: [id], quantity: 1 };
    }
  }
  // On desktop the first glyph is the slot number. Mobile uses the same
  // equipment layout with the model at the left edge and no number badge.
  for (const dx of slot ? [2, pitch * .46] : [2]) {
    const title = await read(dx, 1, pitch * 1.8, pitch * .24, true);
    const key = normalized(title);
    const matches = eligible.filter(g => key === g.model || key === g.key);
    if (matches.length !== 1) continue;
    const caliber = await read(dx, pitch * .20, pitch * 1.16, pitch * .24, false);
    if (/枪管|握把|枪托|护木|弹匣|组合|瞄具|导轨|套件/.test(caliber)) continue;
    const ammo = /(?:\d[\d.]*\s*[x×]\s*\d|\d[\d.]*\s*(?:blk|mm|acp|magnum|ga(?:uge)?)\b)/i.test(caliber);
    if (!ammo) {
      const mag = await read(box.w - pitch * .68, box.h - pitch * .26, pitch * .64, pitch * .24, false);
      if (!/\d\s*[/／]\s*\d/.test(mag)) continue;
    }
    const itemId = matches[0].itemId;
    return { box, text: title, candidates: [itemId], selectedId: itemId, quantity: 1 };
  }
  return null;
}

async function compactTitle(image, box, names, byId, refs, s, visual, worker) {
  if (!s || Math.abs(box.w / box.h - 1) > .2) return null;
  const grade = tileGrade(image, box);
  for (const [y, w, h, psm] of [[.04, .54, .25, PSM.SINGLE_LINE], [.06, .48, .23, PSM.SINGLE_WORD]]) {
    const crop = labelCrop(image, box.x + Math.round(box.w * .045), box.y + Math.round(box.h * y), box.w * w, box.h * h, true);
    const { text, confidence } = (await worker.recognize(crop, { tessedit_pageseg_mode: psm })).data;
    const key = normalized(text);
    if (!/^(?:[a-z]{3,}|\p{Script=Han}{2,})$/u.test(key)) continue;
    const ids = new Set(names.filter(n => n.key.startsWith(key)).map(n => n.itemId));
    if (ids.size !== 1) continue;
    const [id] = ids, item = byId.get(id), ref = refs.get(id);
    if (!ref || item.gun || item.lootClass === 'key' || item.lootClass?.startsWith('ammo') || (grade && grade !== item.grade)) continue;
    const score = rankIcons(s, [ref], box, image, id)[0]?.score ?? 0;
    if (score >= .5 && score >= (visual[0]?.score ?? 0) - .035 && (confidence >= 55 || score >= .78)) {
      return { id, text: text.trim() };
    }
  }
  return null;
}

async function readAttachment(image, box, pitch, fragments, attachments, names, worker) {
  if (!fragments.length) return null;
  const eligible = attachments.filter(a => a.cols * a.rows > 1 && fitsFootprint(box, pitch, a));
  if (!eligible.length) return null;
  const title = async b => (await worker.recognize(labelCrop(image, b.x + 2, b.y + 1, b.w - 4, pitch * .26, true))).data.text.trim();
  const text = await title(box), key = normalized(text);
  if (key.length < 2) return null;
  const matches = eligible.filter(a => a.key === key || shortNames.get(key) === a.itemId || (key.length >= 3 && a.key.includes(key)));
  if (matches.length !== 1) return null;
  const visual = rankIcons(signature(image, box, false, true), eligible, box, image, matches[0].itemId);
  const first = visual[0], id = first?.itemId;
  if (matches[0].itemId !== id || first.score < .54 || first.score - (visual[1]?.score ?? 0) < .04) return null;
  for (const b of fragments) {
    if (Math.abs(b.x - box.x) < 4 && Math.abs(b.y - box.y) < 4) continue;
    const other = await title(b);
    if (caliberPrefix(other) || (textRanks(other, names)[0]?.score ?? 0) >= .85) return null;
  }
  return { box, text, quantity: 1, candidates: visual.map(v => v.itemId), selectedId: id };
}

async function readKeycard(image, box, pitch, labels, visual, keys, s, worker) {
  if (Math.abs(box.w / box.h - 1) > .2 || !keys.some(k => k.itemId === visual[0]?.itemId)) return null;
  const grade = tileGrade(image, box);
  const eligible = keys.filter(k => !grade || k.grade === grade);
  if (!eligible.length) return null;
  const size = Math.min(pitch, box.h);
  for (const [h, neutral] of [[.18, false], [.22, true]]) {
    labels.push((await worker.recognize(labelCrop(image, box.x + 2, box.y + Math.round(size * .03),
      box.w - 4, size * h, neutral))).data.text.trim());
  }
  const votes = new Map(), direct = new Set();
  for (const text of labels) {
    const label = normalized(text).replace('海洋检测厅', '海洋监测厅');
    const exact = eligible.filter(k => k.key === label || shortNames.get(label) === k.itemId);
    if (exact.length) {
      for (const k of exact) { direct.add(k.itemId); votes.set(k.itemId, text); }
      continue;
    }
    for (const pair of label.matchAll(/(?=(\p{Script=Han}{2}))/gu)) {
      const matches = eligible.filter(k => k.key.includes(pair[1]));
      if (matches.length === 1 && !votes.has(matches[0].itemId)) votes.set(matches[0].itemId, text);
    }
  }
  const refs = eligible.filter(k => k.pixels);
  const ranked = rankIcons(s, refs, box, image);
  const row = { box, text: labels.find(t => /\p{Script=Han}{2}/u.test(t)) ?? labels[0],
    quantity: null, selectedId: null, candidates: [...new Set([...votes.keys(), ...ranked.map(r => r.itemId)])].slice(0, 5) };
  if (votes.size === 1) {
    const [[id, text]] = votes, target = refs.find(k => k.itemId === id);
    const score = target ? rankIcons(s, [target], box, image, id)[0]?.score : 0;
    if (direct.has(id) || (score >= .64 && score >= (ranked[0]?.score ?? 0) - .055)) {
      selectItem(row, id);
      row.text = text;
    }
  }
  return row;
}

async function recognize(bytes, mode, items, overrides, crop) {
  const source = decodeImage(bytes);
  let image = source, originalLayout;
  if (crop != null) {
    const { x, y, w, h } = crop;
    if (![x, y, w, h].every(Number.isSafeInteger) || x < 0 || y < 0 || w < 12 || h < 12
      || x + w > source.width || y + h > source.height) throw new Error('选区超出图片或太小，请重新框选。');
    try { originalLayout = inventoryLayout(source); }
    catch (err) { if (err.code !== 'GRID_TOO_LARGE') throw err; }
    image = new PNG({ width: w, height: h });
    for (let j = 0; j < h; j++) {
      const start = ((y + j) * source.width + x) * 4;
      image.data.set(source.data.subarray(start, start + w * 4), j * w * 4);
    }
  }
  if (Math.min(image.width, image.height) < 12) throw new Error('选区太小，请重新框选物品区域。');
  const names = items.map(({ itemId, name }) => ({ itemId, key: normalized(name) }));
  const byId = new Map(items.map(i => [i.itemId, i]));
  for (const [key, itemId] of shortNames) if (byId.has(itemId)) names.push({ itemId, key });
  const full = { x: 0, y: 0, w: image.width, h: image.height };
  const layout = mode === 'auto' || mode === 'grid' ? inventoryLayout(image) : null;
  const panel = originalLayout?.panel ?? layout?.panel;
  const originalBox = b => crop ? { ...b, x: b.x + crop.x, y: b.y + crop.y } : b;
  const panelBox = b => originalLayout?.panel ? originalBox(b) : b;
  function locate(rows) {
    if (crop && panel && mode !== 'icon') {
      rows = rows.filter(r => ![panel.melee, panel.safe].some(b => b && containsBox(b, panelBox(r.box))));
    }
    for (const row of rows) {
      row.section = sectionForBox(panel, panelBox(row.box));
      row.box = originalBox(row.box);
    }
    return rows;
  }
  let boxes = layout?.boxes ?? (mode === 'icon' ? [full] : []);
  if (mode === 'grid' && !boxes.length) boxes = [full];
  const workerOptions = {
    langPath: join(__dirname, 'loot-data'), cacheMethod: 'none',
  };
  const worker = await createWorker(boxes.length ? 'chi_sim' : ['chi_sim', 'eng'], OEM.LSTM_ONLY, workerOptions);
  let english;
  async function getEnglish() {
    english ??= await createWorker('eng', OEM.LSTM_ONLY, workerOptions);
    return english;
  }
  try {
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT, user_defined_dpi: '180' });
    if (!boxes.length) {
      const result = await worker.recognize(crop ? PNG.sync.write(image) : Buffer.from(bytes), {}, { blocks: true });
      const rows = textRows(ocrLines(result.data), names);
      if (rows.length || mode === 'text') return locate(rows);
      boxes = [full];
    }
    const index = overrides;
    const refs = items.flatMap(({ itemId }) => {
      const r = index[itemId];
      return r ? [{ ...r, itemId, pixels: Buffer.from(r.pixels, 'base64') }] : [];
    });
    const refById = new Map(refs.map(r => [r.itemId, r]));
    const classified = kind => items.filter(i => i.lootClass === kind).map(i => {
      const ref = refById.get(i.itemId), spec = i.icon ?? ref;
      return { ...i, ...ref, cols: spec?.cols, rows: spec?.rows, key: normalized(i.name) };
    });
    const keys = classified('key'), attachments = classified('acc').filter(a => a.pixels);
    const ammunition = ammoCatalog(items);
    const tiles = [], wholeRows = [], identified = [];
    const pitch = (originalLayout?.panel && originalLayout.pitch) || layout?.pitch || Math.min(image.width, image.height);
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE });
    const guns = items.filter(i => i.gun).map(i => ({ itemId: i.itemId, key: normalized(i.name),
      model: normalized(i.name.replace(/(?:紧凑突击步枪|精确射手步枪|双管霰弹枪|突击步枪|战斗步枪|射手步枪|狙击步枪|冲锋枪|霰弹枪|通用机枪|轻机枪)$/, '')),
      spec: i.icon ?? index[i.itemId] }));
    const singleItemIds = [...singleValuables, ...guns.map(g => g.itemId)].filter(id => byId.has(id));
    function physicalRows(rows) {
      for (const row of rows) {
        // Shared by the whole batch. The review picker can also count a
        // manually corrected ID, without applying tile rules to a text list.
        row.singleItemIds = singleItemIds;
        if (singleItemIds.includes(row.selectedId)) row.quantity = 1;
      }
      return locate(rows);
    }
    const sourceGunSlot = b => originalLayout?.slots.some(s => sameBox(s, originalBox(b)));
    if (guns.length && (mode === 'icon' || boxes.every(b => containsBox(b, full)))) {
      if (sourceGunSlot(full)) {
        const row = await readGun(image, full, pitch, true, guns, worker, panel?.compact);
        if (row) return physicalRows([row]);
      }
      // A tight single-item crop has no neighbouring tiles to measure.
      const pitches = new Set();
      for (const { spec } of guns) if (spec) {
        const unit = Math.min(full.w, full.h) / Math.min(spec.cols, spec.rows);
        if (fitsFootprint(full, unit, spec)) pitches.add(unit);
      }
      for (const unit of pitches) {
        const row = await readGun(image, full, unit, false, guns, worker);
        if (row) return physicalRows([row]);
      }
    }
    if (layout) {
      const slots = originalLayout ? [...new Set([...layout.slots, ...boxes.filter(sourceGunSlot)])] : layout.slots;
      for (const box of [...slots, ...layout.outlines]) {
        if (wholeRows.some(r => containsBox(r.box, box))) continue;
        const slot = slots.includes(box);
        let row = await readGun(image, box, pitch, slot, guns, worker, panel?.compact);
        if (!row && !slot) {
          row = await readAttachment(image, box, pitch, boxes.filter(b => containsBox(box, b)), attachments, names, worker);
          if (row && !singleItemIds.includes(row.selectedId)) singleItemIds.push(row.selectedId);
        }
        if (row) wholeRows.push(row);
      }
      boxes = boxes.filter(b => !wholeRows.some(r => containsBox(r.box, b)));
    }
    for (const box of boxes) {
      const s = signature(image, box, false, mode !== 'icon');
      const position = panelBox(box);
      const bodyClass = sameBox(panel?.rig, position) ? 'chest' : sameBox(panel?.backpack, position) ? 'bag' : null;
      const eligible = bodyClass ? names.filter(n => byId.get(n.itemId).lootClass === bodyClass) : names;
      const bodyIds = bodyClass && new Set(eligible.map(n => n.itemId));
      const visual = rankIcons(s, bodyIds?.size ? refs.filter(r => bodyIds.has(r.itemId)) : refs, box, image);
      const lineH = Math.min(box.h * .32, pitch * .29);
      const title = async neutral => (await worker.recognize(labelCrop(image, box.x + 2, box.y + 1, box.w - 4, lineH, neutral),
        { tessedit_pageseg_mode: neutral ? PSM.SINGLE_LINE : PSM.SINGLE_WORD })).data.text.trim();
      let label = await title(true);
      const labels = [label];
      const titleNames = eligible.length ? eligible : names;
      const written = textRanks(label, titleNames);
      if ((written[0]?.score ?? 0) < .96) {
        const alternate = await title(false);
        labels.push(alternate);
        const ranks = textRanks(alternate, titleNames);
        if (ranks[0]?.score > (written[0]?.score ?? 0)) label = alternate;
        written.push(...ranks);
      }
      if (mode !== 'icon' && labels.some(navigationLabel)) continue;
      const special = await readKeycard(image, box, pitch, labels, visual, keys, s, worker)
        ?? await readAmmo(image, box, labels, visual, ammunition, getEnglish);
      if (special) { identified.push(special); continue; }
      if (!s && !written.some(r => r.score >= .85)) continue;
      const row = finishRow(box, label, explicitQuantity(label), visual, written);
      const nameKey = normalized(label);
      if (nameKey.length >= 2 && [...shortNames.keys()].some(key => key.startsWith(nameKey) && key !== nameKey)) {
        const next = (await worker.recognize(labelCrop(image, box.x + 2, box.y + Math.round(pitch * .23),
          Math.min(box.w - 4, pitch * 1.8), Math.min(box.h * .3, pitch * .23), true))).data.text.trim();
        labels.push(label + next);
      }
      if (nameKey.length >= 2 && written.length > 1 && (written[0]?.score ?? 0) < .98) {
        const lowerLabel = (await worker.recognize(labelCrop(image, box.x + 2, box.y + Math.floor(lineH * .82), box.w - 4, lineH))).data.text.trim();
        const suffix = normalized(lowerLabel);
        labels.push(label + ' ' + lowerLabel);
        const paired = suffix.length < 2 || nameKey.length < 2 ? [] : titleNames.filter(n => n.key.includes(nameKey) && n.key.includes(suffix))
          .map(n => ({ itemId: n.itemId, score: .98 }));
        if (paired.length) Object.assign(row, finishRow(box, label + ' ' + lowerLabel, row.quantity, visual, [...written, ...paired]));
      }
      if (!row.selectedId && panel?.compact) {
        const short = await compactTitle(image, box, titleNames, byId, refById, s, visual, worker);
        if (short) { selectItem(row, short.id); row.text = short.text; labels.push(short.text); }
      }
      const corner = (await worker.recognize(labelCrop(image, box.x + Math.floor(box.w * .26),
        box.y + Math.floor(box.h * .68), box.w * .72, box.h * .31))).data;
      if (corner.confidence >= 45) {
        const q = corner.text.trim();
        row.quantity ??= explicitQuantity(q);
        if (index[row.selectedId]?.ammo && /^\d{1,7}$/.test(q) && Number(q) > 0) row.quantity = Number(q);
      }
      if (mode !== 'icon' && guns.some(g => g.itemId === row.selectedId)) row.selectedId = null;
      if (ammunition.ids.has(row.selectedId) && !written.some(r => r.itemId === row.selectedId && r.score === 1)) row.selectedId = null;
      tiles.push({ row, visual, labels });
    }
    settleTiles(tiles, image, items, index, mode === 'icon');
    const rows = [...wholeRows, ...identified, ...tiles.map(t => t.row)].sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
    if (panel) {
      for (let start = 0; start < rows.length;) {
        let end = start + 1;
        while (end < rows.length && rows[end].box.y - rows[start].box.y < pitch * .12) end++;
        const line = rows.slice(start, end).sort((a, b) => a.box.x - b.box.x);
        rows.splice(start, end - start, ...line);
        start = end;
      }
    }
    return physicalRows(rows);
  } finally {
    await Promise.all([worker.terminate(), english?.terminate()]);
  }
}

module.exports = { explicitQuantity, recognize, textRows, tileBoxes };
