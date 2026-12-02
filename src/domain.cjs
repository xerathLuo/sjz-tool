const DAY_MS = 86_400_000;
const dateTimeFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

class DeskError extends Error {}

function text(value, maxLength = 120) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) || null : null;
}

function id(value) {
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value !== 'string') return null;
  const candidate = value.trim();
  return candidate.length > 0 && candidate.length <= 128 ? candidate : null;
}

function integer(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value !== 'string' || !/^-?\d+$/.test(value.trim())) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

function shanghaiTime(date) {
  const parts = Object.fromEntries(
    dateTimeFormat.formatToParts(date).map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

function isDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const date = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
}

function normalizeTime(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(
    /^(\d{4}-\d{2}-\d{2})[ T]((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})?$/,
  );
  if (!match || !isDay(match[1])) return null;
  const [, day, time, fraction = '', offset = '+08:00'] = match;
  const date = new Date(`${day}T${time}${fraction}${offset}`);
  return Number.isFinite(date.getTime()) ? shanghaiTime(date) : null;
}

function shiftDay(day, days) {
  const start = Date.parse(`${day}T00:00:00Z`);
  return new Date(start + days * DAY_MS).toISOString().slice(0, 10);
}

function recentWindow(today, days = 14) {
  return { start: shiftDay(today, 1 - days), end: shiftDay(today, 1) };
}

function listWindow(range, today) {
  if (range === 'recent') return recentWindow(today);
  if (range === 'recent30') return recentWindow(today, 30);
  if (range === 'recent90') return recentWindow(today, 90);
  if (range === 'today') return { start: today, end: shiftDay(today, 1) };
  if (range === 'yesterday') return { start: shiftDay(today, -1), end: today };
  throw new DeskError('请选择有效的战绩日期范围。');
}

function reportWindow(kind, period, today) {
  if (kind === 'daily' && isDay(period) && period <= today) {
    return { start: period, end: shiftDay(period, 1) };
  }
  if (kind === 'weekly' && (period === 'current' || period === 'previous')) {
    const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
    const monday = shiftDay(today, -((weekday + 6) % 7));
    const start = period === 'previous' ? shiftDay(monday, -7) : monday;
    return { start, end: shiftDay(start, 7) };
  }
  throw new DeskError('请选择有效的统计日期。');
}

function normalizeMatch(row, playerId) {
  if (id(row?.player_id) !== playerId) {
    throw new DeskError('战绩的玩家与当前角色不一致。请重新同步。');
  }
  const roomId = id(row.room_id);
  const eventTime = normalizeTime(row.event_time);
  if (!roomId || !eventTime) {
    throw new DeskError('战绩缺少有效的对局 ID 或结算时间。');
  }
  return {
    roomId,
    playerId,
    eventTime,
    mode: ['sol', 'mp'].includes(row.queue) ? row.queue : null,
    mapId: id(row.map_id),
    mapName: text(row.map_name),
    gameResult: integer(row.game_result),
    carryOut: integer(row.gained_price),
    profit: integer(row.profit_loss),
    kills: integer(row.kill_cnt),
    assists: integer(row.assist_cnt),
    duration: integer(row.duration_s),
  };
}

function normalizeDetail(payload, roomId, playerId) {
  if (!payload || !Array.isArray(payload.items)) {
    throw new DeskError('物品明细格式有变化。');
  }

  const sourceMatch = payload.self;
  if (
    (sourceMatch && (id(sourceMatch.player_id) !== playerId || id(sourceMatch.room_id) !== roomId))
    || (!sourceMatch && payload.items.length > 0)
  ) {
    throw new DeskError('明细中的对局或玩家与当前选择不一致。请重新同步。');
  }

  const items = [];
  let unassignedCount = 0;
  let invalidCount = 0;
  for (const row of payload.items) {
    if (!row || id(row.room_id) !== roomId) {
      invalidCount += 1;
      continue;
    }
    const ownerId = id(row.player_id);
    if (!ownerId) {
      unassignedCount += 1;
      continue;
    }
    const itemId = id(row.item_id);
    if (!itemId) {
      invalidCount += 1;
      continue;
    }
    items.push({
      roomId,
      playerId: ownerId,
      itemId,
      name: text(row.item_name),
      ownerName: text(row.player_name),
      quantity: integer(row.num),
      grade: integer(row.grade),
      price: integer(row.price),
    });
  }
  return { items, unassignedCount, invalidCount };
}

function summarize(matches) {
  let successCount = 0;
  let extractionCount = 0;
  let carryOutTotal = null;
  let profitTotal = null;
  for (const match of matches) {
    if (match.mode !== 'sol') continue;
    if ([0, 1, 2, 3].includes(match.gameResult)) extractionCount += 1;
    if (match.gameResult === 0) successCount += 1;
    if (match.carryOut !== null) carryOutTotal = (carryOutTotal ?? 0) + match.carryOut;
    if (match.profit !== null) profitTotal = (profitTotal ?? 0) + match.profit;
  }
  return { matchCount: matches.length, successCount, extractionCount, carryOutTotal, profitTotal };
}

function dailySeries(matches, window, today) {
  const byDay = new Map();
  for (const match of matches) {
    const day = match.eventTime.slice(0, 10);
    const rows = byDay.get(day) ?? [];
    rows.push(match);
    byDay.set(day, rows);
  }

  const days = [];
  for (let day = window.start; day < window.end && day <= today; day = shiftDay(day, 1)) {
    days.push({ day, ...summarize(byDay.get(day) ?? []) });
  }
  return days;
}

module.exports = {
  DeskError,
  dailySeries,
  id,
  integer,
  listWindow,
  normalizeDetail,
  normalizeMatch,
  normalizeTime,
  recentWindow,
  reportWindow,
  shanghaiTime,
  shiftDay,
  summarize,
  text,
};
