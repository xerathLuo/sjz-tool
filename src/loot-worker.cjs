const { parentPort, workerData } = require('node:worker_threads');
const { recognize } = require('./loot-vision.cjs');

const { bytes, mode, items, overrides, crop } = workerData;
recognize(bytes, mode, items, overrides, crop)
  .then(rows => parentPort.postMessage({ rows }))
  .catch(error => parentPort.postMessage({ error: String(error.message || error).slice(0, 220) }));
