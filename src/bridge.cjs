const { setTimeout: wait } = require('node:timers/promises');
const { DeskError, id, integer, normalizeDetail, normalizeMatch, normalizeTime, text } = require('./domain.cjs');

const WEGAME_ORIGIN = 'https://www.wegame.com.cn';
const WEGAME_PAGE = `${WEGAME_ORIGIN}/helper/df/score-detail/`;
const WEGAME_API = `${WEGAME_ORIGIN}/api/v1/wegame.pallas.dfm.DfmBattle`;
const WEGAME_STEPS = {
  GetRoleInfo: '角色核验',
  GetBattleList: '战绩列表',
  GetBattleDetail: '单局详情',
};
const WEGAME_MODES = {
  sol: { queue: 'sol', listKey: 'sols', detailKey: 'sol_players', label: '烽火地带' },
  mp: { queue: 'tdm', listKey: 'tdms', detailKey: 'tdm_players', label: '全面战场' },
};
const PAGE_SIZE = 20;
const MAX_PAGES = 50;
const PASSWORDS_URL = 'https://tmini.net/api/sjzmm?type=json';

async function readJson(url, serviceName, fetcher, options = {}, parse = (response) => response.json()) {
  let response;
  try {
    response = await fetcher(url, {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(6_000),
      ...options,
    });
  } catch (error) {
    if (error instanceof DeskError) throw error;
    const timeout = error.name === 'TimeoutError' || error.name === 'AbortError';
    throw new DeskError(timeout ? `${serviceName}响应超时。` : `无法连接${serviceName}。`);
  }
  if (!response.ok) throw new DeskError(`${serviceName}请求失败（HTTP ${response.status}）。`);

  try {
    return await parse(response);
  } catch (error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      throw new DeskError(`${serviceName}返回数据超时。`);
    }
    throw new DeskError(`${serviceName}未返回有效的 JSON。`);
  }
}

async function parseWeGameJson(response) {
  return JSON.parse(await response.text(), (_key, value, context) => {
    if (Number.isInteger(value) && !Number.isSafeInteger(value) && /^\d+$/.test(context.source)) {
      return context.source;
    }
    return value;
  });
}

function collections(row, roomId) {
  if (!Array.isArray(row.collections)) return [];
  return row.collections.map((item) => ({
    room_id: roomId,
    player_id: row.playerId,
    player_name: row.name,
    item_id: item?.id,
    item_name: item?.name,
    num: item?.num,
    grade: item?.grade,
    price: item?.price,
  }));
}

class WeGame {
  constructor(fetcher) {
    this.fetcher = fetcher;
    this.context = null;
    this.rooms = new Map();
  }

  updateContext(body) {
    const area = integer(body?.area);
    const accountType = integer(body?.account_type);
    if (area === null || area < 0 || accountType === null || accountType < 0) return;
    if (area === this.context?.area && accountType === this.context.account_type) return;
    this.context = { area, account_type: accountType };
    this.rooms.clear();
  }

  reset() {
    this.context = null;
    this.rooms.clear();
  }

  async post(action, context, fields = {}, modeLabel) {
    if (!context) throw new DeskError('请先打开 WeGame 战绩网页并完成扫码登录。');
    const step = `WeGame ${WEGAME_STEPS[action]}${modeLabel ? `（${modeLabel}）` : ''}`;
    const options = {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'trpc-caller': 'wegame.pallas.web.DfmBattle',
      },
      credentials: 'include',
      body: JSON.stringify({ from_src: 'df_web', ...context, ...fields }),
    };
    const read = async () => {
      if (this.context !== context) throw new DeskError('WeGame 登录已切换，请重新同步。');
      const data = await readJson(`${WEGAME_API}/${action}`, step, this.fetcher, options, parseWeGameJson);
      if (this.context !== context) throw new DeskError('WeGame 登录已切换，请重新同步。');
      return data;
    };
    let data = await read();
    if (integer(data?.result?.error_code) === 8000102) {
      await wait(1000);
      data = await read();
    }

