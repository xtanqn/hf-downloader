/*
 * HF 下载器 · 主进程
 *
 * 启动顺序不能错：
 *   1) paths.js 先跑 —— 它要 app.setPath('userData')，必须在 whenReady 之前
 *   2) 建窗口
 *   3) 注册 IPC
 */
'use strict';

const path = require('path');
const fs = require('fs');

// 必须先 require：里面有 app.setPath('userData')，有时序要求
const { CODE_ROOT, APP_ROOT, DATA_DIR, LOG_DIR } = require('./paths');

const { app, BrowserWindow, Menu, dialog, shell, session, crashReporter } = require('electron');

/*
 * 启动性能参数（必须在 app.whenReady 之前设置）
 *
 * 背景：本机 QQ 电脑管家的实时防护会对 exe/dll 做文件过滤，
 * Electron 44 的 electron.exe 本身就 235MB，每次启动都可能被重扫。
 * 这里尽量减少额外进程和资源加载：
 *   - disable-gpu         不启动 GPU 进程（省一次 dll 加载和文件扫描）
 *   - disable-software-rasterizer  不加载 SwiftShader 等软件渲染库
 *   - disable-dev-shm-usage        避免共享内存分配开销
 *   - disable-background-networking 不发起后台网络请求
 *   - disable-features=... 关掉用不到的 Chromium 组件
 */
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-software-rasterizer');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-sync');
app.commandLine.appendSwitch('disable-default-apps');
app.commandLine.appendSwitch('disable-extensions');
app.commandLine.appendSwitch('no-first-run');
app.commandLine.appendSwitch('no-default-browser-check');
app.disableHardwareAcceleration();

// 崩溃上报同样会拉起额外进程和网络连接，关掉
crashReporter.start({ submitURL: '', uploadToServer: false });
const log = require('./util/log');
const { Settings } = require('./settings');
const { History } = require('./history');
const { ParseHistory } = require('./parse-history');
const { DownloadManager } = require('./download/manager');
const ipc = require('./ipc');

/* ---------- 单实例：重复双击时聚焦已有窗口 ---------- */
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

let win = null;
let settings = null;
let history = null;
let parseHistory = null;
let manager = null;

const getWindow = () => win;

/* ---------- 窗口 ---------- */
function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1100,
    minHeight: 700,
    title: 'HF 模型下载器',
    backgroundColor: '#15181d', // 深色底，避免加载瞬间白屏一闪
    show: false,
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(CODE_ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // 关掉 sandbox：少起一个沙箱进程，少一次文件加载/扫描。
      // preload 只用 contextBridge + ipcRenderer，不需要沙箱隔离。
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  win.once('ready-to-show', () => win.show());

  // 禁用 Chromium HTTP 缓存：这个工具不加载远程网页资源，
  // 缓存只会越积越大拖慢启动（实测 415MB / 329 文件）
  session.defaultSession.webRequest.onBeforeSendHeaders((details, cb) => {
    details.requestHeaders['Cache-Control'] = 'no-cache';
    cb({ requestHeaders: details.requestHeaders });
  });

  const indexHtml = path.join(CODE_ROOT, 'renderer', 'index.html');
  if (!fs.existsSync(indexHtml)) {
    dialog.showErrorBox('缺少界面文件', `找不到：\n${indexHtml}\n\n打包可能不完整。`);
    app.quit();
    return;
  }
  win.loadFile(indexHtml);

  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    dialog.showErrorBox(
      '界面加载失败',
      `无法打开：${url}\n\n错误：${desc}（${code}）\n\n日志目录：\n${LOG_DIR}`
    );
  });

  // 外部链接用系统浏览器打开，不在应用内导航
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('closed', () => { win = null; });
}

