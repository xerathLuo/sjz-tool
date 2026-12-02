const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, rmdirSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { WeGame, WEGAME_API } = require('../src/bridge.cjs');
const { listWindow, normalizeTime, recentWindow, reportWindow, summarize } = require('../src/domain.cjs');
const { DeskService } = require('../src/service.cjs');
const { DeskStorage } = require('../src/storage.cjs');

const PLAYER = '90071992547409927';
const TEAMMATE = '90071992547409928';
const ITEM = '160300009001';
const NOW = '2026-11-30T14:00:00Z';
const TODAY = '2026-11-30';
const ALL_RECENT = { mode: 'all', range: 'recent' };

function fixtureService(t, options = {}) {
  const live = new DeskStorage(':memory:');
  const sample = new DeskStorage(':memory:');
  t.after(() => {
    live.close();
    sample.close();
  });
  return { live, desk: new DeskService(live, sample, { now: () => new Date(NOW), ...options }) };
}

async function serveWeGame(t, count = 1) {
  const item = { id: ITEM, name: '演示测试物品', grade: 6, price: 41820 };
  const rows = Array.from({ length: count }, (_, index) => ({
    roomId: String(998765432110001000n - BigInt(index)),
    playerId: PLAYER,
    dtEventTime: new Date(Date.parse('2026-11-30T13:52:16Z') - index * 1000).toISOString(),
    startTime: '2026-11-30 21:30:00',
    mapId: 1902,
    mapName: '航天基地',
    gameResult: index === 0 ? 0 : 1,
    gainedPrice: index === 0 ? '150000' : '0',
    ProfitLoss: index === 0 ? 0 : -20,
    vopenid: 'test-only-raw-value',
    collections: index === 0 ? [{ ...item, num: 2 }] : [],
  }));
  const first = rows[0];
  const settings = {
    active: PLAYER,
    requests: [],
    detailRequests: 0,
    includeDetail: true,
    teammateCollections: [{ ...item, num: 1 }],
    disconnected: false,
    switchOnRecord: false,
    rows,
    queue: 'sol',
    roleArea: null,
    firstRoom: first?.roomId,
    cursors: [rows[19]?.dtEventTime, rows[39]?.dtEventTime, rows.at(-1)?.dtEventTime],
    expired: false,
  };
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    const reply = (body) => response.end(JSON.stringify(body)
      .replace(/"(roomId|playerId)":"(\d{16,})"/g, '"$1":$2'));
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (settings.disconnected) {
      response.statusCode = 503;
      reply({ extra: 'test-only-raw-value' });
      return;
    }
    if (settings.expired) {
      reply({ result: { error_code: 8000120, error_message: 'test-only-raw-value' } });
      return;
    }
    if (request.url === '/GetRoleInfo') {
      reply({
        result: { error_code: 0 },
        role_info: {
          playerId: settings.active,
          openid: settings.active === PLAYER ? 'test-only-raw-value' : 'different-role-fixture',
          name: '测试角色',
          area: settings.roleArea,
        },
      });
      return;
    }
    if (request.url === '/GetBattleList') {
      settings.requests.push({ queue: body.queue, after: body.after, size: body.size });
      if (!['sol', 'tdm'].includes(body.queue) || (settings.roleArea !== null && body.area !== settings.roleArea)) {
        reply({ result: { error_code: 8211001 } });
        return;
      }
      const offset = body.after ? rows.findIndex((row) => row.dtEventTime === body.after) + 1 : 0;
      if (settings.switchOnRecord) settings.active = TEAMMATE;
      const key = body.queue === 'sol' ? 'sols' : 'tdms';
      reply({ [key]: body.queue === settings.queue ? rows.slice(offset, offset + body.size) : [] });
      return;
    }
    if (request.url === '/GetBattleDetail' && body.roomId === first?.roomId) {
      settings.detailRequests += 1;
      settings.detailRequestBody = body;
      if (body.queue !== settings.queue || (settings.roleArea !== null && body.area !== settings.roleArea)) {
        reply({ result: { error_code: 8211001 } });
        return;
      }
      reply({
        battle_detail: {
          roomId: first.roomId,
          [settings.queue === 'sol' ? 'sol_players' : 'tdm_players']: [
            settings.includeDetail ? first : { ...first, collections: [] },
            ...(settings.includeDetail ? [
              { playerId: TEAMMATE, name: '测试队友', collections: settings.teammateCollections },
              { name: '归属未知', collections: [{ ...item, num: 9 }] },
            ] : []),
          ],
        },
      });
      return;
    }
    response.statusCode = 404;
    response.end('{}');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  settings.wegame = new WeGame((url, options) => {
    assert.ok(url.startsWith(WEGAME_API + '/'));
    assert.equal(options.credentials, 'include');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers['trpc-caller'], 'wegame.pallas.web.DfmBattle');
    const path = new URL(url).pathname.split('/').at(-1);
    return fetch(`http://127.0.0.1:${server.address().port}/${path}`, options);
  });
  settings.wegame.updateContext({ area: 36, account_type: 2 });
  return settings;
}

