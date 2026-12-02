const { join } = require('node:path');
const { Worker } = require('node:worker_threads');
const { DeskError } = require('./domain.cjs');
const { encodeIcon, MAX_BYTES } = require('./loot-icons.cjs');

function previewLoot(bytes, mode, items, overrides, crop) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_BYTES) throw new DeskError('请选择 32 MB 以内的 PNG 或 JPEG 图片。');
  if (!['auto', 'text', 'grid', 'icon'].includes(mode)) throw new DeskError('请选择有效的截图类型。');
  const file = join(__dirname, 'loot-worker.cjs').replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
  const worker = new Worker(file, { workerData: { bytes, mode, items, overrides, crop } });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new DeskError('图片识别超时，请缩小框选区域后重试。')), 100_000);
    worker.once('message', ({ rows, error }) => {
      if (error) reject(new DeskError('本机图片识别失败。' + error));
      else resolve(rows);
    });
    worker.once('error', err => reject(new DeskError('本机识别引擎出错。' + err.message)));
    worker.once('exit', code => reject(new DeskError('本机识别进程已结束（' + code + '）。')));
    worker.once('exit', () => clearTimeout(timer));
  }).finally(() => worker.terminate());
}

async function downloadIcon(spec, fetcher) {
  let reason = '';
  for (const url of new Set([spec.url, spec.fallback].filter(Boolean))) {
    try {
      const response = await fetcher(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(6500) });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const reader = response.body.getReader(), chunks = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > 5 * 1024 * 1024) { await reader.cancel(); throw new Error('图标超过 5 MB'); }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
      return encodeIcon(Buffer.concat(chunks, size), spec);
    } catch (error) { reason = error.message; }
  }
  throw new Error(reason);
}

async function updateIcons(items, previous, fetcher) {
  const overrides = {}, pending = [];
  for (const item of items) {
    const old = previous[item.itemId];
    if (old) overrides[item.itemId] = old;
    const spec = item.icon;
    if (spec && (!old || ['url', 'fallback', 'cols', 'rows', 'ammo'].some(k => old[k] !== spec[k]))) pending.push(item);
  }
  let next = 0, missed = 0, cause = '';
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
    while (next < pending.length) {
      const item = pending[next++];
      try { overrides[item.itemId] = await downloadIcon(item.icon, fetcher); }
      catch (error) { missed++; cause = error.message; }
    }
  }));
  return { overrides, warning: missed ? '图鉴已更新，' + missed + ' 个参考图标未能更新（' + cause + '）。可按名称补选。' : null };
}

module.exports = { previewLoot, updateIcons };
