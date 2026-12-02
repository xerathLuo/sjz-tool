const assert = require('node:assert/strict');
const { readFileSync, mkdtempSync, unlinkSync, rmdirSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { runInNewContext } = require('node:vm');
const { test } = require('node:test');
const { PNG } = require('pngjs');
const jpeg = require('jpeg-js');
const { previewLoot, updateIcons } = require('../src/loot.cjs');
const { decodeImage, encodeIcon } = require('../src/loot-icons.cjs');
const { explicitQuantity, textRows } = require('../src/loot-vision.cjs');
const { inventoryLayout, sectionForBox, tileBoxes } = require('../src/loot-layout.cjs');
const { fetchCatalog, indexCatalog } = require('../src/catalog.cjs');
const { DeskStorage } = require('../src/storage.cjs');
const { DeskService } = require('../src/service.cjs');
const labels = readFileSync(join(__dirname, 'fixtures', 'synthetic-labels.png'));
const items = ['ALPHA', 'BRAVO', 'CHARLIE'].map((name, index) => ({
  itemId: String(91001 + index), name, grade: [1, 3, 4][index],
}));
const ids = items.map(i => i.itemId);

function syntheticIcon(asTile = false) {
  const image = new PNG({ width: 96, height: 96 });
  for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
    const accent = x >= 26 && x < 69 && y >= 29 && y < 45;
    const stem = x >= 37 && x < 56 && y >= 45 && y < 70;
    const pixel = accent ? [224, 115, 94, 255] : stem ? [245, 195, 89, 255] : asTile ? [35, 42, 54, 255] : [0, 0, 0, 0];
    image.data.set(pixel, (y * image.width + x) * 4);
  }
  return PNG.sync.write(image);
}

test('装备面板只过滤独立的刀槽与安全箱本体，背包格子与单件裁图保留', () => {
  const image = new PNG({ width: 990, height: 680 });
  image.data.fill(18);
  function frame(x, y, w, h) {
    for (let j = 0; j <= h; j++) for (let i = 0; i <= w; i++) {
      const g = !i || !j || i === w || j === h ? 83 : 33;
      image.data.set([g, g, g, 255], ((y + j) * image.width + x + i) * 4);
    }
  }
  for (const b of [[50,85,300,100],[50,191,300,100],[50,298,147,80],[203,298,147,80],
    [203,384,147,80],[412,85,89,89],[412,510,89,89],[675,85,89,89]]) frame(...b);
  for (const y of [85, 191, 510, 555]) for (const x of [507, 552, 597, 775]) frame(x, y, 45, 45);
  for (const x of [50, 100, 150, 200, 250]) frame(x, 530, 45, 45);
  const at = (boxes, x, y) => boxes.find(b => Math.abs(b.x - x) <= 2 && Math.abs(b.y - y) <= 2);
  const raw = tileBoxes(image), { boxes, panel } = inventoryLayout(image);
  for (const [x, y] of [[203,384],[412,510]]) {
    assert.ok(at(raw, x, y));
    assert.ok(!at(boxes, x, y));
  }
  for (const [x, y, section] of [[203,298,'equipment'],[50,530,'pockets'],[412,85,'rig'],[507,510,'safe'],[552,555,'safe'],[775,191,'backpack']]) {
    const box = at(boxes, x, y);
    assert.ok(box);
    assert.equal(sectionForBox(panel, box), section);
  }
  const cropped = new PNG({ width: 187, height: 116 });
  PNG.bitblt(image, cropped, 183, 366, 187, 116, 0, 0);
  const croppedLayout = inventoryLayout(cropped);
  const croppedItem = at(croppedLayout.boxes, 20, 18);
  assert.ok(croppedItem);
  assert.equal(sectionForBox(croppedLayout.panel, croppedItem), 'unassigned');
});

