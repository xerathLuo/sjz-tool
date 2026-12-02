const { fetchPasswords } = require('./bridge.cjs');
const { fetchCatalog, indexCatalog } = require('./catalog.cjs');
const { previewLoot, updateIcons } = require('./loot.cjs');
const { parseIconOverrides } = require('./loot-icons.cjs');
const {
  DeskError, dailySeries, id, listWindow, reportWindow, shanghaiTime, summarize,
} = require('./domain.cjs');
const { samplePasswords, seedSample } = require('./sample.cjs');

const CATALOG_KEY = 'catalogSnapshot';
const screenshotSections = new Set(['equipment', 'pockets', 'rig', 'backpack', 'safe', 'unassigned']);

class DeskService {
  constructor(liveStore, sampleStore, { wegame, isWeGameOpen = () => false, now = () => new Date(), fetcher = fetch } = {}) {
    this.liveStore = liveStore;
    this.sampleStore = sampleStore;
    this.now = now;
    this.fetcher = fetcher;
    this.wegame = wegame;
    this.isWeGameOpen = isWeGameOpen;
    this.signedOut = false;
    this.revision = 0;
    this.pendingSync = null;
    this.pendingDetails = new Map();
    this.pendingCatalogRefresh = null;
    this.catalogIndex = { snapshot: { maps: [], items: [], updatedAt: null }, mapsById: new Map(), itemsById: new Map() };
    this.catalogWarning = null;
    this.lootBusy = false;
    this.iconOverrides = {};
    const savedIcons = liveStore.preference('lootIconOverrides');
    if (savedIcons) {
      try {
        this.iconOverrides = parseIconOverrides(savedIcons);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        this.catalogWarning = '本机图标缓存无法读取，请点击「更新图鉴」重新下载参考图标。';
      }
    }
    const savedCatalog = liveStore.preference(CATALOG_KEY);
    if (savedCatalog !== undefined) {
      try {
        this.catalogIndex = indexCatalog(JSON.parse(savedCatalog));
      } catch (error) {
        if (!(error instanceof SyntaxError || error instanceof DeskError)) throw error;
        this.catalogWarning = '本机图鉴缓存无法读取，请点击「更新图鉴」重新下载。';
      }
    }
    seedSample(this.sampleStore, this.today());
  }

  today() {
    return shanghaiTime(this.now()).slice(0, 10);
  }

  state() {
    const source = this.liveStore.preference('source') === 'live' ? 'live' : 'sample';
    const store = source === 'live' ? this.liveStore : this.sampleStore;
    return {
      source,
      today: this.today(),
      account: source === 'live' && this.signedOut ? null : store.activeAccount(),
      wegameOpen: this.isWeGameOpen(),
    };
  }

  setSource(source) {
    if (source !== 'sample' && source !== 'live') throw new DeskError('请选择有效的数据来源。');
    if (source !== this.state().source) {
      this.liveStore.setPreference('source', source);
      this.revision += 1;
    }
    return this.state();
  }

  logoutWeGame() {
    this.signedOut = true;
    this.revision += 1;
    this.pendingSync = null;
    this.pendingDetails.clear();
    this.liveStore.setPreference('activePlayerId', '');
  }

  sync(range = 'recent') {
    const state = this.state();
    if (state.source !== 'live') throw new DeskError('请切换到 WeGame 战绩。');
    const window = listWindow(range, state.today);
    const revision = this.revision;
    if (this.pendingSync?.revision === revision) {
      if (this.pendingSync.range !== range) throw new DeskError('请等待当前范围同步完成后再试。');
      return this.pendingSync.promise;
    }

    const sync = this.wegame.records(window)
      .then(({ account, matches, items, limited }) => {
        if (revision !== this.revision) {
          throw new DeskError('数据来源已变化，本轮同步未写入。请重新同步。');
        }
        if (account) this.liveStore.saveMatches(account, matches, shanghaiTime(this.now()), items);
        else this.liveStore.setPreference('activePlayerId', '');
        this.signedOut = false;
        return { state: this.state(), count: matches.length, window, limited };
      })
      .finally(() => {
        if (this.pendingSync?.revision === revision) this.pendingSync = null;
      });
    this.pendingSync = { revision, range, promise: sync };
    return sync;
  }

  catalogMatch(match) {
    const mapName = this.catalogIndex.mapsById.get(match.mapId);
    return mapName ? { ...match, mapName } : match;
  }