function serveCatalog(items) {
  const settings = {
    requests: [],
    mapName: '零号大坝-机密',
    items,
    wait: null,
    failGroup: null,
  };
  settings.fetcher = async (endpoint, options) => {
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    const url = new URL(endpoint);
    if (url.hostname === 'jsonschema.qpic.cn') {
      settings.requests.push('maps');
      await settings.wait;
      const row = { id: 2202, name: settings.mapName };
      return Response.json({ mapDetail: [row, row] });
    }
    assert.equal(url.hostname, 'comm.ams.game.qq.com');
    assert.equal(url.searchParams.get('method'), 'dfm/object.list');
    const { primary } = JSON.parse(url.searchParams.get('param'));
    settings.requests.push(primary);
    if (primary === settings.failGroup) return new Response(null, { status: 503 });
    return Response.json({
      ret: 0,
      iRet: 0,
      jData: { data: { code: 0, data: { list: primary === 'props' ? settings.items : [] } } },
    });
  };
  return settings;
}

test('初次启动用隔离样例覆盖战绩、详情、日报、周报和密码', async (t) => {
  const { desk, live } = fixtureService(t, { fetcher: () => assert.fail('演示模式无需联网') });
  assert.equal(desk.state().source, 'sample');
  const list = desk.list(ALL_RECENT);
  assert.equal(list.matches.length, 12);
  const detail = await desk.detail(list.matches[0].roomId, false);
  assert.equal(new Set(detail.items.map((item) => item.playerId)).size, 2);
  assert.deepEqual(await desk.catalog(), { items: [], updatedAt: null, warning: null });
  await assert.rejects(desk.recognizeLoot(detail.lootScope, new Uint8Array([1]), 'auto'), /更新图鉴/);
  assert.equal(desk.report('daily', TODAY).stats.matchCount, 4);
  assert.ok(desk.report('weekly', 'previous').stats.matchCount > 0);
  assert.equal((await desk.passwords(false)).source, 'sample');
  assert.equal(live.activeAccount(), null);
  desk.setSource('live');
  assert.equal(desk.list(ALL_RECENT).matches.length, 0);
  assert.equal((await desk.passwords(false)).source, 'empty');
});