test('装备栏定位手机导航和桌面返回键，单件裁图保留边缘', () => {
  const image = new PNG({ width: 1000, height: 675 });
  image.data.fill(20);
  function frame(x, y, w, h) {
    for (let j = 0; j <= h; j++) for (let i = 0; i <= w; i++) {
      const p = ((y + j) * image.width + x + i) * 4;
      const gray = i === 0 || i === w || j === 0 || j === h ? 77 : 31;
      image.data.set([gray, gray, gray, 255], p);
    }
  }
  for (const args of [[470,130,180,280], [12,27,84,68], [12,96,84,68], [25,625,70,29], [112,145,292,101], [112,250,292,101],
    [480,145,50,50], [480,250,50,50], [545,250,50,50], [0,460,50,50], [540,460,50,50]]) frame(...args);
  const { boxes } = inventoryLayout(image);
  assert.ok(tileBoxes(image).some(b => b.x === 470 && b.y === 130 && b.h === 280));
  assert.ok(!boxes.some(b => b.x === 470 && b.y === 130 && b.h === 280));
  assert.ok(boxes.some(b => b.x === 0 && b.y === 460));
  assert.ok(boxes.some(b => b.x === 480 && b.y === 145));
  assert.ok(!boxes.some(b => (b.x === 12 && b.y <= 96) || (b.x === 25 && b.y === 625)));
  const names = ['行动收获', '击败列表', '击杀列表', '更多', '返回', 'Esc 返回'];
  const lines = names.map((text, i) => ({ text, bbox: { x0: 1, y0: i * 20, x1: 100, y1: i * 20 + 15 } }));
  assert.deepEqual(textRows(lines, names.map((key, i) => ({ key, itemId: String(i) }))), []);
});

test('更新后的图鉴按腾讯分类识别，重新载入快照仍保留分类', async () => {
  const maps = [{ mapId: '2202', name: '零号大坝-机密' }], updatedAt = '2026-11-30 21:01:00';
  const refreshed = await fetchCatalog(async url => {
    if (!url.includes('method=')) return Response.json({ mapDetail: [{ id: 2202, name: maps[0].name }] });
    const { primary } = JSON.parse(new URL(url).searchParams.get('param'));
    const groups = { gun: ['9000001', '测试突击步枪'], props: ['9000002', '测试房卡', 'key'],
      ammo: ['9000003', '测试弹药', 'ammo9x19'], acc: ['9000004', '测试配件'], protect: ['9000005', '测试背包', 'bag'] };
    const entry = groups[primary];
    const list = entry ? [{ objectID: entry[0], objectName: entry[1], secondClass: entry[2], grade: 1 }] : [];
    return Response.json({ ret: 0, iRet: 0, jData: { data: { code: 0, data: { list } } } });
  });
  for (const catalog of [refreshed, indexCatalog(refreshed.snapshot)]) {
    assert.equal(catalog.itemsById.get('9000001').gun, true);
    assert.equal(catalog.itemsById.get('9000002').gun, undefined);
    assert.deepEqual(['9000002', '9000003', '9000004', '9000005'].map(id => catalog.itemsById.get(id).lootClass), ['key', 'ammo9x19', 'acc', 'bag']);
  }
  const older = indexCatalog({ maps, updatedAt, items });
  assert.deepEqual(older.snapshot.items, items);
});

test('使用自制文字与图标样本离线识别名称、数量和本机图标特征', async () => {
  const list = await previewLoot(labels, 'text', items, {});
  assert.deepEqual(list.map(r => [r.selectedId, r.quantity]), ids.map((id, i) => [id, i + 2]));
  const reference = encodeIcon(syntheticIcon(), { cols: 1, rows: 1 });
  const tile = jpeg.encode(PNG.sync.read(syntheticIcon(true)), 92).data;
  const [icon] = await previewLoot(tile, 'icon', items, { [ids[2]]: reference });
  assert.equal(icon.candidates[0], ids[2]);
  assert.equal(icon.quantity, null);
  assert.equal(icon.section, 'unassigned');
});

test('数量和价格、耐久、口径分开读取，重名物品交给用户选择', () => {
  assert.equal(explicitQuantity('5.56x45mm 8/20'), null);
  assert.equal(explicitQuantity('5.56 x 45'), null);
  assert.equal(explicitQuantity('耐久 47.0/47.0'), null);
  assert.equal(explicitQuantity('可乐 ×3'), 3);
  const line = (text, x, y, w = 50) => {
    const bbox = { x0: x, x1: x + w, y0: y, y1: y + 16 };
    return { text, bbox, words: [{ text, bbox }] };
  };
  const list = [line('数量', 120, 1), line('价格', 205, 1), line('稀有标本', 1, 30),
    line('2', 130, 30, 10), line('9900', 205, 30), line('盒装物品', 1, 60)];
  const rows = textRows(list, [{ key: '稀有标本', itemId: '11' }, { key: '稀有标本', itemId: '22' }, { key: '盒装物品', itemId: '33' }]);
  assert.deepEqual([rows[0].quantity, rows[0].selectedId, rows[0].candidates], [2, null, ['11', '22']]);
  assert.equal(rows[1].quantity, null);
  assert.equal(rows[1].selectedId, '33');
  const bad = Buffer.from(labels);
  bad.writeUInt32BE(65535, 16);
  assert.throws(() => decodeImage(bad), /图片过大/);
  assert.throws(() => previewLoot(new Uint8Array(), 'text', [], {}), /图片/);
});

