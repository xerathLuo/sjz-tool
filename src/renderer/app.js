'use strict';

const api = window.desk;
const page = document.querySelector('#page');
const notice = document.querySelector('#global-notice');
const status = document.querySelector('#connection-status');
const syncButton = document.querySelector('#sync-button');
const wegameButton = document.querySelector('#wegame-button');
const logoutButton = document.querySelector('#wegame-logout');
const navItems = [...document.querySelectorAll('[data-view]')];
const sourceItems = [...document.querySelectorAll('[data-source]')];
const number = new Intl.NumberFormat('zh-CN');
const modes = { sol: '烽火地带', mp: '全面战场' };
const outcomes = [
  ['撤离成功', 'success'],
  ['撤离失败', 'failure'],
  ['行动超时', 'other'],
  ['中途退出', 'other'],
];
const qualityNames = ['', '普通', '绿色', '蓝色', '紫色', '金色', '红色'];
const catalogPageSize = 50;
const filters = { range: 'recent', mode: 'all' };
let deskState;
let activeView = 'matches';
let dailyDate;
let weeklyPeriod = 'current';
let selectedRoom;
let pageVersion = 0;
let detailVersion = 0;
let catalogQuery = '';
let activeCatalogRefresh = null;
let activeSync = null;
let pendingLogin = null;
let loggingOut = false;
let syncFailed = false;

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function button(label, className, action) {
  const node = element('button', className, label);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function showNotice(message = '', error = false) {
  notice.textContent = message;
  notice.dataset.error = String(error);
  notice.hidden = !message;
}

function money(value, signed = false) {
  if (typeof value !== 'number') return '—';
  return signed && value > 0 ? `+${number.format(value)}` : number.format(value);
}

function amount(value, signed = false) {
  let color = typeof value === 'number' ? '' : ' empty-value';
  if (signed && value > 0) color = ' positive';
  if (signed && value < 0) color = ' negative';
  return element('span', `number${color}`, money(value, signed));
}

function outcome(match) {
  const [label, tone] = match.mode === 'sol'
    ? outcomes[match.gameResult] ?? ['待确认', '']
    : ['—', ''];
  return element('span', `badge ${tone}`, label);
}

function dateRange(window) {
  const last = new Date(`${window.end}T00:00:00Z`);
  last.setUTCDate(last.getUTCDate() - 1);
  const end = last.toISOString().slice(0, 10);
  return window.start === end ? end : `${window.start} 至 ${end}`;
}

function updateToolbar() {
  if (!deskState) return;
  const isSample = deskState.source === 'sample';
  const { account, wegameOpen } = deskState;
  status.textContent = isSample ? '演示数据'
    : loggingOut ? '正在退出'
      : activeSync ? '正在同步'
      : syncFailed ? '同步失败'
        : account ? '本机缓存' : wegameOpen ? '等待同步' : '等待登录';
  status.dataset.tone = isSample ? 'sample' : syncFailed ? 'warning' : account ? 'live' : 'idle';
  document.querySelector('#topbar-date').textContent = `${deskState.today} · 北京时间`;
  const accountName = account?.playerName ?? (account ? '当前角色' : '暂无本机角色');
  document.querySelector('#account-name').textContent = accountName;
  document.querySelector('#account-name').title = accountName;
  document.querySelector('#account-mark').textContent = accountName[0];
  document.querySelector('#account-source').textContent = isSample ? '内置样例' : 'WeGame';
  for (const item of sourceItems) {
    item.setAttribute('aria-pressed', String(item.dataset.source === deskState.source));
    item.disabled = loggingOut;
  }
  syncButton.textContent = isSample ? '连接 WeGame' : activeSync ? '同步中…' : '同步战绩';
  syncButton.disabled = loggingOut || Boolean(activeSync);
  wegameButton.hidden = isSample;
  wegameButton.disabled = loggingOut || Boolean(pendingLogin);
  logoutButton.hidden = !wegameOpen;
  logoutButton.disabled = loggingOut;
}

function updateState(state) {
  if (deskState && (deskState.source !== state.source || deskState.account?.playerId !== state.account?.playerId)) {
    selectedRoom = null;
    document.querySelector('dialog.loot-review')?.close?.();
  }
  if (!dailyDate || dailyDate === deskState?.today || dailyDate > state.today) dailyDate = state.today;
  deskState = state;
  updateToolbar();
}

function pageHead(title, subtitle, controls = []) {
  const head = element('div', 'page-head');
  const heading = element('div');
  heading.append(element('h1', '', title), element('p', 'page-subtitle', subtitle));
  head.append(heading);
  if (controls.length) {
    const actions = element('div', 'controls');
    actions.append(...controls);
    head.append(actions);
  }
  return head;
}

function selectControl(label, options, current, action) {
  const select = element('select', 'control');
  select.setAttribute('aria-label', label);
  for (const [value, name] of options) {
    const option = element('option', '', name);
    option.value = value;
    select.append(option);
  }
  select.value = current;
  select.addEventListener('change', () => action(select.value));
  return select;
}

function metrics(stats) {
  const rate = stats.extractionCount
    ? `${Math.round(100 * stats.successCount / stats.extractionCount)}%`
    : '—';
  const values = [
    ['对局数', number.format(stats.matchCount), '场', ''],
    ['撤离率', rate, stats.extractionCount ? `${stats.successCount} / ${stats.extractionCount} 场烽火` : '暂无烽火对局', ''],
    ['带出总值', money(stats.carryOutTotal), '哈夫币', ''],
    ['净收益', money(stats.profitTotal, true), '哈夫币', stats.profitTotal > 0 ? 'positive' : stats.profitTotal < 0 ? 'negative' : ''],
  ];
  const grid = element('div', 'metrics');
  for (const [index, [label, value, foot, color]] of values.entries()) {
    const card = element('div', index === 3 ? 'metric highlight' : 'metric');
    card.append(
      element('div', 'metric-label', label),
      element('div', `metric-value ${color}`, value),
      element('small', 'metric-foot', foot),
    );
    grid.append(card);
  }
  return grid;
}

function panel(title, right) {
  const card = element('section', 'panel');
  const head = element('div', 'panel-head');
  head.append(element('h2', '', title));
  if (right) head.append(right);
  card.append(head);
  return card;
}

function dataTable(headers, rightAligned = []) {
  const wrap = element('div', 'table-wrap');
  const table = element('table', 'data-table');
  const head = element('thead');
  const headerRow = element('tr');
  headers.forEach((label, index) => {
    const cell = element('th', rightAligned.includes(index) ? 'numeric' : '', label);
    cell.scope = 'col';
    headerRow.append(cell);
  });
  head.append(headerRow);
  const body = element('tbody');
  table.append(head, body);
  wrap.append(table);

  function add(cells) {
    const row = element('tr');
    cells.forEach((value, index) => {
      const cell = element('td', rightAligned.includes(index) ? 'numeric' : '');
      cell.append(value);
      row.append(cell);
    });
    body.append(row);
    return row;
  }

  return { wrap, add };
}

function matchesPanel(matches, onSelect) {
  const card = panel('对局记录', element('span', 'panel-meta', `${matches.length} 场`));
  if (matches.length === 0) {
    const message = deskState.account || deskState.wegameOpen
      ? '当前范围暂无已同步对局。'
      : '打开 WeGame 官方页面扫码登录，然后点击「同步战绩」。';
    card.append(element('p', 'empty-state', message));
    return card;
  }

  const table = dataTable(['结算时间', '地图 / 模式', '撤离结果', '带出价值', '净收益'], [3, 4]);
  for (const match of matches) {
    const date = element('div');
    date.append(
      element('span', 'match-time', match.eventTime.slice(11, 16)),
      element('span', 'match-mode', match.eventTime.slice(0, 10)),
    );
    const map = element('div');
    const mapName = match.mapName ?? (match.mapId ? `地图 ${match.mapId}` : '未知地图');
    const mapLabel = onSelect ? element('button', 'match-link', mapName) : element('strong', '', mapName);
    if (onSelect) {
      mapLabel.type = 'button';
      mapLabel.setAttribute('aria-label', `查看 ${mapName} ${match.eventTime} 的单局明细`);
    }
    map.append(mapLabel, element('span', 'match-mode', modes[match.mode] ?? '其他模式'));
    const row = table.add([date, map, outcome(match), amount(match.carryOut), amount(match.profit, true)]);
    if (onSelect) {
      row.dataset.roomId = match.roomId;
      row.className = 'match-row';
      row.addEventListener('click', () => onSelect(match.roomId, true));
    }
  }
  card.append(table.wrap);
  return card;
}

function qualityTag(grade) {
  const label = qualityNames[grade] || (grade == null ? '—' : `${grade} 级`);
  const quality = element('span', 'quality', label);
  quality.dataset.grade = grade ?? '';
  return quality;
}

function itemGroup(items, currentPlayer) {
  const { playerId, ownerName } = items[0];
  const group = element('div', 'player-group');
  const title = element('h4', 'player-label');
  const role = playerId === currentPlayer ? '本人' : '队员';
  title.append(document.createTextNode(ownerName ? `${role} · ${ownerName}` : role), element('span', 'player-id', playerId));
  group.append(title);
  group.append(lootItemTable(items, true));
  return group;
}

function lootItemTable(items, prices) {
  const table = prices ? dataTable(['物品 / ID', '数量', '品质', '价格'], [1, 3]) : dataTable(['物品 / ID', '数量', '品质'], [1]);
  table.wrap.classList.add('loot-table');
  for (const item of items) {
    const name = element('div');
    const label = element('span', 'loot-item-name', item.name ?? '未命名物品');
    const itemId = element('span', 'loot-id', item.itemId);
    label.title = label.textContent;
    itemId.title = item.itemId;
    name.append(label, itemId);
    const cells = [name, money(item.quantity), qualityTag(item.grade)];
    if (prices) cells.push(amount(item.price));
    table.add(cells);
  }
  return table.wrap;
}

function paintDetail(slot, detail, loading, refresh) {
  const { check, items, match, warning, screenshotSlots = [] } = detail;
  const actions = element('div', 'controls');
  if (refresh) {
    const reload = button('刷新明细', 'button button-secondary', refresh);
    reload.disabled = loading;
    actions.append(reload);
  }
  const edit = editing => openLootReview(detail, editing, () => selectMatch(slot, match.roomId, pageVersion, false));
  if (match.mode === 'sol') {
    actions.append(button('从截图识别', 'button button-primary', () => edit(false)));
    if (screenshotSlots.length) actions.append(button('修改截图补录', 'button button-secondary', () => edit(true)));
  }
  const card = panel('单局明细', actions);
  const content = element('div', 'detail-body');
  const title = element('div', 'detail-title');
  title.append(element('h3', '', match.mapName ?? (match.mapId ? `地图 ${match.mapId}` : '对局')), outcome(match));
  content.append(title, element('p', 'detail-id', `对局 ID ${match.roomId}`));
  const values = element('div', 'detail-metrics');
  for (const [label, value, signed] of [['带出价值', match.carryOut, false], ['净收益', match.profit, true]]) {
    const tile = element('div', 'detail-metric');
    const price = element('strong', '', '');
    price.append(amount(value, signed));
    tile.append(element('span', '', label), price);
    values.append(tile);
  }
  content.append(values);
  const combat = [
    match.kills === null ? null : `击杀 ${number.format(match.kills)}`,
    match.assists === null ? null : `助攻 ${number.format(match.assists)}`,
    match.duration === null ? null : `用时 ${Math.floor(match.duration / 60)} 分 ${match.duration % 60} 秒`,
  ].filter(Boolean);
  if (combat.length) content.append(element('p', 'detail-note', combat.join(' · ')));

  if (warning) content.append(element('p', 'inline-warning', warning));
  if (loading) content.append(element('p', 'detail-note', '正在读取 WeGame 单局明细…'));
  if (check && !loading) content.append(element('p', 'detail-note', `上次读取 ${check.checkedAt}`));
  if (check?.unassignedCount) content.append(element('p', 'inline-warning', `有 ${check.unassignedCount} 条物品归属未知。`));
  if (check?.invalidCount) content.append(element('p', 'inline-warning', `有 ${check.invalidCount} 条物品缺少有效的对局或物品 ID。`));
  if (!loading && items.length === 0) {
    const message = refresh ? 'WeGame 暂未返回这场对局的带出物品。' : '这场示例未记录带出物品。';
    content.append(element('p', 'detail-note', message));
  } else if (!loading && check && !check.hasItems) {
    content.append(element('p', 'detail-note', '本次未收到新的物品明细，以下为已有记录。'));
  }

  if (screenshotSlots.length) {
    const group = element('section', 'player-group');
    group.append(element('h4', 'player-label', '本人 · 截图补录'));
    for (const [code, title] of lootSections) {
      const members = screenshotSlots.filter(s => s.section === code);
      if (members.length) group.append(element('h5', 'loot-section-title', title), lootItemTable(members, false));
    }
    content.append(group);
  }
  const officialItems = items.filter(i => i.lootSource !== 'screenshot');
  if (refresh && officialItems.length) content.append(element('p', 'detail-note', 'WeGame 已返回的带出物品'));
  const byPlayer = new Map();
  for (const item of officialItems) {
    const group = byPlayer.get(item.playerId) ?? [];
    group.push(item);
    byPlayer.set(item.playerId, group);
  }
  for (const entries of byPlayer.values()) content.append(itemGroup(entries, match.playerId));
  card.append(content);
  slot.replaceChildren(card);
}

async function selectMatch(slot, roomId, version, userAction) {
  if (pageVersion !== version) return;
  const pick = ++detailVersion;
  const isCurrent = () => pageVersion === version && detailVersion === pick;
  const live = deskState.source === 'live';
  selectedRoom = roomId;
  for (const row of page.querySelectorAll('[data-room-id]')) {
    row.classList.toggle('selected', row.dataset.roomId === roomId);
  }
  const refresh = live ? () => selectMatch(slot, roomId, version, true) : null;
  try {
    const cached = await api.detail(roomId, false);
    if (!isCurrent()) return;
    paintDetail(slot, cached, live && userAction, refresh);
    if (userAction && window.innerWidth <= 1210) slot.scrollIntoView({ block: 'nearest' });
    if (live && userAction) {
      const latest = await api.detail(roomId, true);
      if (isCurrent()) paintDetail(slot, latest, false, refresh);
    }
  } catch (error) {
    if (!isCurrent()) return;
    const card = panel('单局明细');
    card.append(element('p', 'empty-state', error.message));
    slot.replaceChildren(card);
  }
}

function drawMatches(data, version) {
  const { matches, stats, window } = data;
  const ranges = [
    ['recent', '最近 14 天'], ['recent30', '最近 30 天'], ['recent90', '最近 90 天'],
    ['today', '今天'], ['yesterday', '昨天'],
  ];
  const modeOptions = [['all', '全部模式'], ['sol', '烽火地带'], ['mp', '全面战场']];
  const sourceTime = deskState.source === 'live' && deskState.account ? ` · 同步于 ${deskState.account.syncedAt}` : '';
  const head = pageHead('战绩', `${dateRange(window)}${sourceTime}`, [
    selectControl('战绩日期', ranges, filters.range, (value) => { filters.range = value; renderPage(); }),
    selectControl('作战模式', modeOptions, filters.mode, (value) => { filters.mode = value; renderPage(); }),
  ]);
  const grid = element('div', 'match-grid');
  const detailSlot = element('div');
  const placeholder = panel('单局明细');
  placeholder.append(element('p', 'empty-state', '选择一场对局查看物品和带出信息。'));
  detailSlot.append(placeholder);
  grid.append(matchesPanel(matches, (id, clicked) => selectMatch(detailSlot, id, version, clicked)), detailSlot);
  page.replaceChildren(head, metrics(stats), grid);

  const chosen = matches.find((match) => match.roomId === selectedRoom)
    ?? (deskState.source === 'sample' ? matches[0] : null);
  if (chosen) selectMatch(detailSlot, chosen.roomId, version, false);
  else selectedRoom = null;
}

function weekTable(days) {
  const card = panel('每日汇总');
  const table = dataTable(['日期', '对局数', '撤离成功 / 烽火', '带出总值', '净收益'], [2, 3, 4]);
  const maximum = Math.max(1, ...days.map((day) => day.matchCount));
  for (const day of days) {
    const count = element('span', 'series-count');
    const bar = element('progress');
    bar.max = maximum;
    bar.value = day.matchCount;
    bar.setAttribute('aria-hidden', 'true');
    count.append(bar, String(day.matchCount));
    table.add([
      day.day,
      count,
      day.extractionCount ? `${day.successCount} / ${day.extractionCount}` : '—',
      amount(day.carryOutTotal),
      amount(day.profitTotal, true),
    ]);
  }
  card.append(table.wrap);
  return card;
}

function drawReport(report, kind) {
  const daily = kind === 'daily';
  const control = daily ? element('input', 'control') : selectControl(
    '周报周期', [['current', '本周'], ['previous', '上周']], weeklyPeriod,
    (value) => { weeklyPeriod = value; renderPage(); },
  );
  if (daily) {
    control.type = 'date';
    control.value = dailyDate;
    control.max = deskState.today;
    control.setAttribute('aria-label', '日报日期');
    control.addEventListener('change', () => {
      if (control.value) {
        dailyDate = control.value;
        renderPage();
      }
    });
  }
  const source = deskState.source === 'sample' ? '演示数据' : '按本机已同步对局统计';
  const head = pageHead(daily ? '日报' : '周报', `${dateRange(report.window)} · ${source}`, [control]);
  const card = daily ? matchesPanel(report.matches) : weekTable(report.days);
  page.replaceChildren(head, metrics(report.stats), card);
  if (report.lastSync && deskState.source === 'live') {
    page.append(element('p', 'report-foot', `最后同步 ${report.lastSync}（北京时间）`));
  }
}

function drawCatalog(data, version, pendingRefresh) {
  let catalog = data;
  let currentPage = 1;
  const refresh = button('更新图鉴', 'button button-primary', () => {
    activeCatalogRefresh ??= api.catalog(true).finally(() => { activeCatalogRefresh = null; });
    followRefresh(activeCatalogRefresh);
  });
  const head = pageHead('物品图鉴', '', [refresh]);
  const subtitle = head.querySelector('.page-subtitle');
  const warning = element('p', 'notice inline-warning');
  warning.setAttribute('role', 'status');

  const card = element('section', 'panel');
  const toolbar = element('div', 'panel-head catalog-toolbar');
  const search = element('input', 'control');
  search.type = 'search';
  search.placeholder = '物品名称或完整 ID';
  search.setAttribute('aria-label', '按物品名称或完整 ID 搜索');
  search.value = catalogQuery;
  search.addEventListener('input', () => {
    catalogQuery = search.value;
    currentPage = 1;
    drawRows();
  });
  const count = element('span', 'panel-meta');
  toolbar.append(search, count);
  const rows = element('div');
  const pager = element('div', 'controls catalog-pagination');
  const previous = button('上一页', 'button button-secondary', () => {
    currentPage -= 1;
    drawRows();
  });
  const next = button('下一页', 'button button-secondary', () => {
    currentPage += 1;
    drawRows();
  });
  const pageNumber = element('span', 'panel-meta');
  pager.append(previous, pageNumber, next);
  card.append(toolbar, rows, pager);

  function drawRows() {
    const keyword = catalogQuery.trim();
    const exact = keyword && catalog.items.find(({ itemId }) => itemId === keyword);
    const nameQuery = keyword.toLowerCase();
    const results = exact ? [exact] : catalog.items.filter(({ name }) => name.toLowerCase().includes(nameQuery));
    const pages = Math.max(1, Math.ceil(results.length / catalogPageSize));
    currentPage = Math.min(currentPage, pages);
    count.textContent = `${number.format(results.length)} 件物品`;
    pager.hidden = pages === 1;
    previous.disabled = currentPage === 1;
    next.disabled = currentPage === pages;
    pageNumber.textContent = `${currentPage} / ${pages} 页`;
    if (results.length === 0) {
      const message = catalog.items.length ? '没有找到匹配的物品。' : '请点击「更新图鉴」下载物品和地图数据。';
      rows.replaceChildren(element('p', 'empty-state', message));
      return;
    }
    const table = dataTable(['物品名称', '物品 ID', '品质']);
    const start = (currentPage - 1) * catalogPageSize;
    for (const item of results.slice(start, start + catalogPageSize)) {
      table.add([item.name, item.itemId, qualityTag(item.grade)]);
    }
    rows.replaceChildren(table.wrap);
  }

  function showWarning(message) {
    warning.textContent = message ?? '';
    warning.hidden = !message;
  }

  function showCatalog() {
    subtitle.textContent = catalog.updatedAt ? `更新于 ${catalog.updatedAt}（北京时间）` : '尚未下载图鉴';
    showWarning(catalog.warning);
    drawRows();
  }

  async function followRefresh(request) {
    refresh.disabled = true;
    refresh.textContent = '更新中…';
    try {
      const updated = await request;
      if (version !== pageVersion) return;
      catalog = updated;
      showCatalog();
    } catch (error) {
      if (version === pageVersion) showWarning(error.message);
    } finally {
      if (version === pageVersion) {
        refresh.textContent = '更新图鉴';
        refresh.disabled = false;
      }
    }
  }

  page.replaceChildren(head, warning, card);
  showCatalog();
  const request = activeCatalogRefresh ?? pendingRefresh;
  if (request) followRefresh(request);
}

function drawPasswords(data) {
  const source = data.source === 'sample' ? '演示数据'
    : data.stale ? '历史数据'
      : data.source === 'online' ? '在线数据'
        : data.source === 'cache' ? '本机缓存' : '暂无数据';
  const refresh = button('刷新在线密码', 'button button-primary', () => {
    refresh.disabled = true;
    refresh.textContent = '读取中…';
    renderPage(true);
  });
  const date = data.updatedAt ? ` · 源更新时间 ${data.updatedAt}` : '';
  const head = pageHead('每日密码', `${source}${date}`, [refresh]);
  page.replaceChildren(head);
  if (data.warning) page.append(element('p', 'notice inline-warning', data.warning));

  if (data.maps.length === 0) {
    const card = panel('地图密码');
    card.append(element('p', 'empty-state', '点击「刷新在线密码」获取当天的地图密码。'));
    page.append(card);
    return;
  }

  const cards = element('div', 'password-grid');
  for (const map of data.maps) {
    const card = element('section', 'panel password-card');
    card.append(element('h2', '', map.name), element('strong', 'password-code', map.code));
    if (map.location) card.append(element('p', 'password-location', map.location));
    cards.append(card);
  }
  page.append(cards);
}

async function renderPage(refreshPasswords = false) {
  if (!deskState) return;
  const version = ++pageVersion;
  for (const nav of navItems) {
    const active = nav.dataset.view === activeView;
    nav.classList.toggle('active', active);
    if (active) nav.setAttribute('aria-current', 'page');
    else nav.removeAttribute('aria-current');
  }

  try {
    if (activeView === 'matches') {
      const data = await api.list(filters);
      if (version === pageVersion) drawMatches(data, version);
    } else if (activeView === 'catalog') {
      const pendingRefresh = activeCatalogRefresh;
      const data = await api.catalog();
      if (version === pageVersion) drawCatalog(data, version, pendingRefresh);
    } else if (activeView === 'passwords') {
      const data = await api.passwords(refreshPasswords);
      if (version === pageVersion) drawPasswords(data);
    } else {
      const kind = activeView;
      const period = kind === 'daily' ? dailyDate : weeklyPeriod;
      const report = await api.report(kind, period);
      if (version === pageVersion) drawReport(report, kind);
    }
  } catch (error) {
    if (version === pageVersion) page.replaceChildren(element('p', 'empty-state', error.message));
  }
}

async function changeSource(source) {
  if (!deskState || loggingOut || source === deskState.source) return;
  const state = await api.setSource(source);
  if (loggingOut) return;
  activeSync = null;
  syncFailed = false;
  showNotice();
  updateState(state);
  await renderPage();
}

async function openWeGame() {
  if (loggingOut || pendingLogin) return;
  const login = {};
  pendingLogin = login;
  updateToolbar();
  try {
    await changeSource('live');
    if (pendingLogin !== login) return;
    const state = await api.openWeGame();
    if (pendingLogin !== login) return;
    updateState(state);
    showNotice('请在 WeGame 窗口扫码。登录后回到战绩台，点击「同步战绩」。');
  } catch (error) {
    if (pendingLogin === login) showNotice(error.message, true);
  } finally {
    if (pendingLogin === login) {
      pendingLogin = null;
      updateToolbar();
    }
  }
}

async function logoutWeGame() {
  if (!deskState?.wegameOpen || loggingOut) return;
  loggingOut = true;
  pendingLogin = null;
  activeSync = null;
  syncFailed = false;
  showNotice();
  const account = deskState.source === 'live' ? null : deskState.account;
  updateState({ ...deskState, account, wegameOpen: false });
  if (deskState.source === 'live' && activeView !== 'passwords' && activeView !== 'catalog') {
    pageVersion += 1;
    page.replaceChildren(element('p', 'empty-state', '正在退出 WeGame…'));
  }
  try {
    updateState(await api.logoutWeGame());
    showNotice('已退出 WeGame。点击「登录 WeGame」重新扫码。');
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    loggingOut = false;
    updateToolbar();
    await renderPage();
  }
}

for (const item of navItems) {
  item.addEventListener('click', () => {
    activeView = item.dataset.view;
    renderPage();
  });
}
for (const item of sourceItems) {
  item.addEventListener('click', () => {
    changeSource(item.dataset.source).catch((error) => showNotice(error.message, true));
  });
}

wegameButton.addEventListener('click', openWeGame);
logoutButton.addEventListener('click', logoutWeGame);

async function syncWeGame() {
  if (!deskState || activeSync || loggingOut) return;
  if (deskState.source === 'sample') {
    await openWeGame();
    return;
  }

  const sync = {};
  activeSync = sync;
  syncFailed = false;
  showNotice();
  updateToolbar();
  try {
    const { state, count, window, limited } = await api.sync(filters.range);
    if (activeSync !== sync || deskState.source !== 'live') return;
    updateState(state);
    const result = count ? `${dateRange(window)} 已同步 ${count} 场战绩。` : `${dateRange(window)} 没有查到对局。`;
    const limits = limited.map(({ mode, pages, oldestAt }) => (
      `${modes[mode]}已达 ${pages} 页，本次最早查到 ${oldestAt.slice(0, 10)}。`
    ));
    showNotice([result, ...limits].join(' '));
    await renderPage();
  } catch (error) {
    if (activeSync === sync && deskState.source === 'live') {
      syncFailed = true;
      showNotice(error.message, true);
    }
  } finally {
    if (activeSync === sync) {
      activeSync = null;
      updateToolbar();
    }
  }
}

syncButton.addEventListener('click', syncWeGame);

async function start() {
  updateState(await api.state());
  await renderPage();
}

start().catch((error) => {
  showNotice(`桌面数据加载失败。${error.message}`, true);
  page.replaceChildren();
});