test('按 WeGame 分页同步收益，并按对局和玩家保存物品', async (t) => {
  const source = await serveWeGame(t, 52);
  const { desk } = fixtureService(t, { wegame: source.wegame });
  desk.setSource('live');

  const result = await desk.sync();
  assert.equal(result.count, 52);
  assert.equal(result.state.account.playerId, PLAYER);
  assert.deepEqual(source.requests, [
    { queue: 'sol', size: 20, after: null },
    { queue: 'sol', size: 20, after: source.cursors[0] },
    { queue: 'sol', size: 20, after: source.cursors[1] },
    { queue: 'sol', size: 20, after: source.cursors[2] },
    { queue: 'tdm', size: 20, after: null },
  ]);
  assert.equal(desk.list(ALL_RECENT).stats.profitTotal, -1_020);
  assert.equal(desk.list(ALL_RECENT).matches[0].profit, 0);
  assert.equal((await desk.detail(source.firstRoom, false)).items.length, 1);

  const [detail, parallel] = await Promise.all([
    desk.detail(source.firstRoom, true),
    desk.detail(source.firstRoom, true),
  ]);
  assert.deepEqual(parallel, detail);
  assert.equal(source.detailRequests, 1);
  assert.equal(source.detailRequestBody.start_time, '2026-11-30 21:30:00');
  assert.equal(source.detailRequestBody.roomId, source.firstRoom);
  assert.deepEqual(
    detail.items.map(({ roomId, playerId, itemId, quantity, grade, price }) => ({ roomId, playerId, itemId, quantity, grade, price })),
    [
      { roomId: source.firstRoom, playerId: PLAYER, itemId: ITEM, quantity: 2, grade: 6, price: 41820 },
      { roomId: source.firstRoom, playerId: TEAMMATE, itemId: ITEM, quantity: 1, grade: 6, price: 41820 },
    ],
  );
  assert.equal(detail.check.unassignedCount, 1);
  assert.equal(JSON.stringify(result).includes('test-only-raw-value'), false);
  assert.equal(JSON.stringify(detail).includes('test-only-raw-value'), false);

  await desk.sync();
  await desk.detail(source.firstRoom, true);
  assert.equal(desk.list(ALL_RECENT).matches.length, 52);
  const repeated = await desk.detail(source.firstRoom, false);
  assert.equal(repeated.items.length, 2);
  assert.equal(repeated.items[0].quantity, 2);

  source.includeDetail = false;
  const empty = await desk.detail(source.firstRoom, true);
  assert.equal(empty.items.length, 2);
  assert.equal(empty.check.hasItems, 0);

  source.disconnected = true;
  await assert.rejects(desk.sync(), (error) => {
    assert.match(error.message, /HTTP 503/);
    assert.doesNotMatch(error.message, /test-only-raw-value/);
    return true;
  });
  const offline = await desk.detail(source.firstRoom, true);
  assert.equal(offline.items.length, 2);
  assert.match(offline.warning, /HTTP 503/);
  assert.equal(desk.report('daily', TODAY).stats.matchCount, 52);
  source.disconnected = false;
  source.expired = true;
  await assert.rejects(desk.sync(), /登录已过期/);
  assert.equal(desk.list(ALL_RECENT).matches.length, 52);
});

test('同步中切换角色时缓存不写到新角色下', async (t) => {
  const source = await serveWeGame(t);
  const { desk, live } = fixtureService(t, { wegame: source.wegame });
  desk.setSource('live');
  await desk.sync();
  source.switchOnRecord = true;
  await assert.rejects(desk.sync(), /切换了角色/);
  assert.equal(live.activeAccount().playerId, PLAYER);
  assert.equal(live.listMatches(TEAMMATE, recentWindow(TODAY)).length, 0);
  assert.equal(desk.list(ALL_RECENT).matches.length, 1);
  await assert.rejects(new WeGame(() => assert.fail('Unauthenticated request')).records(recentWindow(TODAY)), /扫码登录/);
});

test('全面战场使用官网队列和角色区服，同一对局仍按本机 mp 模式读取', async (t) => {
  const source = await serveWeGame(t);
  source.queue = 'tdm';
  source.roleArea = 42;
  const { desk } = fixtureService(t, { wegame: source.wegame });
  desk.setSource('live');
  const result = await desk.sync('recent30');
  assert.equal(result.count, 1);
  assert.equal(desk.list({ ...ALL_RECENT, mode: 'mp' }).matches[0].mode, 'mp');
  const details = await desk.detail(source.firstRoom, true);
  assert.equal(details.warning, undefined);
  assert.equal(details.items[0].quantity, 2);
  assert.equal(source.detailRequestBody.queue, 'tdm');
  assert.equal(source.detailRequestBody.area, 42);
});