test('现有图标跳过下载，变更成功后复用，新图失败可重试并保留原图', async () => {
  const url = 'https://playerhub.df.qq.com/playerhub/test.png';
  const item = { itemId: ids[0], icon: { url, fallback: url, cols: 1, rows: 1 } };
  const image = syntheticIcon();
  const base = { [ids[0]]: encodeIcon(image, item.icon) };
  const offline = () => assert.fail('未变更的图标不应联网');
  assert.deepEqual(await updateIcons([item], base, offline), { overrides: base, warning: null });
  item.icon = { ...item.icon, url: 'https://playerhub.df.qq.com/playerhub/new.png', fallback: 'https://playerhub.df.qq.com/playerhub/new.png' };
  const first = await updateIcons([item], base, async (_, opts) => {
    assert.equal(opts.credentials, 'omit');
    assert.equal(opts.redirect, 'error');
    return new Response(image);
  });
  assert.equal(first.warning, null);
  assert.ok(first.overrides[ids[0]].pixels.length);
  assert.deepEqual(await updateIcons([item], first.overrides, offline), first);
  item.icon = { ...item.icon, url: 'https://playerhub.df.qq.com/playerhub/next.png' };
  const fail = await updateIcons([item], first.overrides, () => new Response(null, { status: 503 }));
  assert.match(fail.warning, /HTTP 503/);
  assert.deepEqual(fail.overrides, first.overrides);
});