/* ---------- 菜单 ---------- */
function buildMenu() {
  const isDev = !app.isPackaged;
  const template = [
    {
      label: '文件',
      submenu: [
        {
          label: '打开数据目录',
          click: () => shell.openPath(DATA_DIR),
        },
        {
          label: '打开日志目录',
          click: () => shell.openPath(LOG_DIR),
        },
        {
          label: '打开程序目录',
          click: () => shell.openPath(APP_ROOT),
        },
        { type: 'separator' },
        { role: 'quit', label: '退出' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '关于',
          click: () => {
            dialog.showMessageBox(win, {
              type: 'info',
              title: '关于 HF 模型下载器',
              message: 'HF 模型下载器',
              detail:
                `版本 ${app.getVersion()}\n`
                + `Electron ${process.versions.electron}\n`
                + `Node ${process.versions.node}\n\n`
                + `程序目录：${APP_ROOT}\n`
                + `数据目录：${DATA_DIR}\n\n`
                + '镜像站：hf-mirror.com',
              buttons: ['确定'],
            });
          },
        },
      ],
    },
  ];
  if (isDev) {
    template[1].submenu.unshift({ type: 'separator' });
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ---------- 启动 ---------- */
/* 用单调时钟记录各阶段耗时，定位启动慢卡在哪一步 */
const T0 = Date.now();
const lap = (label) => log.info(`[启动计时] ${label}: ${Date.now() - T0}ms`);

/**
 * 清理 Chromium 的 HTTP 缓存。
 * 这个工具只用本地页面（file://）和 IPC，不通过 Chromium 加载任何远程资源，
 * 所以 HTTP Cache 里堆积的内容毫无用处——实测能长到 400MB / 300+ 文件，
 * 每次启动 Chromium 都要扫描缓存索引，是冷启动慢的主要原因。
 * 清掉它不影响任何功能，设置/历史/下载状态都在 _数据 根目录，不在这里。
 */
function cleanWebCache() {
  const cacheDir = path.join(DATA_DIR, 'electron', 'Cache');
  try {
    if (!fs.existsSync(cacheDir)) return;
    // 先统计大小，超过 50MB 就整个删掉重建
    let total = 0;
    const measure = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        try {
          if (e.isDirectory()) measure(p);
          else total += fs.statSync(p).size;
        } catch {}
      }
    };
    measure(cacheDir);

    if (total > 50 * 1024 * 1024) {
      fs.rmSync(cacheDir, { recursive: true, force: true });
      fs.mkdirSync(cacheDir, { recursive: true });
      log.info(`[启动清理] HTTP 缓存 ${(total / 1048576).toFixed(0)}MB 已清空`);
    }
  } catch (e) {
    log.warn(`缓存清理失败（不影响启动）：${e.message}`);
  }
}

app.whenReady().then(() => {
  try {
    lap('whenReady');
    log.prune();
    cleanWebCache();
    lap('日志/缓存清理');
    log.info('==== 应用启动 ====');
    log.info(`程序目录 ${APP_ROOT}`);
    log.info(`代码目录 ${CODE_ROOT}`);
    log.info(`数据目录 ${DATA_DIR}`);

    settings = new Settings();
    history = new History();
    parseHistory = new ParseHistory();
    lap('读取设置/历史');

    createWindow();
    lap('创建窗口');

    manager = new DownloadManager({
      win,
      settings: settings.get(),
      history,
      logger: log,
    });
    lap('恢复下载队列');

    ipc.register({ settings, history, parseHistory, manager, getWindow });
    buildMenu();
    lap('注册IPC/菜单');

    // 渲染进程首次加载完成也打一个点
    if (win && win.webContents) {
      win.webContents.once('did-finish-load', () => lap('页面加载完成'));
      win.webContents.once('ready-to-show', () => lap('窗口就绪显示'));
    }

    // 恢复未完成的任务：不自动开始，让用户自己决定
    const snap = manager.snapshot();
    if (snap.length) {
      log.info(`队列中有 ${snap.length} 个任务（未自动开始）`);
    }
    lap('启动完成');

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  } catch (e) {
    log.error('启动失败', e);
    dialog.showErrorBox('启动失败', `${e.message}\n\n日志：${LOG_DIR}`);
    app.quit();
  }
});

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.on('window-all-closed', () => {
  if (manager) manager.shutdown();
  app.quit();
});

app.on('before-quit', () => {
  if (manager) manager.shutdown();
  log.info('==== 应用退出 ====');
});

process.on('uncaughtException', (e) => {
  log.error('未捕获异常', e);
});
process.on('unhandledRejection', (e) => {
  log.error('未处理的 Promise 拒绝', e instanceof Error ? e : new Error(String(e)));
});
