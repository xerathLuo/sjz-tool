'use strict';

async function screenshotBitmap(file) {
  if (!file.size || file.size > 32 * 1024 * 1024) throw new Error('请选择 32 MB 以内的 PNG 或 JPEG 图片。');
  const view = new DataView(await file.arrayBuffer());
  let w = 0, h = 0, mayRotate = false;
  if (view.byteLength >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a) {
    w = view.getUint32(16); h = view.getUint32(20);
    for (let p = 8; p + 12 <= view.byteLength; p += 12 + view.getUint32(p)) {
      if (view.getUint32(p + 4) === 0x65584966) { mayRotate = true; break; } // eXIf
    }
  } else if (view.byteLength > 4 && view.getUint16(0) === 0xffd8) {
    let p = 2;
    while (p + 8 < view.byteLength && view.getUint8(p++) === 0xff) {
      while (p + 7 < view.byteLength && view.getUint8(p) === 0xff) p++;
      const marker = view.getUint8(p++), size = view.getUint16(p);
      if (marker === 0xe1) mayRotate = true;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        h = view.getUint16(p + 3); w = view.getUint16(p + 5);
      }
      if (size < 2 || marker === 0xda) break;
      p += size;
    }
  }
  if (!w || !h) throw new Error('请选择有效的 PNG 或 JPEG 图片。');
  if (w * h > 16_000_000 || Math.max(w, h) > 8192) throw new Error('图片分辨率过大，请先裁剪物品区域。');
  const bitmap = await createImageBitmap(file);
  return { bitmap, original: !mayRotate && bitmap.width === w && bitmap.height === h ? file : null };
}

const lootSections = [
  ['equipment', '装备区'], ['pockets', '口袋'], ['rig', '弹挂'],
  ['backpack', '背包'], ['safe', '安全箱'], ['unassigned', '未分区'],
];

function reviewedLootSlots(rows) {
  const confirmed = [];
  for (const row of rows) {
    if (!row.checked) continue;
    if (!row.itemId) throw new Error('请为已勾选的条目选择物品。');
    const q = row.quantity === '' ? null : Number(row.quantity);
    if (q !== null && (!Number.isSafeInteger(q) || q < 1)) throw new Error('数量须为正整数，看不清时可留空。');
    confirmed.push({ section: row.section ?? 'unassigned', box: row.box ?? null, itemId: row.itemId, quantity: q });
  }
  return confirmed;
}

