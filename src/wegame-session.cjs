const { BrowserWindow, session } = require('electron');
const { addAbortListener } = require('node:events');
const { WeGame, WEGAME_API, WEGAME_ORIGIN, WEGAME_PAGE, WEGAME_STEPS } = require('./bridge.cjs');
const { DeskError } = require('./domain.cjs');

const roleURL = WEGAME_API + '/GetRoleInfo';
const readURLs = new Set(Object.keys(WEGAME_STEPS).map((step) => `${WEGAME_API}/${step}`));

function isWeGameNavigation(url) {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return protocol === 'https:' && (hostname === 'wegame.com.cn' || hostname.endsWith('.wegame.com.cn')
    || hostname === 'qq.com' || hostname.endsWith('.qq.com'));
}

async function readFromPage(origin, path, options) {
  if (location.origin !== origin) return null;
  const response = await fetch(path, { ...options, mode: 'same-origin', signal: AbortSignal.timeout(6_000) });
  return { status: response.status, body: await response.text() };
}

class WeGameSession {
  constructor() {
    this.current = null;
    this.nextPartition = 0;
    this.client = new WeGame((url, options) => this.fetch(url, options));
  }

  get isOpen() {
    return this.current !== null;
  }

  trackWindow(window, current) {
    current.windows.set(window.webContents.id, window);
    const { webContents } = window;
    const id = webContents.id;
    window.once('closed', () => current.windows.delete(id));
    webContents.on('will-navigate', (event) => {
      if (!isWeGameNavigation(event.url)) event.preventDefault();
    });
    webContents.on('will-redirect', (event) => {
      if (event.isMainFrame && !isWeGameNavigation(event.url)) event.preventDefault();
    });
    webContents.setWindowOpenHandler(({ url }) => (
      this.current === current && (url === 'about:blank' || isWeGameNavigation(url))
        ? { action: 'allow', overrideBrowserWindowOptions: { webPreferences: current.preferences } }
        : { action: 'deny' }
    ));
    webContents.on('did-create-window', (popup) => {
      if (this.current === current) this.trackWindow(popup, current);
      else popup.destroy();
    });
  }

  async open(parent) {
    if (this.current) {
      this.current.window.show();
      this.current.window.focus();
      return;
    }

    const partition = `xts-wegame-${++this.nextPartition}`;
    const browser = session.fromPartition(partition);
    browser.setPermissionCheckHandler(() => false);
    browser.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));

    const preferences = { partition, contextIsolation: true, sandbox: true, nodeIntegration: false };
    const window = new BrowserWindow({
      title: 'WeGame 战绩授权',
      parent,
      width: 1080,
      height: 800,
      autoHideMenuBar: true,
      webPreferences: preferences,
    });
    const current = { browser, preferences, window, windows: new Map() };
    this.current = current;
    this.trackWindow(window, current);
    // Keep the authorized page available when the user dismisses the window.
    window.on('close', (event) => {
      event.preventDefault();
      window.hide();
    });
    browser.webRequest.onBeforeRequest({ urls: [roleURL] }, (request, respond) => {
      try {
        const bytes = request.uploadData?.[0]?.bytes;
        const ownedContents = request.webContentsId == null || current.windows.has(request.webContentsId);
        if (this.current === current && request.method === 'POST' && ownedContents
          && request.initiatorOrigin === WEGAME_ORIGIN && bytes?.length <= 4096) {
          this.client.updateContext(JSON.parse(bytes.toString('utf8')));
        }
      } catch (error) {
        if (!(error instanceof SyntaxError)) console.error('[XTS Desk] Invalid WeGame role request');
      } finally {
        respond({});
      }
    });

    try {
      await window.loadURL(WEGAME_PAGE);
    } catch (error) {
      if (this.current !== current) throw new DeskError('本次 WeGame 登录已退出。');
      if (error.code !== 'ERR_ABORTED') {
        this.close();
        throw new DeskError('无法打开 WeGame 官方战绩网页，请检查网络后重试。');
      }
    }
  }

  close() {
    const current = this.current;
    this.current = null;
    this.client.reset();
    if (!current) return null;
    current.browser.webRequest.onBeforeRequest(null);
    for (const window of current.windows.values()) {
      if (!window.isDestroyed()) window.destroy();
    }
    return current.browser;
  }

  async logout() {
    const browser = this.close();
    if (!browser) return;
    try {
      await browser.closeAllConnections();
      await browser.clearStorageData();
    } catch (_error) {
      throw new DeskError('已退出 WeGame，但旧网页登录数据未能全部清理。下次登录会使用新的会话。');
    }
  }

  async fetch(url, { method, headers, credentials, redirect, body, signal }) {
    if (method !== 'POST' || !readURLs.has(url)) throw new DeskError('WeGame 请求地址无效。');
    const current = this.current;
    if (!current) throw new DeskError('请先打开 WeGame 战绩网页并完成扫码登录。');
    const contents = current.window.webContents;
    const pageURL = URL.parse(contents.getURL());
    if (contents.isLoadingMainFrame() || pageURL?.origin !== WEGAME_ORIGIN) {
      throw new DeskError('请完成扫码并回到 WeGame 官方战绩页后重试。');
    }
    const args = [WEGAME_ORIGIN, new URL(url).pathname, { method, headers, credentials, redirect, body }];
    const code = `(${readFromPage.toString()})(...${JSON.stringify(args)})`;
    const request = contents.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
    let abort;
    const deadline = new Promise((_resolve, reject) => {
      abort = addAbortListener(signal, () => reject(signal.reason));
    });
    let result;
    try {
      result = await Promise.race([request, deadline]);
    } finally {
      abort[Symbol.dispose]();
    }
    if (this.current !== current) throw new DeskError('WeGame 登录已切换，请重新同步。');
    if (!result) throw new DeskError('请回到 WeGame 官方战绩页后重试。');
    return new Response(result.body || null, { status: result.status });
  }
}

module.exports = { WeGameSession };