test('截图确认和修正按角色对局保存，官方刷新、断网重启与报表互不覆盖', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xts-loot-test-')), file = join(dir, 'desk.sqlite');
  const sample = new DeskStorage(':memory:');
  let live = new DeskStorage(file);
  t.after(() => { live.close(); sample.close(); unlinkSync(file); rmdirSync(dir); });
  const now = () => new Date('2026-11-30T14:00:00Z');
  const account = { playerId: '101', playerName: '测试' };
  const match = { roomId: '203', playerId: '101', mapId: '2202', mapName: null, eventTime: '2026-11-30 20:00:00',
    mode: 'sol', gameResult: 0, carryOut: 250, profit: 0, kills: 0, assists: 0, duration: 60 };
  const official = { roomId: '203', playerId: '101', itemId: ids[0], name: null, ownerName: null, quantity: 1, grade: null, price: 0 };
  const teammate = { ...official, playerId: '102', quantity: 3 };
  const wegame = { detail: async () => ({ items: [official, teammate], invalidCount: 0, unassignedCount: 0 }) };
  live.setPreference('catalogSnapshot', JSON.stringify({
    updatedAt: match.eventTime, maps: [{ mapId: '2202', name: '零号大坝-机密' }], items,
  }));
  let desk = new DeskService(live, sample, { now, wegame });
  live.saveMatches(account, [match], match.eventTime, [official]);
  desk.setSource('live');
  const { lootScope } = await desk.detail('203', false);
  const before = desk.report('daily', '2026-11-30');
  live.db.prepare('INSERT INTO screenshot_items VALUES (?, ?, ?, ?, ?, ?)').run('203', '101', ids[2], '旧版补录', 3, 8);
  const old = (await desk.detail('203', false)).screenshotSlots;
  assert.deepEqual(old, [{ itemId: ids[2], name: '旧版补录', grade: 3, quantity: 8, section: 'unassigned', box: null }]);
  const box = { x: 30, y: 80, w: 55, h: 55 };
  const edits = [{ itemId: ids[0], section: 'pockets', quantity: 2, box },
    { itemId: ids[0], section: 'safe', quantity: 3 }, { itemId: ids[1], section: 'rig', quantity: null }];
  await desk.saveLoot(lootScope, edits);
  await desk.saveLoot(lootScope, edits);
  let detail = await desk.detail('203', true);
  assert.equal(detail.items.length, 3);
  const both = detail.items.find(i => i.lootSource === 'both');
  assert.deepEqual([both.quantity, both.screenshotQuantity, both.price], [1, 5, 0]);
  assert.equal(detail.items.find(i => i.lootSource === 'screenshot').price, null);
  assert.equal(detail.items.find(i => i.playerId === '102').lootSource, undefined);
  assert.equal(detail.screenshotSlots.length, 3);
  assert.deepEqual(detail.screenshotSlots[0].box, box);
  assert.deepEqual(desk.report('daily', '2026-11-30'), before);
  assert.throws(() => desk.saveLoot(lootScope, [edits[0], { itemId: 'not-in-catalog', quantity: 2 }]), /图鉴/);
  assert.throws(() => desk.saveLoot(lootScope, [{ itemId: ids[1], quantity: -1 }]), /正整数/);
  assert.throws(() => desk.saveLoot(lootScope, [{ ...edits[0], section: 'missing' }]), /分区/);
  assert.throws(() => desk.saveLoot(lootScope, [{ ...edits[0], box: { ...box, x: -1 } }]), /物品框/);
  assert.throws(() => desk.saveLoot(lootScope, []), /选择/);
  live.db.exec("CREATE TEMP TRIGGER fail_slot BEFORE INSERT ON screenshot_slots WHEN NEW.ordinal = 1 BEGIN SELECT RAISE(ABORT, 'slot failed'); END");
  assert.throws(() => desk.saveLoot(lootScope, [edits[2], edits[0]]), /slot failed/);
  assert.deepEqual((await desk.detail('203', false)).screenshotSlots, detail.screenshotSlots);
  desk.setSource('sample');
  assert.throws(() => desk.saveLoot(lootScope, edits), /切换/);
  desk.setSource('live');
  live.saveMatches({ ...account, playerId: '102' }, [{ ...match, playerId: '102' }], match.eventTime);
  assert.ok(!(await desk.detail('203', false)).items.some(i => i.lootSource));
  await desk.saveLoot((await desk.detail('203', false)).lootScope, [edits[0]]);
  live.saveMatches(account, [match], match.eventTime);
  live.close();
  live = new DeskStorage(file);
  desk = new DeskService(live, sample, { now });
  detail = await desk.detail('203', false);
  assert.deepEqual(detail.items.filter(i => i.lootSource).map(i => i.screenshotQuantity), [5, null]);
  assert.deepEqual(detail.screenshotSlots.map(i => [i.section, i.quantity, i.box]), [['pockets', 2, box], ['safe', 3, null], ['rig', null, null]]);
  const corrected = await desk.saveLoot(detail.lootScope, [{ itemId: ids[1], section: 'backpack', quantity: 2 }]);
  assert.deepEqual(corrected.screenshotSlots.map(i => [i.section, i.itemId]), [['backpack', ids[1]]]);
  assert.equal(corrected.items.find(i => i.itemId === ids[0] && i.playerId === '101').quantity, 1);
  assert.equal(corrected.items.find(i => i.itemId === ids[1]).screenshotQuantity, 2);
  const cleared = await desk.saveLoot(detail.lootScope, [{ itemId: ids[1], quantity: null }], true);
  assert.equal(cleared.items.find(i => i.itemId === ids[1]).screenshotQuantity, null);
  assert.deepEqual((await desk.saveLoot(detail.lootScope, [], true)).screenshotSlots, []);
  assert.deepEqual(live.readDetail('203', '102').screenshotSlots.map(i => i.quantity), [2]);
});

test('核对页逐格保存同一 ID、分区、位置和未知数量，只发送勾选项', () => {
  const code = readFileSync(join(__dirname, '../src/renderer/loot-review.js'), 'utf8');
  const review = runInNewContext(code + '\nreviewedLootSlots');
  const row = (itemId, quantity, extra = {}) => ({ itemId, quantity, checked: true, ...extra });
  const box = { x: 82, y: 10, w: 30, h: 30 };
  const changes = review([row('1', '2', { section: 'rig', box }), row('1', '3', { section: 'safe' }), row('2', ''), row('2', '2'),
    row('3', '1'), row('5', '1', { checked: false })]);
  assert.deepEqual(JSON.parse(JSON.stringify(changes)).map(i => [i.itemId, i.quantity, i.section, i.box]), [
    ['1', 2, 'rig', box], ['1', 3, 'safe', null], ['2', null, 'unassigned', null], ['2', 2, 'unassigned', null], ['3', 1, 'unassigned', null],
  ]);
  assert.throws(() => review([row('', '')]), /选择物品/);
  assert.throws(() => review([row('1', '0')]), /正整数/);
});