  readMatches({ source, account }, window, mode) {
    if (source === 'sample') return this.sampleStore.listMatches(account?.playerId, window, mode);
    return this.liveStore.listMatches(account?.playerId, window, mode)
      .map((match) => this.catalogMatch(match));
  }

  list(filters) {
    const state = this.state();
    const mode = filters?.mode;
    if (!['all', 'sol', 'mp'].includes(mode)) throw new DeskError('请选择有效的作战模式。');
    const window = listWindow(filters?.range, state.today);
    const matches = this.readMatches(state, window, mode);
    return { matches, stats: summarize(matches), window };
  }

  catalogDetail(detail) {
    const enrich = item => {
      const entry = this.catalogIndex.itemsById.get(item.itemId);
      return entry ? { ...item, name: item.name ?? entry.name, grade: item.grade ?? entry.grade } : item;
    };
    return { ...detail, match: this.catalogMatch(detail.match), items: detail.items.map(enrich),
      screenshotSlots: detail.screenshotSlots.map(enrich) };
  }

  async detail(room, refresh) {
    const roomId = id(room);
    if (!roomId) throw new DeskError('对局 ID 无效。');
    const state = this.state();
    const store = state.source === 'live' ? this.liveStore : this.sampleStore;
    const playerId = state.account?.playerId;
    const cached = playerId ? store.readDetail(roomId, playerId) : null;
    if (!cached) throw new DeskError('当前角色没有这场对局，请先同步战绩。');
    const revision = this.revision;
    const lootScope = { roomId, playerId, source: state.source, revision };
    if (state.source === 'sample') return { ...cached, lootScope };
    if (refresh !== true) return { ...this.catalogDetail(cached), lootScope };
    const key = JSON.stringify([revision, playerId, roomId]);
    const pending = this.pendingDetails.get(key);
    if (pending) return pending;
    const isCurrent = () => revision === this.revision && this.liveStore.activeAccount()?.playerId === playerId;

    const request = this.wegame.detail(cached.match)
      .then((detail) => {
        if (!isCurrent()) {
          throw new DeskError('角色或连接已切换，请从当前战绩重新打开对局。');
        }
        store.saveDetail(roomId, playerId, detail, shanghaiTime(this.now()));
        return store.readDetail(roomId, playerId);
      })
      .catch((error) => {
        if (!isCurrent() || !(error instanceof DeskError)) throw error;
        return { ...store.readDetail(roomId, playerId), warning: error.message };
      })
      .then((detail) => ({ ...this.catalogDetail(detail), lootScope }))
      .finally(() => this.pendingDetails.delete(key));
    this.pendingDetails.set(key, request);
    return request;
  }

  report(kind, period) {
    const state = this.state();
    const window = reportWindow(kind, period, state.today);
    const matches = this.readMatches(state, window);
    return {
      window,
      matches,
      stats: summarize(matches),
      days: kind === 'weekly' ? dailySeries(matches, window, state.today) : [],
      lastSync: state.account?.syncedAt ?? null,
    };
  }

  lootStore(scope) {
    const state = this.state();
    const store = state.source === 'live' ? this.liveStore : this.sampleStore;
    if (!scope || scope.revision !== this.revision || scope.source !== state.source
      || !state.account || scope.playerId !== state.account.playerId || typeof scope.roomId !== 'string'
      || !store.getMatch(scope.roomId, scope.playerId)) throw new DeskError('角色或对局已切换，请重新打开单局明细。');
    return store;
  }

  async recognizeLoot(scope, bytes, mode, crop) {
    this.lootStore(scope);
    if (!this.catalogIndex.itemsById.size) throw new DeskError('请先在「物品图鉴」点击「更新图鉴」。');
    if (this.lootBusy) throw new DeskError('正在识别上一张图片，请稍后再试。');
    this.lootBusy = true;
    try {
      const rows = await previewLoot(bytes, mode, this.catalogIndex.snapshot.items, this.iconOverrides, crop);
      this.lootStore(scope);
      return rows;
    } finally { this.lootBusy = false; }
  }