test('8000102 只重试一次，并指出角色、列表或详情失败的位置', async () => {
  let action;
  let failuresLeft;
  const attempts = [];
  const wegame = new WeGame((url) => {
    attempts.push(performance.now());
    assert.equal(new URL(url).pathname.split('/').at(-1), action);
    if (failuresLeft-- > 0) {
      return Response.json({ result: { error_code: 8000102, error_message: 'private-fixture' } });
    }
    return Response.json({ role_info: { playerId: PLAYER, openid: 'verified-fixture' } });
  });
  wegame.updateContext({ area: 36, account_type: 2 });
  const context = wegame.context;

  action = 'GetRoleInfo';
  failuresLeft = 1;
  assert.equal((await wegame.role(context)).playerId, PLAYER);
  assert.equal(attempts.length, 2);
  assert.ok(attempts[1] - attempts[0] >= 990);

  for (const [endpoint, step] of [
    ['GetRoleInfo', '角色核验'], ['GetBattleList', '战绩列表'], ['GetBattleDetail', '单局详情'],
  ]) {
    action = endpoint;
    failuresLeft = 3;
    attempts.length = 0;
    await assert.rejects(wegame.post(action, context), (error) => {
      assert.match(error.message, new RegExp(`${step}超时.*8000102`));
      assert.doesNotMatch(error.message, /private-fixture/);
      return true;
    });
    assert.equal(attempts.length, 2);
  }
});

test('14／30／90 天用同一北京时间边界同步和筛选，保留旧对局明细', async (t) => {
  const source = await serveWeGame(t, 3);
  source.rows[0].dtEventTime = '2026-11-15 21:52:16';
  source.rows[0].startTime = '2026-11-15 21:30:00';
  source.rows[1].dtEventTime = '2026-09-02 00:00:00';
  source.rows[2].dtEventTime = '2026-09-01 23:59:59';
  const { desk } = fixtureService(t, { wegame: source.wegame });
  desk.setSource('live');

  const recent = await desk.sync();
  assert.deepEqual(recent.window, { start: '2026-11-17', end: '2026-12-01' });
  assert.equal(recent.count, 0);
  assert.equal(recent.state.account.playerId, PLAYER);
  const monthly = await desk.sync('recent30');
  assert.deepEqual(monthly.window, { start: '2026-11-01', end: '2026-12-01' });
  assert.equal(monthly.count, 1);
  assert.equal(desk.list({ ...ALL_RECENT, range: 'recent30' }).matches[0].roomId, source.firstRoom);
  assert.equal(desk.list(ALL_RECENT).matches.length, 0);

  const longer = await desk.sync('recent90');
  assert.deepEqual(longer.window, { start: '2026-09-02', end: '2026-12-01' });
  assert.equal(longer.count, 2);
  assert.equal(desk.list({ ...ALL_RECENT, range: 'recent90' }).matches.length, 2);
  await desk.sync('recent');
  assert.equal((await desk.detail(source.firstRoom, true)).items[0].quantity, 2);
  assert.equal(source.detailRequestBody.start_time, '2026-11-15 21:30:00');

  assert.deepEqual(listWindow('today', TODAY), { start: TODAY, end: '2026-12-01' });
  assert.deepEqual(listWindow('yesterday', TODAY), { start: '2026-11-29', end: TODAY });
  assert.throws(() => desk.sync('all-time'), /战绩日期范围/);
});

test('角色可核验但没有对局或玩家 ID 时，同步成功并清除旧角色选择', async (t) => {
  const { desk, live } = fixtureService(t, {
    wegame: new WeGame((url) => Response.json(
      url.endsWith('/GetRoleInfo') ? { role_info: { openid: 'new-role-fixture' } } : { result: { error_code: 0 } },
    )),
  });
  desk.wegame.updateContext({ area: 36, account_type: 2 });
  live.saveMatches({ playerId: PLAYER, playerName: '缓存角色' }, [], '2026-11-30 21:00:00');
  desk.setSource('live');
  const result = await desk.sync('today');
  assert.equal(result.count, 0);
  assert.equal(result.state.account, null);
  assert.equal(live.activeAccount(), null);
});

test('每种模式最多读取 50 页，并保存已核验批次', async (t) => {
  const source = await serveWeGame(t, 1001);
  const { desk, live } = fixtureService(t, { wegame: source.wegame });
  desk.setSource('live');
  const result = await desk.sync('recent90');
  assert.equal(result.count, 1000);
  assert.deepEqual(result.limited, [{
    mode: 'sol', pages: 50, oldestAt: normalizeTime(source.rows[999].dtEventTime),
  }]);
  assert.equal(source.requests.filter(({ queue }) => queue === 'sol').length, 50);
  assert.equal(source.requests.at(-1).queue, 'tdm');
  assert.equal(live.listMatches(PLAYER, result.window).length, 1000);
});

