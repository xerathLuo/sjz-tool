const { contextBridge, ipcRenderer } = require('electron');

async function call(channel, ...args) {
  const result = await ipcRenderer.invoke(`desk:${channel}`, ...args);
  if (!result.ok) throw new Error(result.message);
  return result.value;
}

contextBridge.exposeInMainWorld('desk', {
  state: () => call('state'),
  setSource: (source) => call('setSource', source),
  openWeGame: () => call('openWeGame'),
  logoutWeGame: () => call('logoutWeGame'),
  sync: (range) => call('sync', range),
  list: (filters) => call('list', filters),
  detail: (roomId, refresh) => call('detail', roomId, refresh),
  recognizeLoot: (scope, bytes, mode, crop) => call('recognizeLoot', scope, bytes, mode, crop),
  saveLoot: (scope, changes, editing = false) => call('saveLoot', scope, changes, editing),
  report: (kind, period) => call('report', kind, period),
  catalog: (refresh = false) => call('catalog', refresh),
  passwords: (refresh) => call('passwords', refresh),
});