  saveLoot(scope, rows, editing = false) {
    const store = this.lootStore(scope);
    if (!Array.isArray(rows) || rows.length > 400 || (!rows.length && editing !== true)) throw new DeskError('请选择要保存的物品。');
    const saved = editing === true
      ? new Map(store.readDetail(scope.roomId, scope.playerId).screenshotSlots.map(i => [i.itemId, i])) : new Map();
    const totals = new Map();
    const slots = rows.map(row => {
      const itemId = id(row?.itemId);
      if (!itemId) throw new DeskError('物品 ID 缺失，请核对清单。');
      const item = this.catalogIndex.itemsById.get(itemId) ?? saved.get(itemId);
      if (!item) throw new DeskError('图鉴中找不到物品 ID ' + itemId + '，请重新选择。');
      const { quantity, section = 'unassigned', box = null } = row;
      if (quantity !== null && (!Number.isSafeInteger(quantity) || quantity < 1)) throw new DeskError('数量须为正整数，看不清时可留空。');
      if (!screenshotSections.has(section)) throw new DeskError('请选择有效的物品分区。');
      if (box !== null && (!['x', 'y', 'w', 'h'].every(k => Number.isSafeInteger(box[k]))
        || box.x < 0 || box.y < 0 || box.w < 1 || box.h < 1 || box.x + box.w > 8192 || box.y + box.h > 8192)) {
        throw new DeskError('物品框位置无效，请重新识别。');
      }
      const previous = totals.get(itemId);
      const total = quantity === null || previous?.quantity === null ? null : (previous?.quantity ?? 0) + quantity;
      if (total !== null && !Number.isSafeInteger(total)) throw new DeskError('合计数量过大，请重新核对。');
      totals.set(itemId, { itemId, name: item.name, grade: item.grade, quantity: total });
      return { itemId, section, quantity, box };
    });
    store.replaceScreenshotSlots(scope.roomId, scope.playerId, slots, totals.values());
    return this.detail(scope.roomId, false);
  }

  async catalog(refresh = false) {
    let warning = this.catalogWarning;
    if (refresh === true) {
      this.pendingCatalogRefresh ??= fetchCatalog(this.fetcher, this.now)
        .then(async (catalog) => {
          const icons = await updateIcons(catalog.snapshot.items, this.iconOverrides, this.fetcher);
          try {
            this.liveStore.transaction(() => {
              this.liveStore.setPreference(CATALOG_KEY, JSON.stringify(catalog.snapshot));
              this.liveStore.setPreference('lootIconOverrides', JSON.stringify(icons.overrides));
            });
          } catch (error) {
            if (error.code !== 'ERR_SQLITE_ERROR') throw error;
            return `图鉴写入本机数据库失败（${error.errcode ?? error.code}）。`;
          }
          this.catalogIndex = catalog;
          this.iconOverrides = icons.overrides;
          this.catalogWarning = icons.warning;
          return icons.warning;
        })
        .catch((error) => {
          if (!(error instanceof DeskError)) throw error;
          return error.message;
        })
        .finally(() => { this.pendingCatalogRefresh = null; });
      warning = await this.pendingCatalogRefresh;
    }
    const { items, updatedAt } = this.catalogIndex.snapshot;
    return { items: items.map(({ itemId, name, grade }) => ({ itemId, name, grade })), updatedAt, warning };
  }

  async passwords(refresh) {
    let passwords = this.liveStore.readPasswords();
    let source = passwords ? 'cache' : 'empty';
    let warning = null;
    if (refresh === true) {
      try {
        const result = await fetchPasswords(this.fetcher);
        passwords = this.liveStore.readPasswords();
        if (!passwords || result.updatedAt >= passwords.updatedAt) {
          this.liveStore.savePasswords(result);
          passwords = result;
          source = 'online';
        } else {
          source = 'cache';
          warning = '在线结果早于上次记录，当前展示较新的缓存。';
        }
      } catch (error) {
        if (!(error instanceof DeskError)) throw error;
        passwords = this.liveStore.readPasswords();
        source = passwords ? 'cache' : 'empty';
        warning = error.message;
      }
    }

    const today = this.today();
    if (!passwords && this.state().source === 'sample') {
      return { ...samplePasswords(today), source: 'sample', warning, stale: false };
    }
    return {
      source,
      warning,
      updatedAt: passwords?.updatedAt ?? null,
      maps: passwords?.maps ?? [],
      stale: Boolean(passwords && passwords.updatedAt.slice(0, 10) !== today),
    };
  }
}

module.exports = { DeskService };
