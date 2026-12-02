const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { createContext, runInContext } = require('node:vm');

test('退出后清空旧界面，迟到的同步结果不会覆盖新账号', async () => {
  const nodes = new Map();
  function node() {
    return { dataset: {}, setAttribute() {}, addEventListener() {}, replaceChildren() {} };
  }
  const original = { source: 'live', today: '2026-11-30', account: { playerId: 'A', playerName: '旧角色' }, wegameOpen: true };
  const signedOut = { ...original, account: null, wegameOpen: false };
  const replacement = { ...original, account: { playerId: 'B', playerName: '新角色' } };
  const previous = Promise.withResolvers();
  let firstSync = true;
  const window = { start: '2026-11-01', end: '2026-12-01' };
  const context = createContext({
    document: {
      querySelector(selector) {
        if (!nodes.has(selector)) nodes.set(selector, node());
        return nodes.get(selector);
      },
      querySelectorAll: () => [],
      createElement: node,
    },
    window: {
      desk: {
        state: async () => original,
        openWeGame: async () => ({ ...signedOut, wegameOpen: true }),
        logoutWeGame: async () => signedOut,
        sync(range) {
          assert.equal(range, 'recent30');
          if (!firstSync) return Promise.resolve({ state: replacement, count: 0, window, limited: [] });
          firstSync = false;
          return previous.promise;
        },
      },
    },
  });
  runInContext(readFileSync(join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8'), context);
  runInContext('renderPage = async () => {}; filters.range = "recent30";', context);
  await nextTurn();

  assert.equal(nodes.get('#wegame-logout').hidden, false);
  const stale = context.syncWeGame();
  await context.logoutWeGame();
  assert.equal(nodes.get('#wegame-logout').hidden, true);
  assert.equal(nodes.get('#account-name').textContent, '暂无本机角色');
  assert.match(nodes.get('#global-notice').textContent, /已退出 WeGame/);

  await context.openWeGame();
  await context.syncWeGame();
  const message = nodes.get('#global-notice').textContent;
  assert.equal(nodes.get('#account-name').textContent, '新角色');
  assert.match(message, /2026-11-01 至 2026-11-30 没有查到对局/);
  previous.resolve({ state: original, count: 1, window, limited: [] });
  await stale;
  assert.equal(nodes.get('#account-name').textContent, '新角色');
  assert.equal(nodes.get('#global-notice').textContent, message);
});

function node(tag) {
  const events = new Map();
  return {
    tag,
    children: [],
    dataset: {},
    classList: { add() {} },
    setAttribute() {},
    addEventListener(name, handler) { events.set(name, handler); },
    fire(name) { events.get(name)(); },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    querySelector(selector) {
      for (const child of this.children) {
        if (typeof child === 'string') continue;
        if (child.tag === selector || child.className?.split(' ').includes(selector.slice(1)) && selector.startsWith('.')) {
          return child;
        }
        const found = child.querySelector(selector);
        if (found) return found;
      }
      return null;
    },
  };
}
function renderedText(node) {
  if (typeof node === 'string') return node;
  return [node.textContent, ...node.children.map(renderedText)].filter(Boolean).join(' ');
}

test('图鉴支持按完整 ID 和名称搜索，更新失败时保留当前结果', async () => {
  const nodes = new Map();
  const items = [
    { itemId: '92001', name: '一盒火柴', grade: 1 },
    { itemId: '920011', name: '9V Battery', grade: 2 },
  ];
  const snapshot = { items, updatedAt: '2026-11-30 22:00:00', warning: null };
  const pending = Promise.withResolvers();
  const calls = [];
  const context = createContext({
    document: {
      querySelector(selector) {
        if (!nodes.has(selector)) nodes.set(selector, node(selector));
        return nodes.get(selector);
      },
      querySelectorAll: () => [],
      createElement: node,
    },
    window: {
      desk: {
        state: async () => ({ source: 'sample', today: '2026-11-30' }),
        catalog(refresh = false) {
          calls.push(refresh);
          return refresh ? pending.promise : Promise.resolve(snapshot);
        },
      },
    },
  });
  runInContext(readFileSync(join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8'), context);
  runInContext('activeView = "catalog";', context);
  await nextTurn();
  const page = nodes.get('#page');
  const search = page.querySelector('input');
  search.value = ' 92001 ';
  search.fire('input');
  assert.match(renderedText(page), /一盒火柴 92001 普通/);
  assert.doesNotMatch(renderedText(page), /Battery/);

  search.value = 'battery';
  search.fire('input');
  assert.match(renderedText(page), /9V Battery 920011 绿色/);
  assert.doesNotMatch(renderedText(page), /一盒火柴/);
  const refresh = page.querySelector('.button-primary');
  refresh.fire('click');
  assert.equal(refresh.disabled, true);
  assert.deepEqual(calls, [false, true]);

  pending.resolve({ ...snapshot, warning: '获取物品目录失败。' });
  await nextTurn();
  assert.equal(refresh.disabled, false);
  assert.equal(search.value, 'battery');
  assert.match(renderedText(page), /获取物品目录失败。/);
  assert.match(renderedText(page), /9V Battery 920011 绿色/);
  assert.doesNotMatch(renderedText(page), /一盒火柴/);
});

test('单局详情按分区逐格显示截图，官方与队友的数量和价格各出现一次', () => {
  const context = createContext({
    document: { querySelector: node, querySelectorAll: () => [], createElement: node, createTextNode: String },
    window: { desk: { state: () => new Promise(() => {}) } },
  });
  for (const file of ['app.js', 'loot-review.js']) runInContext(readFileSync(join(__dirname, '../src/renderer', file), 'utf8'), context);
  const slot = node('div'), item = { itemId: '37190300001', name: '.45 ACP FMJ', grade: 3 };
  const positions = ['pockets', 'pockets', 'pockets', 'safe'];
  context.paintDetail(slot, {
    match: { roomId: 'R', playerId: 'A', mode: 'sol', eventTime: '2026-12-02', gameResult: 0, kills: null, assists: null, duration: null },
    screenshotSlots: positions.map(section => ({ ...item, quantity: 60, section })),
    items: [{ ...item, playerId: 'A', quantity: 3, price: 200, lootSource: 'both' },
      { ...item, playerId: 'B', quantity: 7, price: 450 }, { itemId: '1', name: '仅截图', playerId: 'A', lootSource: 'screenshot' }],
  }, false, () => {});
  const content = slot.querySelector('.detail-body');
  const [screenshots, self, teammate] = content.children.filter(c => c.className === 'player-group');
  assert.deepEqual(screenshots.children.filter(c => c.tag === 'h5').map(c => c.textContent), ['口袋', '安全箱']);
  assert.deepEqual(screenshots.children.filter(c => c.className === 'table-wrap').map(c => c.querySelector('tbody').children.length), [3, 1]);
  assert.doesNotMatch(renderedText(screenshots), /价格/);
  assert.match(renderedText(self), /37190300001 3 蓝色 200/);
  assert.match(renderedText(teammate), /37190300001 7 蓝色 450/);
  assert.doesNotMatch(renderedText(self), /仅截图/);
});