    const errorCode = integer(data?.result?.error_code);
    if (errorCode === 8000120) throw new DeskError(`${step}失败，登录已过期。请在官方页面重新扫码。`);
    if (errorCode === 8000102) throw new DeskError(`${step}超时（8000102）。请稍后重试。`);
    if (errorCode) throw new DeskError(`${step}失败（${errorCode}）。`);
    if (!data || typeof data !== 'object' || Array.isArray(data) || (data.result?.error_code != null && errorCode === null)) {
      throw new DeskError(`${step}返回了无法识别的数据。`);
    }
    return data;
  }

  async role(context) {
    const data = await this.post('GetRoleInfo', context);
    const role = data.role_info ?? data.data?.role_info ?? data.data?.data ?? data.data;
    const openid = id(role?.openid ?? role?.OpenId);
    if (!openid) throw new DeskError('WeGame 暂未返回角色信息。请确认已登录且已选择游戏角色。');
    const area = integer(role.area) ?? context.area;
    if (area < 0) throw new DeskError('WeGame 角色核验返回了无效的区服。');
    return { openid, area, playerId: id(role.playerId ?? role.player_id), playerName: text(role.name) };
  }

  async confirmRole(context, role, playerId) {
    const current = await this.role(context);
    if (current.openid !== role.openid || current.area !== role.area
      || (playerId && current.playerId && current.playerId !== playerId)) {
      throw new DeskError('同步期间切换了角色，本轮战绩还未写入。请重新同步。');
    }
  }

  async records({ start, end }) {
    const context = this.context;
    const role = await this.role(context);
    let playerId = role.playerId;
    const matches = [];
    const items = [];
    const rooms = new Map();
    const limited = [];

    for (const [mode, { queue, listKey, label }] of Object.entries(WEGAME_MODES)) {
      let after = null;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const data = await this.post('GetBattleList', context, {
          openid: role.openid, area: role.area, size: PAGE_SIZE, queue, after, filters: [],
        }, label);
        const rows = data[listKey] ?? data.data?.[listKey] ?? data.data?.data?.data ?? data.data?.data ?? data.data;
        if (rows === undefined && integer(data.result?.error_code) === 0 && Object.keys(data).length === 1) break;
        if (!Array.isArray(rows)) throw new DeskError('WeGame 返回的战绩列表格式有变化。');
        if (rows.length === 0) break;

        let oldest = null;
        for (const row of rows) {
          const rowPlayer = id(row?.playerId);
          if (!rowPlayer || (row.vopenid != null && id(row.vopenid) !== role.openid) || (playerId && rowPlayer !== playerId)) {
            throw new DeskError('WeGame 的当前角色已变化，本次同步没有写入。请重新同步。');
          }
          playerId = rowPlayer;
          const match = normalizeMatch({
            room_id: row.roomId,
            player_id: rowPlayer,
            event_time: row.dtEventTime ?? row.startTime,
            queue: mode,
            map_id: row.mapId,
            map_name: row.mapName,
            game_result: row.gameResult,
            gained_price: row.gainedPrice,
            profit_loss: row.ProfitLoss,
            kill_cnt: row.killCnt,
            assist_cnt: row.assistCnt,
            duration_s: row.gameTime,
          }, playerId);
          oldest = oldest === null || match.eventTime < oldest ? match.eventTime : oldest;
          if (match.eventTime < start || match.eventTime >= end) continue;
          if (rooms.has(match.roomId)) throw new DeskError('WeGame 的战绩分页发生变化，请稍后重新同步。');
          rooms.set(match.roomId, { playerId, startTime: text(row.startTime) ?? '' });
          matches.push(match);
          items.push(...normalizeDetail({
            self: { room_id: match.roomId, player_id: playerId },
            items: collections(row, match.roomId),
          }, match.roomId, playerId).items);
        }

        if (oldest < start) break;
        const cursor = text(rows.at(-1).dtEventTime ?? rows.at(-1).startTime);
        if (!cursor || cursor === after) throw new DeskError('WeGame 的战绩分页发生变化，请稍后重新同步。');
        if (page === MAX_PAGES - 1) {
          limited.push({ mode, pages: MAX_PAGES, oldestAt: oldest });
          break;
        }
        after = cursor;
      }
    }
    await this.confirmRole(context, role, playerId);
    const cachedRoom = this.rooms.values().next().value;
    if (cachedRoom && cachedRoom.playerId !== playerId) this.rooms.clear();
    for (const [roomId, room] of rooms) this.rooms.set(roomId, room);
    const account = playerId ? { playerId, playerName: role.playerName } : null;
    return { account, matches, items, limited };
  }

  async detail({ roomId, playerId, mode }) {
    const context = this.context;
    const role = await this.role(context);
    const room = this.rooms.get(roomId);
    if ((role.playerId && role.playerId !== playerId) || (room && room.playerId !== playerId)) {
      throw new DeskError('WeGame 已切换角色。请同步当前角色后再刷新明细。');
    }
    if (mode !== 'sol' && mode !== 'mp') throw new DeskError('这场对局尚未记录游戏模式。请先同步战绩。');
    const { queue, detailKey, label } = WEGAME_MODES[mode];
    const data = await this.post('GetBattleDetail', context, {
      roomId, openid: role.openid, area: role.area, queue, start_time: room?.startTime ?? '',
    }, label);
    const battle = data.battle_detail;
    if (id(battle?.roomId ?? battle?.room_id ?? roomId) !== roomId) {
      throw new DeskError('WeGame 返回的对局 ID 与当前选择不一致。');
    }
    const players = battle?.[detailKey];
    if (!Array.isArray(players)) throw new DeskError('WeGame 暂未返回这场对局的物品明细。');
    const self = players.find((row) => id(row?.playerId) === playerId
      && (row.vopenid == null || id(row.vopenid) === role.openid));
    if (!self) throw new DeskError('这场对局的角色与当前 WeGame 登录不一致。请重新同步。');
    const detail = normalizeDetail({
      self: { room_id: roomId, player_id: playerId },
      items: players.flatMap((row) => (row ? collections(row, roomId) : [])),
    }, roomId, playerId);
    await this.confirmRole(context, role, playerId);
    return detail;
  }
}

async function fetchPasswords(fetcher = fetch) {
  const payload = await readJson(PASSWORDS_URL, '每日密码服务', fetcher);
  const data = payload?.data;
  const updatedAt = normalizeTime(data?.last_updated);
  if (payload?.status !== 'success' || !updatedAt || !Array.isArray(data.passwords)) {
    throw new DeskError('每日密码服务返回的数据暂不可用。');
  }

  const maps = new Map();
  for (const row of data.passwords) {
    const name = text(row?.map_name);
    const code = typeof row?.password === 'number'
      ? String(row.password).padStart(4, '0')
      : text(row?.password, 12);
    if (!name || !/^\d{4,8}$/.test(code ?? '')) continue;

    maps.set(name, { name, code, location: text(row.location_info, 280) });
  }
  if (maps.size === 0) throw new DeskError('每日密码服务没有返回可展示的地图密码。');
  return { updatedAt, maps: [...maps.values()] };
}

module.exports = { WeGame, WEGAME_API, WEGAME_ORIGIN, WEGAME_PAGE, WEGAME_STEPS, fetchPasswords, readJson };