test('退出期间的旧同步和详情无法写入或返回缓存，切回原角色可读历史', async (t) => {
  const source = await serveWeGame(t);
  const original = await source.wegame.records(recentWindow(TODAY));
  const oldSync = Promise.withResolvers();
  const oldDetail = Promise.withResolvers();
  let nextRecords = Promise.resolve(original);
  let sessionOpen = true;
  const { desk, live } = fixtureService(t, {
    wegame: { records: () => nextRecords, detail: () => oldDetail.promise },
    isWeGameOpen: () => sessionOpen,
  });
  desk.setSource('live');
  await desk.sync();
  assert.equal(desk.state().wegameOpen, true);
  nextRecords = oldSync.promise;
  const replacedSync = assert.rejects(desk.sync('recent30'), /重新同步/);
  const replacedDetail = assert.rejects(desk.detail(source.firstRoom, true), /角色或连接已切换/);

  desk.logoutWeGame();
  sessionOpen = false;
  assert.equal(desk.state().wegameOpen, false);
  assert.equal(desk.state().account, null);
  assert.equal(desk.list(ALL_RECENT).matches.length, 0);
  assert.equal(desk.report('daily', TODAY).stats.matchCount, 0);

  nextRecords = Promise.resolve({
    account: { playerId: TEAMMATE, playerName: '新角色' },
    matches: original.matches.map((match) => ({ ...match, playerId: TEAMMATE, profit: 33 })),
    items: [],
  });
  sessionOpen = true;
  await desk.sync();
  oldSync.resolve({ ...original, matches: original.matches.map((match) => ({ ...match, profit: 999 })) });
  oldDetail.resolve({ items: [], unassignedCount: 0, invalidCount: 0 });
  await Promise.all([replacedSync, replacedDetail]);
  assert.equal(desk.state().account.playerId, TEAMMATE);
  assert.equal(desk.report('daily', TODAY).stats.profitTotal, 33);
  assert.equal(live.readDetail(source.firstRoom, PLAYER).match.profit, 0);
  assert.equal(live.readDetail(source.firstRoom, PLAYER).check, null);

  desk.logoutWeGame();
  nextRecords = Promise.resolve({ account: original.account, matches: [], items: [] });
  await desk.sync();
  assert.equal(desk.state().account.playerId, PLAYER);
  assert.equal(desk.list(ALL_RECENT).matches.length, 1);
});

