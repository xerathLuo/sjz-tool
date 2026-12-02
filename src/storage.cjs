const { DatabaseSync } = require('node:sqlite');

const MATCH_FIELDS = `
  room_id AS roomId, player_id AS playerId, event_time AS eventTime,
  mode, map_id AS mapId, map_name AS mapName, game_result AS gameResult,
  carry_out AS carryOut, profit, kills, assists, duration
`;

class DeskStorage {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS preferences (
        name TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS accounts (
        player_id TEXT PRIMARY KEY,
        player_name TEXT,
        synced_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS matches (
        room_id TEXT NOT NULL,
        player_id TEXT NOT NULL,
        event_time TEXT NOT NULL,
        mode TEXT,
        map_id TEXT,
        map_name TEXT,
        game_result INTEGER,
        carry_out INTEGER,
        profit INTEGER,
        kills INTEGER,
        assists INTEGER,
        duration INTEGER,
        PRIMARY KEY (room_id, player_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS matches_by_player_time ON matches(player_id, event_time);
      CREATE TABLE IF NOT EXISTS items (
        room_id TEXT NOT NULL,
        player_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        name TEXT,
        owner_name TEXT,
        quantity INTEGER,
        grade INTEGER,
        price INTEGER,
        PRIMARY KEY (room_id, player_id, item_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS detail_checks (
        room_id TEXT NOT NULL,
        player_id TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        has_items INTEGER NOT NULL,
        unassigned_count INTEGER NOT NULL,
        invalid_count INTEGER NOT NULL,
        PRIMARY KEY (room_id, player_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS screenshot_items (
        room_id TEXT NOT NULL,
        player_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        name TEXT NOT NULL,
        grade INTEGER,
        quantity INTEGER CHECK (quantity IS NULL OR quantity > 0),
        PRIMARY KEY (room_id, player_id, item_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS screenshot_slots (
        room_id TEXT NOT NULL,
        player_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        section TEXT NOT NULL,
        item_id TEXT NOT NULL,
        quantity INTEGER CHECK (quantity IS NULL OR quantity > 0),
        x INTEGER, y INTEGER, w INTEGER, h INTEGER,
        PRIMARY KEY (room_id, player_id, ordinal)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS password_cache (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        updated_at TEXT NOT NULL,
        maps_json TEXT NOT NULL
      ) STRICT;
    `);
  }

  transaction(write) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      write();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  preference(name) {
    return this.db.prepare('SELECT value FROM preferences WHERE name = ?').get(name)?.value;
  }

  setPreference(name, value) {
    this.db.prepare(`
      INSERT INTO preferences (name, value) VALUES (?, ?)
      ON CONFLICT (name) DO UPDATE SET value = excluded.value
    `).run(name, value);
  }

  activeAccount() {
    const playerId = this.preference('activePlayerId');
    if (!playerId) return null;
    return this.db.prepare(`
      SELECT player_id AS playerId, player_name AS playerName, synced_at AS syncedAt
      FROM accounts WHERE player_id = ?
    `).get(playerId) ?? null;
  }

  saveMatches(account, matches, syncedAt, items = []) {
    const upsert = this.db.prepare(`
      INSERT INTO matches (
        room_id, player_id, event_time, mode, map_id, map_name,
        game_result, carry_out, profit, kills, assists, duration
      ) VALUES (
        :roomId, :playerId, :eventTime, :mode, :mapId, :mapName,
        :gameResult, :carryOut, :profit, :kills, :assists, :duration
      )
      ON CONFLICT (room_id, player_id) DO UPDATE SET
        event_time = excluded.event_time,
        mode = coalesce(excluded.mode, matches.mode),
        map_id = coalesce(excluded.map_id, matches.map_id),
        map_name = coalesce(excluded.map_name, matches.map_name),
        game_result = coalesce(excluded.game_result, matches.game_result),
        carry_out = coalesce(excluded.carry_out, matches.carry_out),
        profit = coalesce(excluded.profit, matches.profit),
        kills = coalesce(excluded.kills, matches.kills),
        assists = coalesce(excluded.assists, matches.assists),
        duration = coalesce(excluded.duration, matches.duration)
    `);
    const upsertItem = this.prepareItemUpsert();
    this.transaction(() => {
      for (const match of matches) upsert.run(match);
      for (const item of items) upsertItem.run(item);
      this.db.prepare(`
        INSERT INTO accounts (player_id, player_name, synced_at) VALUES (?, ?, ?)
        ON CONFLICT (player_id) DO UPDATE SET
          player_name = coalesce(excluded.player_name, accounts.player_name),
          synced_at = excluded.synced_at
      `).run(account.playerId, account.playerName, syncedAt);
      this.setPreference('activePlayerId', account.playerId);
    });
  }

  listMatches(playerId, { start, end }, mode = 'all') {
    if (!playerId) return [];
    return this.db.prepare(`
      SELECT ${MATCH_FIELDS} FROM matches
      WHERE player_id = ? AND event_time >= ? AND event_time < ? AND (? = 'all' OR mode = ?)
      ORDER BY event_time DESC, room_id DESC
    `).all(playerId, start, end, mode, mode);
  }

  getMatch(roomId, playerId) {
    return this.db.prepare(`
      SELECT ${MATCH_FIELDS} FROM matches WHERE room_id = ? AND player_id = ?
    `).get(roomId, playerId) ?? null;
  }

  prepareItemUpsert() {
    return this.db.prepare(`
      INSERT INTO items (room_id, player_id, item_id, name, owner_name, quantity, grade, price)
      VALUES (:roomId, :playerId, :itemId, :name, :ownerName, :quantity, :grade, :price)
      ON CONFLICT (room_id, player_id, item_id) DO UPDATE SET
        name = coalesce(excluded.name, items.name),
        owner_name = coalesce(excluded.owner_name, items.owner_name),
        quantity = coalesce(excluded.quantity, items.quantity),
        grade = coalesce(excluded.grade, items.grade),
        price = coalesce(excluded.price, items.price)
    `);
  }

  saveDetail(roomId, playerId, detail, checkedAt) {
    const { items, unassignedCount, invalidCount } = detail;
    const upsert = this.prepareItemUpsert();
    this.transaction(() => {
      for (const item of items) upsert.run(item);
      this.db.prepare(`
        INSERT INTO detail_checks (room_id, player_id, checked_at, has_items, unassigned_count, invalid_count)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (room_id, player_id) DO UPDATE SET
          checked_at = excluded.checked_at,
          has_items = excluded.has_items,
          unassigned_count = excluded.unassigned_count,
          invalid_count = excluded.invalid_count
      `).run(roomId, playerId, checkedAt, Number(items.length > 0), unassignedCount, invalidCount);
    });
  }

  readDetail(roomId, playerId) {
    const match = this.getMatch(roomId, playerId);
    if (!match) return null;
    const items = this.db.prepare(`
      SELECT room_id AS roomId, player_id AS playerId, item_id AS itemId,
        name, owner_name AS ownerName, quantity, grade, price
      FROM items WHERE room_id = ?
      ORDER BY (player_id = ?) DESC, player_id, price DESC, item_id
    `).all(roomId, playerId);
    const confirmed = this.db.prepare(`
      SELECT item_id AS itemId, name, grade, quantity FROM screenshot_items
      WHERE room_id = ? AND player_id = ? ORDER BY item_id
    `).all(roomId, playerId);
    const slots = this.db.prepare(`
      SELECT s.item_id AS itemId, i.name, i.grade, s.section, s.quantity, s.x, s.y, s.w, s.h
      FROM screenshot_slots s JOIN screenshot_items i USING (room_id, player_id, item_id)
      WHERE s.room_id = ? AND s.player_id = ? ORDER BY s.ordinal
    `).all(roomId, playerId);
    const screenshotSlots = slots.length
      ? slots.map(({ x, y, w, h, ...row }) => ({ ...row, box: x === null ? null : { x, y, w, h } }))
      : confirmed.map(row => ({ ...row, section: 'unassigned', box: null }));
    const own = new Map(items.filter(i => i.playerId === playerId).map(i => [i.itemId, i]));
    for (const row of confirmed) {
      const official = own.get(row.itemId);
      if (official) {
        official.lootSource = 'both';
        official.screenshotQuantity = row.quantity;
        official.name ??= row.name;
        official.grade ??= row.grade;
      } else {
        items.push({ ...row, roomId, playerId, price: null, ownerName: null,
          lootSource: 'screenshot', screenshotQuantity: row.quantity });
      }
    }
    const check = this.db.prepare(`
      SELECT checked_at AS checkedAt, has_items AS hasItems,
        unassigned_count AS unassignedCount, invalid_count AS invalidCount
      FROM detail_checks WHERE room_id = ? AND player_id = ?
    `).get(roomId, playerId) ?? null;
    const ordered = [...items.filter(i => i.playerId === playerId), ...items.filter(i => i.playerId !== playerId)];
    return { match, items: ordered, screenshotSlots, check };
  }

  replaceScreenshotSlots(roomId, playerId, slots, totals) {
    const saveItem = this.db.prepare(`
      INSERT INTO screenshot_items (room_id, player_id, item_id, name, grade, quantity)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const saveSlot = this.db.prepare(`
      INSERT INTO screenshot_slots (room_id, player_id, ordinal, section, item_id, quantity, x, y, w, h)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.transaction(() => {
      this.db.prepare('DELETE FROM screenshot_slots WHERE room_id = ? AND player_id = ?').run(roomId, playerId);
      this.db.prepare('DELETE FROM screenshot_items WHERE room_id = ? AND player_id = ?').run(roomId, playerId);
      for (const i of totals) saveItem.run(roomId, playerId, i.itemId, i.name, i.grade, i.quantity);
      for (const [ordinal, { section, itemId, quantity, box }] of slots.entries()) {
        saveSlot.run(roomId, playerId, ordinal, section, itemId, quantity,
          box?.x ?? null, box?.y ?? null, box?.w ?? null, box?.h ?? null);
      }
    });
  }

  savePasswords({ updatedAt, maps }) {
    this.db.prepare(`
      INSERT INTO password_cache (singleton, updated_at, maps_json) VALUES (1, ?, ?)
      ON CONFLICT (singleton) DO UPDATE SET
        updated_at = excluded.updated_at, maps_json = excluded.maps_json
    `).run(updatedAt, JSON.stringify(maps));
  }

  readPasswords() {
    const cached = this.db.prepare('SELECT updated_at, maps_json FROM password_cache WHERE singleton = 1').get();
    return cached ? { updatedAt: cached.updated_at, maps: JSON.parse(cached.maps_json) } : null;
  }
}

module.exports = { DeskStorage };
