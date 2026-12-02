const { app, BrowserWindow, ipcMain } = require('electron');
const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { DeskError } = require('./domain.cjs');
const { DeskService } = require('./service.cjs');
const { DeskStorage } = require('./storage.cjs');
const { WeGameSession } = require('./wegame-session.cjs');

const rendererPath = join(__dirname, 'renderer', 'index.html');
const rendererURL = pathToFileURL(rendererPath).href;
let mainWindow;
const wegameSession = new WeGameSession();
let liveStore;
let sampleStore;

function createWindow() {
  mainWindow = new BrowserWindow({
    title: '三角洲战绩台',
    width: 1440,
    height: 960,
    minWidth: 900,
    minHeight: 620,
    autoHideMenuBar: true,
    backgroundColor: '#131718',
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.on('closed', () => {
    mainWindow = null;
    wegameSession.close();
  });
  return mainWindow.loadFile(rendererPath);
}

function registerHandlers(service) {
  const handlers = {
    state: () => service.state(),
    setSource: (source) => service.setSource(source),
    openWeGame: async () => {
      await wegameSession.open(mainWindow);
      return service.state();
    },
    logoutWeGame: async () => {
      const cleanup = wegameSession.logout();
      try {
        service.logoutWeGame();
      } finally {
        await cleanup;
      }
      return service.state();
    },
    sync: (range) => service.sync(range),
    list: (filters) => service.list(filters),
    detail: (roomId, refresh) => service.detail(roomId, refresh),
    recognizeLoot: (scope, bytes, mode, crop) => service.recognizeLoot(scope, bytes, mode, crop),
    saveLoot: (scope, changes, editing) => service.saveLoot(scope, changes, editing),
    report: (kind, period) => service.report(kind, period),
    catalog: (refresh) => service.catalog(refresh),
    passwords: (refresh) => service.passwords(refresh),
  };

  for (const [channel, run] of Object.entries(handlers)) {
    ipcMain.handle(`desk:${channel}`, async (event, ...args) => {
      if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame?.url !== rendererURL) {
        return { ok: false, message: '该窗口无权访问桌面端数据。' };
      }
      try {
        return { ok: true, value: await run(...args) };
      } catch (error) {
        if (error instanceof DeskError) return { ok: false, message: error.message };
        console.error(`[XTS Desk] ${channel}: ${error.code ?? error.name ?? 'unknown'}`);
        return { ok: false, message: '本地操作失败。请检查应用数据目录和系统权限后重试。' };
      }
    });
  }
}

app.whenReady().then(async () => {
  const dataRoot = app.getPath('userData');
  mkdirSync(dataRoot, { recursive: true });
  liveStore = new DeskStorage(join(dataRoot, 'desk.sqlite'));
  sampleStore = new DeskStorage(':memory:');
  registerHandlers(new DeskService(liveStore, sampleStore, {
    wegame: wegameSession.client,
    isWeGameOpen: () => wegameSession.isOpen,
  }));
  await createWindow();
}).catch((error) => {
  console.error(`[XTS Desk] startup: ${error.code ?? error.name ?? 'unknown'}`);
  app.exit(1);
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => wegameSession.close());
app.on('will-quit', () => {
  sampleStore?.close();
  liveStore?.close();
});