test('单局核对页通过粘贴导入，预览不写库，确认后仅发送当前角色与勾选条目', async () => {
  const tree = [];
  function element(tag, className, textContent) {
    const listeners = new Map();
    const node = {
      tag, className, textContent, children: [], value: '', width: 640, height: 245,
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      addEventListener(type, fn) { listeners.set(type, fn); },
      fire(type, event = {}) { return listeners.get(type)?.(event); },
      setAttribute() {}, remove() {},
      showModal() { this.open = true; }, close() { this.open = false; this.fire('close'); },
      getContext() { return { drawImage() {}, strokeRect() {} }; },
      toBlob(done) { done(screenshot); },
    };
    tree.push(node);
    return node;
  }
  const screenshot = new Blob([labels], { type: 'image/png' });
  const scope = { source: 'live', playerId: 'A', roomId: 'B', revision: 2 };
  const calls = [], byId = items.find(i => i.itemId === ids[0]);
  const silver = '92001', copper = '92002';
  let painted = 0;
  const context = {
    Blob, Uint8Array, ArrayBuffer, DataView, activeView: 'matches', selectedRoom: 'B', deskState: { source: 'live', account: { playerId: 'A' } },
    document: { body: element('body') }, element, qualityNames: ['', '普通'], showNotice() {},
    button(text, cls, fn) { const b = element('button', cls, text); b.addEventListener('click', fn); return b; },
    selectControl(label, _, value, fn) {
      const s = element('select'); s.label = label; s.value = value; s.addEventListener('change', () => fn(s.value)); return s;
    },
    createImageBitmap: async () => ({ width: 640, height: 245, close() {} }),
    api: {
      catalog: async () => ({ items: [byId, { itemId: silver, name: '测试银币', grade: 2 }, { itemId: copper, name: '测试铜币', grade: 1 }] }),
      async recognizeLoot(from, bytes, mode) {
        assert.deepEqual(from, scope); assert.equal(bytes.length, screenshot.size); assert.equal(mode, 'auto');
        calls.push('preview');
        return [{ box: { x: 22, y: 16, w: 178, h: 35 }, selectedId: ids[0], candidates: [ids[0]], quantity: 2 },
          { box: { x: 222, y: 16, w: 86, h: 86 }, selectedId: null, candidates: [silver, copper, ids[0]],
            singleItemIds: [silver, copper], quantity: null }];
      },
      async saveLoot(from, edits, editing) {
        assert.deepEqual(from, scope); assert.equal(editing, false);
        assert.deepEqual(JSON.parse(JSON.stringify(edits)), [{ itemId: ids[0], quantity: 2, section: 'safe', box: { x: 22, y: 16, w: 178, h: 35 } }]);
        calls.push('save');
      },
    },
  };
  const script = readFileSync(join(__dirname, '../src/renderer/loot-review.js'), 'utf8');
  const { openLootReview, screenshotBitmap } = runInNewContext(script + '\n;({ openLootReview, screenshotBitmap })', context);
  const bad = Buffer.from(labels);
  bad.writeUInt32BE(65535, 16);
  await assert.rejects(screenshotBitmap(new Blob([bad])), /分辨率过大/);
  await screenshotBitmap(new Blob([jpeg.encode(PNG.sync.read(labels), 80).data]));
  await openLootReview({ lootScope: scope, match: { eventTime: '2026-11-30', mapName: '零号大坝' },
    screenshotSlots: [{ itemId: copper, quantity: 1, section: 'equipment', box: null }] }, false, () => painted++);
  const dialog = tree.find(n => n.tag === 'dialog');
  dialog.fire('paste', { preventDefault() {}, clipboardData: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => screenshot }] } });
  await new Promise(resolve => setImmediate(resolve));
  const scan = tree.find(n => n.textContent === '识别选区');
  assert.equal(scan.disabled, false);
  await scan.fire('click');
  assert.deepEqual(calls, ['preview']);
  assert.equal(tree.some(n => n.textContent === '装备区'), false);
  const section = tree.find(n => n.label === '物品分区');
  section.value = 'safe'; section.fire('change');
  assert.ok(tree.some(n => n.tag === 'h3' && n.textContent === '安全箱'));
  const pick = tree.filter(n => n.tag === 'select' && n.className === 'control').at(-1);
  const count = tree.filter(n => n.className === 'control loot-quantity').at(-1);
  for (const [itemId, expected] of [[silver, '1'], [copper, '1'], [ids[0], '']]) {
    pick.value = itemId; pick.fire('change'); assert.equal(count.value, expected);
  }
  count.value = '6'; count.fire('input'); pick.value = silver; pick.fire('change');
  assert.equal(count.value, '6');
  pick.value = ''; pick.fire('change');
  await tree.find(n => n.textContent === '保存并替换本局截图补录').fire('click');
  assert.deepEqual(calls, ['preview', 'save']);
  assert.equal(painted, 1);
});