async function openLootReview(detail, editing, saved) {
  const scope = detail.lootScope;
  const current = () => activeView === 'matches' && selectedRoom === scope.roomId
    && deskState.source === scope.source && deskState.account?.playerId === scope.playerId;
  const dialog = element('dialog', 'loot-review');
  dialog.setAttribute('aria-label', editing ? '修改截图补录' : '从截图识别');
  const header = element('div', 'panel-head');
  header.append(element('h2', '', editing ? '修改截图补录' : '从截图识别'),
    button('关闭', 'button button-secondary', () => dialog.close()));
  const info = element('p', 'detail-note', `${detail.match.mapName ?? '当前对局'} · ${detail.match.eventTime} · 本人`);
  const body = element('div', 'loot-review-body'), tools = element('div', 'controls');
  const statusText = element('p', 'detail-note');
  statusText.setAttribute('role', 'status');
  const list = element('div', 'loot-review-list');
  const bottom = element('div', 'controls loot-review-footer');
  const reviewRows = [];
  const existing = detail.screenshotSlots ?? [];
  let items = [], byId = new Map(), bitmap = null, sourceBlob = null, crop = null, start = null, busy = false, loadingImage = false, generation = 0;
  const catalogRequired = '请先在「物品图鉴」点击「更新图鉴」。';
  const canvas = element('canvas', 'loot-screenshot');
  const file = element('input');
  file.type = 'file'; file.accept = 'image/png,image/jpeg'; file.hidden = true;
  const mode = selectControl('截图类型', [['auto', '自动识别'], ['text', '结算文字'], ['grid', '背包格子'], ['icon', '单个图标']], 'auto', () => {});
  const choose = button('选择图片', 'button button-secondary', () => file.click());
  const reset = button('选整张图', 'button button-secondary', () => { crop = null; paint(); });
  const recognize = button('识别选区', 'button button-primary', scan);
  const manual = button('补选物品', 'button button-secondary', () => { addRow({}); drawGroups(); });
  const save = button(existing.length ? '保存并替换本局截图补录' : '保存到本局', 'button button-primary', submit);
  function controls() {
    recognize.disabled = busy || loadingImage || !bitmap || !items.length;
    choose.disabled = mode.disabled = busy;
    reset.disabled = busy || !bitmap;
    manual.disabled = busy || !items.length;
    save.disabled = busy || loadingImage || !reviewRows.length;
  }
  function message(text, error = false) {
    statusText.textContent = text;
    statusText.className = error ? 'inline-warning' : 'detail-note';
  }
  function clearRows() { reviewRows.length = 0; list.replaceChildren(); controls(); }
  function drawGroups() {
    const groups = [];
    for (const [code, title] of lootSections) {
      const members = reviewRows.filter(r => r.section === code);
      if (!members.length) continue;
      const group = element('section', 'loot-review-list');
      group.append(element('h3', 'loot-section-title', title), ...members.map(r => r.node));
      groups.push(group);
    }
    list.replaceChildren(...groups); controls();
  }
  function paint() {
    if (!bitmap) return;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    if (crop) {
      ctx.strokeStyle = '#c5ee9b';
      ctx.lineWidth = Math.max(2, canvas.width / 400);
      ctx.strokeRect(crop.x, crop.y, crop.w, crop.h);
    }
  }
  function point(event) {
    const rect = canvas.getBoundingClientRect();
    return { x: Math.round(Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) * canvas.width),
      y: Math.round(Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) * canvas.height) };
  }
  function drag(event) {
    if (!start) return;
    const end = point(event);
    crop = { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), w: Math.abs(start.x - end.x), h: Math.abs(start.y - end.y) };
    paint();
  }
  canvas.addEventListener('pointerdown', e => {
    if (busy || !bitmap) return;
    start = point(e); canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', drag);
  canvas.addEventListener('pointerup', e => {
    if (!start) return;
    drag(e); start = null;
    if (crop.w < 12 || crop.h < 12) crop = null;
    paint();
  });
  canvas.addEventListener('pointercancel', () => { start = null; crop = null; paint(); });
  async function loadImage(blob) {
    if (!blob || busy || editing) return;
    const ticket = ++generation;
    loadingImage = true; controls();
    try {
      const next = await screenshotBitmap(blob);
      if (!dialog.open || ticket !== generation) { next.bitmap.close(); return; }
      bitmap?.close(); bitmap = next.bitmap; sourceBlob = next.original; crop = null;
      canvas.width = bitmap.width; canvas.height = bitmap.height; canvas.hidden = false;
      clearRows(); paint(); message(items.length ? '可直接识别整张图，也可以在图上拖动框选物品区域。' : catalogRequired);
    } catch (err) { if (ticket === generation) message(err.message, true); }
    finally { if (ticket === generation) { loadingImage = false; controls(); } }
  }
  file.addEventListener('change', () => { loadImage(file.files[0]); file.value = ''; });
  dialog.addEventListener('paste', e => {
    const image = [...e.clipboardData.items].find(i => i.kind === 'file' && i.type.startsWith('image/'));
    if (image) { e.preventDefault(); loadImage(image.getAsFile()); }
  });
  function addRow(result) {
    const row = { section: result.section ?? 'unassigned', box: result.box ?? null, checked: Boolean(result.selectedId),
      itemId: result.selectedId ?? '', quantity: String(result.quantity ?? '') };
    reviewRows.push(row);
    const group = element('div', 'loot-review-row');
    row.node = group;
    const check = element('input'); check.type = 'checkbox'; check.checked = row.checked;
    check.setAttribute('aria-label', '保存此物品');
    check.addEventListener('change', () => { row.checked = check.checked; });
    const thumb = element('canvas', 'loot-thumb');
    if (bitmap && result.box) {
      const { x, y, w, h } = result.box;
      const scale = Math.min(86 / w, 64 / h);
      thumb.width = 86; thumb.height = 64;
      thumb.getContext('2d').drawImage(bitmap, x, y, w, h, (86 - w * scale) / 2, (64 - h * scale) / 2, w * scale, h * scale);
    } else thumb.hidden = true;
    const fields = element('div', 'loot-pick');
    const search = element('input', 'control'); search.placeholder = '按名称或 ID 补选';
    search.setAttribute('aria-label', '搜索图鉴中的物品');
    const pick = element('select', 'control'); pick.setAttribute('aria-label', '候选物品');
    const options = (ids, selected) => {
      pick.replaceChildren();
      const blank = element('option', '', '选择物品'); blank.value = ''; pick.append(blank);
      for (const k of new Set([...(selected ? [selected] : []), ...ids])) {
        const item = byId.get(k);
        if (!item) continue;
        const grade = qualityNames[item.grade] || (item.grade == null ? '品质未知' : `${item.grade} 级`);
        const option = element('option', '', `${item.name} · ${k} · ${grade}`);
        option.value = k; pick.append(option);
      }
      pick.value = selected;
    };
    options(result.candidates ?? [], row.itemId);
    let quantityEdited = false;
    function selectId(itemId) {
      row.itemId = pick.value = itemId;
      check.checked = row.checked = Boolean(itemId);
      if (!quantityEdited && result.singleItemIds) {
        const observed = result.singleItemIds.includes(result.selectedId) ? '' : String(result.quantity ?? '');
        quantity.value = row.quantity = result.singleItemIds.includes(itemId) ? '1' : observed;
      }
    }
    pick.addEventListener('change', () => selectId(pick.value));
    search.addEventListener('input', () => {
      const q = search.value.trim().toLowerCase();
      const found = q ? items.filter(i => i.itemId === q || i.name.toLowerCase().includes(q)).slice(0, 35).map(i => i.itemId) : result.candidates ?? [];
      options(found, row.itemId);
      const exact = q && found.filter(k => k === q || byId.get(k).name.toLowerCase() === q);
      if (exact.length === 1) selectId(exact[0]);
    });
    fields.append(pick, search);
    if (result.text) fields.append(element('small', 'detail-note', result.text));
    const quantity = element('input', 'control loot-quantity');
    quantity.type = 'number'; quantity.min = '1'; quantity.step = '1'; quantity.placeholder = '未知';
    quantity.value = row.quantity; quantity.setAttribute('aria-label', '物品数量');
    quantity.addEventListener('input', () => { quantityEdited = true; row.quantity = quantity.value; });
    const label = element('label', 'loot-qty-label', '数量'); label.append(quantity);
    const section = selectControl('物品分区', lootSections, row.section, value => { row.section = value; drawGroups(); });
    const placement = element('div', 'loot-placement');
    placement.append(section, label);
    group.append(check, thumb, fields, placement);
  }
  async function encode(rect) {
    const part = element('canvas'); part.width = rect.w; part.height = rect.h;
    part.getContext('2d').drawImage(bitmap, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h);
    const blob = await new Promise(resolve => part.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('无法读取选区，请重新选择图片。');
    return blob;
  }
  async function scan() {
    if (busy || loadingImage || !bitmap) return;
    busy = true; clearRows(); message('正在本机识别物品…');
    try {
      sourceBlob ??= await encode({ x: 0, y: 0, w: bitmap.width, h: bitmap.height });
      const localCrop = crop && sourceBlob.size > 32 * 1024 * 1024;
      const blob = localCrop ? await encode(crop) : sourceBlob;
      const rows = await api.recognizeLoot(scope, new Uint8Array(await blob.arrayBuffer()), mode.value, localCrop ? null : crop);
      if (!dialog.open || !current()) return;
      for (const row of rows) {
        if (localCrop) { row.box.x += crop.x; row.box.y += crop.y; }
        addRow(row);
      }
      drawGroups();
      message(rows.length ? '请逐格核对物品、分区和数量。' + (existing.length ? '保存后将用勾选的清单替换本局本人的全部截图补录。' : '勾选后可保存到本局。')
        : '该区域没有识别出物品。可以缩小选区、改选截图类型，或按名称补选。');
    } catch (err) { message(err.message, true); }
    finally { busy = false; controls(); }
  }
  async function submit() {
    if (busy || loadingImage || !current()) return;
    try {
      const edits = reviewedLootSlots(reviewRows);
      if (!edits.length && !editing) throw new Error('请先选择并勾选要保存的物品。');
      busy = true; controls();
      await api.saveLoot(scope, edits, editing);
      dialog.close();
      if (current()) { await saved(); showNotice('已保存本局截图补录。'); }
    } catch (err) { message(err.message, true); }
    finally { busy = false; controls(); }
  }
  canvas.hidden = true;
  tools.append(file, choose, mode, reset, recognize);
  if (!editing) body.append(tools, canvas);
  body.append(statusText, list);
  bottom.append(manual, save);
  dialog.append(header, info, body, bottom);
  document.body.append(dialog);
  dialog.addEventListener('close', () => { generation++; bitmap?.close(); bitmap = null; dialog.remove(); }, { once: true });
  controls(); dialog.showModal();
  message(editing ? '可逐格修改物品、分区和数量。保存时只保留勾选的条目。' : '选择 PNG、JPEG，或在此按 Ctrl+V 粘贴图片。');
  try {
    const catalog = await api.catalog();
    if (!dialog.open) return;
    items = catalog.items; byId = new Map(items.map(i => [i.itemId, i]));
    if (!items.length && !editing) message(catalogRequired);
    if (editing) for (const i of existing) {
      if (!byId.has(i.itemId)) byId.set(i.itemId, i);
      addRow({ ...i, selectedId: i.itemId });
    }
    drawGroups();
  } catch (err) { message(err.message, true); }
}
