const { readJson } = require('./bridge.cjs');
const { DeskError, id, integer, normalizeTime, shanghaiTime, text } = require('./domain.cjs');

const MAP_URL = 'https://jsonschema.qpic.cn/f17859b917badfa9a083ad92c9eca90b/558596903da9c0e12df38eee20dcfc36/map';
const OBJECT_URL = 'https://comm.ams.game.qq.com/ide/?instanceid=661959&sIdeFlow=xXpyy2&method=dfm%2Fobject.list';
const ITEM_GROUPS = [
  ['props', '道具'], ['gun', '枪械'], ['protect', '护具'], ['ammo', '弹药'], ['acc', '配件'],
  ['opProps', '干员道具'], ['dagger', '近战武器'], ['vehicle', '载具'], ['exchange', '兑换物品'],
  ['skin', '外观'], ['assets', '外观资产'], ['pendant', '挂饰'], ['operator', '干员'],
];
const PUBLIC_REQUEST = { credentials: 'omit' };

function indexCatalog(snapshot) {
  const updatedAt = normalizeTime(snapshot?.updatedAt);
  if (!updatedAt || !Array.isArray(snapshot.maps) || !snapshot.maps.length
    || !Array.isArray(snapshot.items) || !snapshot.items.length) {
    throw new DeskError('图鉴缺少有效的更新时间、地图或物品数据。');
  }
  const mapsById = new Map();
  for (const row of snapshot.maps) {
    const mapId = id(row?.mapId);
    const name = text(row?.name);
    if (!mapId || !name) throw new DeskError('WeGame 地图表中的条目缺少地图 ID 或名称。');
    mapsById.set(mapId, name);
  }
  const itemsById = new Map();
  for (const row of snapshot.items) {
    const itemId = id(row?.itemId);
    const name = text(row?.name);
    if (!itemId || !name) throw new DeskError('腾讯物品目录中的条目缺少物品 ID 或名称。');
    const grade = integer(row.grade);
    const existing = itemsById.get(itemId);
    if (existing && (existing.name !== name || existing.grade !== grade)) {
      throw new DeskError(`腾讯物品目录中的物品 ID ${itemId} 对应了不同资料。`);
    }
    const icon = iconSpec(row.icon);
    const item = { itemId, name, grade };
    if (icon) item.icon = icon;
    if (row.gun === true || existing?.gun) item.gun = true;
    const lootClass = row.lootClass || existing?.lootClass;
    if (typeof lootClass === 'string' && /^(?:acc|key|chest|bag|armor|ammo[\w.-]{0,28})$/.test(lootClass)) item.lootClass = lootClass;
    itemsById.set(itemId, item);
  }
  return {
    snapshot: {
      updatedAt,
      maps: Array.from(mapsById, ([mapId, name]) => ({ mapId, name })),
      items: [...itemsById.values()],
    },
    mapsById,
    itemsById,
  };
}

async function readMaps(fetcher) {
  const data = await readJson(MAP_URL, 'WeGame 地图表', fetcher, PUBLIC_REQUEST);
  if (!Array.isArray(data?.mapDetail) || !data.mapDetail.length) {
    throw new DeskError('WeGame 地图表没有返回可用的地图。');
  }
  return data.mapDetail.map((row) => ({ mapId: row?.id, name: row?.name }));
}

function iconSpec(raw) {
  const official = value => typeof value === 'string' && /^https:\/\/playerhub\.df\.qq\.com\/playerhub\/[\w./%-]+$/.test(value);
  if (!official(raw?.url)) return null;
  return { url: raw.url, fallback: official(raw.fallback) ? raw.fallback : raw.url,
    cols: Math.max(1, integer(raw.cols) ?? 1), rows: Math.max(1, integer(raw.rows) ?? 1),
    ...(raw.ammo === true ? { ammo: true } : {}) };
}

async function readItems(primary, label, fetcher) {
  const url = new URL(OBJECT_URL);
  url.searchParams.set('param', JSON.stringify({ primary }));
  const source = `腾讯物品目录（${label}）`;
  const response = await readJson(url.href, source, fetcher, PUBLIC_REQUEST);
  const result = response?.jData?.data;
  const list = result?.data?.list;
  if (integer(response?.ret) !== 0 || integer(response.iRet) !== 0 || integer(result?.code) !== 0
    || !Array.isArray(list) || (primary === 'props' && !list.length)) {
    throw new DeskError(`${source}没有返回可用的物品列表。`);
  }
  return list.map((row) => ({
    itemId: row?.objectID, name: row?.objectName, grade: row?.grade, gun: primary === 'gun',
    lootClass: primary === 'ammo' ? (row?.secondClass || 'ammo') : primary === 'acc' ? 'acc'
      : primary === 'protect' && ['chest', 'bag', 'armor'].includes(row?.secondClass) ? row.secondClass
      : primary === 'props' && row?.secondClass === 'key' ? 'key' : null,
    icon: { url: row?.prePic || row?.pic, fallback: row?.pic, cols: row?.width, rows: row?.length, ammo: primary === 'ammo' },
  }));
}

async function fetchCatalog(fetcher = fetch, now = () => new Date()) {
  const results = await Promise.allSettled([
    readMaps(fetcher),
    ...ITEM_GROUPS.map(([primary, label]) => readItems(primary, label, fetcher)),
  ]);
  const failure = results.find(({ status }) => status === 'rejected');
  if (failure) throw failure.reason;
  const [maps, ...groups] = results.map(({ value }) => value);
  return indexCatalog({ updatedAt: shanghaiTime(now()), maps, items: groups.flat() });
}

module.exports = { fetchCatalog, indexCatalog };