test('历史战绩按地图 ID 显示名称，单局保留本人和队友的全品质物品', async (t) => {
  const reference = Array.from({ length: 7 }, (_, index) => ({
    id: 101 + index,
    objectID: 92001 + index,
    objectName: `测试物品 ${index + 1}`,
    grade: index + 1,
  }));
  const catalog = serveCatalog(reference);
  const source = await serveWeGame(t, 3);
  const unknownId = '900719925474099297';
  Object.assign(source.rows[0], {
    mapId: 2202,
    mapName: null,
    collections: [
      ...reference.map(({ objectID, grade }) => (
        grade === 1 ? { id: objectID, num: 0, price: 0 } : { id: objectID, grade, num: 1, price: 100 }
      )),
      { id: unknownId, num: 1 },
    ],
  });
  Object.assign(source.rows[1], { mapId: 99191, mapName: '战绩自带名称' });
  Object.assign(source.rows[2], { mapId: 99192, mapName: null });
  source.teammateCollections = [{ id: reference[0].objectID, name: '对局自带名称', grade: 0, num: 2, price: 0 }];
  const { desk, live } = fixtureService(t, { wegame: source.wegame, fetcher: catalog.fetcher });
  desk.setSource('live');
  assert.deepEqual(await desk.catalog(), { items: [], updatedAt: null, warning: null });
  assert.equal(catalog.requests.length, 0);

  await desk.sync();
  assert.deepEqual(desk.list(ALL_RECENT).matches.map(({ mapName }) => mapName), [null, '战绩自带名称', null]);
  catalog.failGroup = 'ammo';
  const failure = await desk.catalog(true);
  assert.match(failure.warning, /弹药.*HTTP 503/);
  assert.deepEqual(failure.items, []);
  assert.equal(failure.updatedAt, null);
  assert.equal(live.preference('catalogSnapshot'), undefined);
  catalog.failGroup = null;
  const refreshed = await desk.catalog(true);
  assert.equal(refreshed.warning, null);
  for (const grade of reference.map((item) => item.grade)) {
    assert.ok(refreshed.items.some((item) => item.grade === grade));
  }
  assert.deepEqual(desk.list(ALL_RECENT).matches.map(({ mapName }) => mapName), [
    '零号大坝-机密', '战绩自带名称', null,
  ]);
  assert.equal(desk.report('daily', TODAY).matches[0].mapName, '零号大坝-机密');
  assert.equal(desk.report('weekly', 'current').matches[0].mapName, '零号大坝-机密');
  assert.equal(live.getMatch(source.firstRoom, PLAYER).mapName, null);
  assert.equal((await desk.detail(source.firstRoom, false)).match.mapName, '零号大坝-机密');

  const detail = await desk.detail(source.firstRoom, true);
  assert.equal(detail.items.length, 9);
  const self = new Map(detail.items.filter(({ playerId }) => playerId === PLAYER).map((item) => [item.itemId, item]));
  for (const { objectID, objectName, grade } of reference) {
    const item = self.get(String(objectID));
    assert.equal(item.name, objectName);
    assert.equal(item.grade, grade);
    assert.equal(item.quantity, grade === 1 ? 0 : 1);
    assert.equal(item.price, grade === 1 ? 0 : 100);
  }
  assert.equal(self.get(unknownId).name, null);
  assert.equal(self.get(unknownId).grade, null);
  assert.equal(self.get(unknownId).price, null);
  const teammate = detail.items.find(({ playerId }) => playerId === TEAMMATE);
  assert.equal(teammate.name, '对局自带名称');
  assert.equal(teammate.grade, 0);
  assert.equal(teammate.quantity, 2);
  assert.equal(teammate.price, 0);
  assert.equal(live.readDetail(source.firstRoom, PLAYER).items.find(({ itemId }) => itemId === '92001').name, null);
  source.disconnected = true;
  const offline = await desk.detail(source.firstRoom, true);
  assert.match(offline.warning, /HTTP 503/);
  assert.deepEqual(offline.items, detail.items);
});

test('重复更新共用请求，目录更新失败后仍可离线重开上次成功的地图和物品', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'xts-desk-test-'));
  const file = join(folder, 'catalog.sqlite');
  const sample = new DeskStorage(':memory:');
  let live = new DeskStorage(file);
  t.after(() => {
    live?.close();
    sample.close();
    rmSync(file, { force: true });
    rmdirSync(folder);
  });
  const source = await serveWeGame(t);
  Object.assign(source.rows[0], { mapId: 2202, mapName: null });
  const catalog = serveCatalog([{ id: 5, objectID: '92001', objectName: '更新后的物品', grade: 4 }]);
  catalog.mapName = '更新后的地图';
  const options = { now: () => new Date(NOW), wegame: source.wegame, fetcher: catalog.fetcher };
  live.setPreference('catalogSnapshot', JSON.stringify({
    updatedAt: '2026-11-29 22:00:00',
    maps: [{ mapId: '2202', name: '零号大坝-机密' }],
    items: [{ itemId: '92001', name: '上次的物品', grade: 3 }],
  }));
  const desk = new DeskService(live, sample, options);
  desk.setSource('live');
  await desk.sync();

  const gate = Promise.withResolvers();
  catalog.wait = gate.promise;
  const first = desk.catalog(true);
  const second = desk.catalog(true);
  assert.equal(catalog.requests.length, 14);
  assert.equal(new Set(catalog.requests).size, 14);
  assert.equal(desk.list(ALL_RECENT).matches[0].mapName, '零号大坝-机密');
  gate.resolve();
  const [updated, parallel] = await Promise.all([first, second]);
  assert.deepEqual(updated, parallel);
  assert.deepEqual(updated, {
    updatedAt: '2026-11-30 22:00:00',
    items: [{ itemId: '92001', name: '更新后的物品', grade: 4 }],
    warning: null,
  });
  assert.equal(desk.list(ALL_RECENT).matches[0].mapName, '更新后的地图');

  catalog.mapName = '未保存的地图';
  catalog.items = [{ objectID: 92002, objectName: '未保存的物品', grade: 1 }];
  catalog.failGroup = 'ammo';
  const failed = await desk.catalog(true);
  assert.match(failed.warning, /弹药.*HTTP 503/);
  assert.deepEqual(failed.items, updated.items);
  assert.equal(desk.list(ALL_RECENT).matches[0].mapName, '更新后的地图');
  catalog.failGroup = null;
  catalog.items = [{ id: 92002, objectName: '缺少官方 ID', grade: 1 }];
  assert.match((await desk.catalog(true)).warning, /缺少物品 ID/);
  assert.deepEqual(await desk.catalog(), updated);

  live.close();
  live = null;
  live = new DeskStorage(file);
  const restarted = new DeskService(live, sample, {
    ...options,
    fetcher() { assert.fail('离线读取无需访问网络'); },
  });
  assert.deepEqual(await restarted.catalog(), updated);
  assert.equal(restarted.list(ALL_RECENT).matches[0].mapName, '更新后的地图');
});

