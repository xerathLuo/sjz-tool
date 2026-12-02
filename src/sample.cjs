const { shiftDay } = require('./domain.cjs');

const PLAYER_ID = 'demo-01';
const TEAMMATE_ID = 'demo-02';
const MAPS = ['航天基地', '零号大坝', '巴克什', '潮汐监狱', '长弓溪谷', '临界点'];
const LOOT = [
  { itemId: 'demo-501', name: '战术数据终端', grade: 6, price: 731_480 },
  { itemId: 'demo-502', name: '加密存储模块', grade: 5, price: 216_750 },
  { itemId: 'demo-503', name: '精密冷却组件', grade: 4, price: 86_400 },
  { itemId: 'demo-504', name: '野战医疗包', grade: 3, price: 17_500 },
];

function seedSample(store, today) {
  const sampleMatches = [
    { days: 0, time: '21:42:16', map: 0, result: 0, carry: 1_784_260, profit: 1_126_380, kills: 5, duration: 1_468 },
    { days: 0, time: '20:58:40', map: 1, result: 0, carry: 614_320, profit: 288_900, kills: 3, duration: 1_192 },
    { days: 0, time: '19:31:02', map: 2, result: 1, carry: 72_800, profit: -218_540, kills: 1, duration: 524 },
    { days: 0, time: '18:46:31', map: 4, result: 0, carry: 321_580, profit: 0, kills: 4, duration: 938 },
    { days: 1, time: '22:08:51', map: 3, result: 0, carry: 1_207_850, profit: 829_240, kills: 8, duration: 1_673 },
    { days: 1, time: '20:56:26', map: 0, result: 2, carry: 0, profit: -306_430, kills: 1, duration: 1_810 },
    { days: 1, time: '18:42:33', map: 5, mode: 'mp', result: null, carry: null, profit: null, kills: 21, duration: 1_040 },
    { days: 2, time: '23:05:10', map: 2, result: 0, carry: 982_610, profit: 645_290, kills: 6, duration: 1_338 },
    { days: 3, time: '19:30:04', map: 4, result: 0, carry: 480_750, profit: 290_560, kills: 2, duration: 1_098 },
    { days: 5, time: '22:02:03', map: 1, result: 3, carry: null, profit: null, kills: 0, duration: 312 },
    { days: 7, time: '21:32:55', map: 0, result: 0, carry: 1_127_300, profit: 704_190, kills: 7, duration: 1_422 },
    { days: 8, time: '20:54:08', map: 3, result: 0, carry: 536_920, profit: 378_140, kills: 3, duration: 1_076 },
  ].map((row, index) => ({
    roomId: String(981326784530219710n - BigInt(index)),
    playerId: PLAYER_ID,
    eventTime: `${shiftDay(today, -row.days)} ${row.time}`,
    mode: row.mode ?? 'sol',
    mapId: String(row.map + 1),
    mapName: MAPS[row.map],
    gameResult: row.result,
    carryOut: row.carry,
    profit: row.profit,
    kills: row.kills,
    assists: index % 4,
    duration: row.duration,
  }));

  store.saveMatches({ playerId: PLAYER_ID, playerName: '示例干员' }, sampleMatches, `${today} 22:00:00`);
  for (const [index, match] of sampleMatches.entries()) {
    const items = match.gameResult === 0 && match.mode === 'sol'
      ? [
        ...LOOT.slice(index === 0 ? 0 : 1).map((item, itemIndex) => ({
          ...item, roomId: match.roomId, playerId: PLAYER_ID,
          ownerName: '示例干员', quantity: itemIndex + 1,
        })),
        ...LOOT.slice(2).map((item) => ({
          ...item, roomId: match.roomId, playerId: TEAMMATE_ID,
          ownerName: '示例队友', quantity: 1,
        })),
      ]
      : [];
    store.saveDetail(match.roomId, PLAYER_ID, { items, unassignedCount: 0, invalidCount: 0 }, match.eventTime);
  }
}

function samplePasswords(today) {
  return {
    updatedAt: `${today} 09:00:00`,
    maps: [
      { name: '零号大坝', code: '0123', location: null },
      { name: '长弓溪谷', code: '2468', location: null },
      { name: '巴克什', code: '1357', location: null },
      { name: '航天基地', code: '4321', location: null },
      { name: '潮汐监狱', code: '6789', location: null },
    ],
  };
}

module.exports = { samplePasswords, seedSample };