test('SQLite 重开后保留大 ID、金额零值和已读取的物品', async (t) => {
  const source = await serveWeGame(t);
  const folder = mkdtempSync(join(tmpdir(), 'xts-desk-test-'));
  const file = join(folder, 'cache.sqlite');
  let store;
  try {
    store = new DeskStorage(file);
    const client = source.wegame;
    const snapshot = await client.records(recentWindow(TODAY));
    store.saveMatches(snapshot.account, snapshot.matches, '2026-11-30 22:00:00');
    store.saveDetail(source.firstRoom, PLAYER, await client.detail(snapshot.matches[0]), '2026-11-30 22:01:00');
    store.close();
    store = new DeskStorage(file);

    const saved = store.readDetail(source.firstRoom, PLAYER);
    assert.equal(saved.match.roomId, source.firstRoom);
    assert.equal(saved.match.carryOut, 150_000);
    assert.equal(saved.match.profit, 0);
    assert.equal(saved.items[1].playerId, TEAMMATE);
    assert.equal(store.activeAccount().syncedAt, '2026-11-30 22:00:00');
  } finally {
    store?.close();
    rmSync(file, { force: true });
    rmdirSync(folder);
  }
});

test('日报周报按北京时间跨日跨周，区分空收益和零收益', () => {
  assert.equal(normalizeTime('2026-11-29T15:59:59Z'), '2026-11-29 23:59:59');
  assert.equal(normalizeTime('2026-11-29T16:00:00Z'), '2026-11-30 00:00:00');
  assert.equal(normalizeTime('2026-11-30 00:00:01'), '2026-11-30 00:00:01');
  assert.equal(normalizeTime('2026-02-30 00:00:00'), null);
  assert.deepEqual(reportWindow('weekly', 'current', TODAY), { start: '2026-11-30', end: '2026-12-07' });
  assert.deepEqual(reportWindow('weekly', 'previous', TODAY), { start: '2026-11-23', end: '2026-11-30' });
  assert.equal(summarize([{ mode: 'sol', gameResult: 0, carryOut: null, profit: 0 }]).carryOutTotal, null);
  assert.equal(summarize([{ mode: 'sol', gameResult: 0, carryOut: null, profit: 0 }]).profitTotal, 0);
});

test('在线密码保留前导零并在换日断线时标记历史缓存', async (t) => {
  let now = new Date(NOW);
  let disconnected = false;
  const { desk } = fixtureService(t, {
    now: () => now,
    async fetcher(url) {
      assert.equal(new URL(url).hostname, 'tmini.net');
      if (disconnected) throw new TypeError('Simulated network failure');
      return Response.json({
        status: 'success',
        data: {
          last_updated: '2026-11-30 17:15:00',
          passwords: [
            { map_name: '零号大坝', password: '0123' },
            { map_name: '航天基地', password: 29 },
          ],
        },
      });
    },
  });
  const online = await desk.passwords(true);
  assert.equal(online.source, 'online');
  assert.deepEqual(online.maps.map((map) => map.code), ['0123', '0029']);
  assert.equal(online.stale, false);
  now = new Date('2026-11-30T16:00:00Z');
  disconnected = true;
  const offline = await desk.passwords(true);
  assert.equal(offline.source, 'cache');
  assert.equal(offline.stale, true);
  assert.deepEqual(offline.maps, online.maps);
});
