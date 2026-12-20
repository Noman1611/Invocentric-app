const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { exec, spawn } = require('child_process');
const whatsAppAutomation = require('./whatsappAutomation.cjs');

// Helper to reliably locate Google Chrome executable across Windows platforms
function getChromePath() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

  const candidatePaths = [
    path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ];

  for (const p of candidatePaths) {
    if (p && fs.existsSync(p)) {
      return p;
    }
  }
  return null;
}

// Universal function to open any external link directly in Google Chrome (hardened against command injection)
function openInChrome(url) {
  if (!url || typeof url !== 'string') return false;
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'mailto:') {
      console.warn('[ChromeLauncher] Blocked disallowed URL scheme:', parsedUrl.protocol);
      return false;
    }
  } catch (e) {
    console.warn('[ChromeLauncher] Blocked invalid URL:', url);
    return false;
  }
  const safeUrl = parsedUrl.toString();
  console.log('[ChromeLauncher] Request to open in Chrome:', safeUrl);

  try {
    if (parsedUrl.protocol === 'mailto:') {
      shell.openExternal(safeUrl);
      return true;
    }
    const chromePath = getChromePath();
    if (chromePath) {
      const child = spawn(chromePath, [safeUrl], {
        detached: true,
        stdio: 'ignore'
      });
      child.unref();
      return true;
    }

    if (process.platform === 'darwin') {
      const child = spawn('open', ['-a', 'Google Chrome', safeUrl], { detached: true, stdio: 'ignore' });
      child.on('error', () => shell.openExternal(safeUrl));
      child.unref();
      return true;
    }

    if (process.platform === 'linux') {
      const child = spawn('google-chrome', [safeUrl], { detached: true, stdio: 'ignore' });
      child.on('error', () => shell.openExternal(safeUrl));
      child.unref();
      return true;
    }
  } catch (err) {
    console.error('[ChromeLauncher] Unexpected error launching Chrome:', err);
  }

  // Safe fallback to default browser (Windows/others)
  shell.openExternal(safeUrl);
  return true;
}

// Safe defensive initialization of autoUpdater
let autoUpdater = null;
try {
  const updaterModule = require('electron-updater');
  autoUpdater = updaterModule.autoUpdater || updaterModule;
  if (autoUpdater) {
    autoUpdater.logger = console;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.disableDifferentialDownload = true;
    autoUpdater.allowDowngrade = false;
  }
} catch (err) {
  console.warn('[AutoUpdater] electron-updater could not be loaded:', err?.message || err);
}

let mainWindow = null;

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

// Local app data and backup directories (initialized safely when ready)
let localDbDir = '';
let backupDir = '';
function ensureAppDirectories() {
  try {
    localDbDir = path.join(app.getPath('userData'), 'local_db');
    if (!fs.existsSync(localDbDir)) {
      fs.mkdirSync(localDbDir, { recursive: true });
    }
  } catch (e) {
    console.warn('[Storage] Could not initialize local_db directory:', e);
  }
  try {
    backupDir = path.join(app.getPath('documents'), 'InvoCentric_Backups');
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }
  } catch (e) {
    console.warn('[Storage] Could not initialize backup directory:', e);
  }
}

const http = require('http');

let localHttpServer = null;

function startLocalServer(distDir) {
  return new Promise((resolve) => {
    if (localHttpServer && localHttpServer.listening) {
      return resolve(localHttpServer.address().port);
    }

    const mimeTypes = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon',
      '.woff2': 'font/woff2',
      '.webmanifest': 'application/manifest+json'
    };

    const resolvedDistDir = path.resolve(distDir);
    const server = http.createServer((req, res) => {
      let reqPath = '/';
      try {
        reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('Bad Request');
        return;
      }
      if (reqPath === '/' || reqPath === '') reqPath = '/index.html';

      let filePath = path.resolve(resolvedDistDir, '.' + reqPath);
      if (!filePath.startsWith(resolvedDistDir + path.sep) && filePath !== path.join(resolvedDistDir, 'index.html')) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(resolvedDistDir, 'index.html');
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = mimeTypes[ext] || 'application/octet-stream';

      fs.readFile(filePath, (err, data) => {
        if (err) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not Found');
        } else {
          res.writeHead(200, {
            'Content-Type': contentType
          });
          res.end(data);
        }
      });
    });

    server.on('error', (err) => {
      console.warn('[Local Server] Error starting HTTP server, falling back to direct load:', err?.message || err);
      resolve(null);
    });

    try {
      server.listen(0, '127.0.0.1', () => {
        const port = server.address().port;
        localHttpServer = server;
        console.log(`[Local Server] Serving offline app on http://127.0.0.1:${port}`);
        resolve(port);
      });
    } catch (listenErr) {
      console.warn('[Local Server] Exception listening on port:', listenErr);
      resolve(null);
    }
  });
}

function createWindow() {
  let iconPath = path.join(__dirname, '../dist/favicon.ico');
  if (!fs.existsSync(iconPath)) {
    iconPath = path.join(__dirname, '../public/favicon.ico');
  }

  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    title: 'InvoCentric — GST Billing & Accounting Software',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: '#ffffff',
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  // Remove standard default menu bar for sleek modern desktop look
  mainWindow.setMenuBarVisibility(false);

  const isDev = process.env.NODE_ENV === 'development' || process.env.ELECTRON_DEV === '1';
  const distDir = path.join(__dirname, '../dist');

  if (isDev && !app.isPackaged) {
    mainWindow.loadURL('http://localhost:5173').catch(async () => {
      try {
        const port = await startLocalServer(distDir);
        if (port) {
          mainWindow.loadURL(`http://127.0.0.1:${port}/?source=app`);
        } else {
          mainWindow.loadFile(path.join(distDir, 'index.html'));
        }
      } catch (err) {
        mainWindow.loadFile(path.join(distDir, 'index.html'));
      }
    });
  } else {
    startLocalServer(distDir).then((port) => {
      if (port) {
        mainWindow.loadURL(`http://127.0.0.1:${port}/?source=app`);
      } else {
        mainWindow.loadFile(path.join(distDir, 'index.html'));
      }
    }).catch(() => {
      mainWindow.loadFile(path.join(distDir, 'index.html'));
    });
  }

  // Standardize User Agent to genuine Chrome so Google Auth & web portals never fail
  try {
    const defaultUserAgent = mainWindow.webContents.getUserAgent();
    const chromeUserAgent = defaultUserAgent.replace(/Electron\/[0-9\.]+\s?/, '');
    mainWindow.webContents.setUserAgent(chromeUserAgent);
  } catch (uaErr) {
    console.warn('[UserAgent] Failed to sanitize user agent:', uaErr);
  }

  // Helper to identify Google OAuth and Firebase Auth URLs
  function isAuthOrOAuthUrl(url) {
    if (!url || typeof url !== 'string') return false;
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      const pathname = parsed.pathname.toLowerCase();
      const isExactOrSubdomain = (domain) => host === domain || host.endsWith('.' + domain);

      if (
        isExactOrSubdomain('accounts.google.com') ||
        isExactOrSubdomain('apis.google.com') ||
        isExactOrSubdomain('firebaseapp.com') ||
        isExactOrSubdomain('googleapis.com') ||
        (isExactOrSubdomain('google.com') && (pathname.includes('/o/oauth') || pathname.includes('/signin') || pathname.includes('/accounts'))) ||
        pathname.includes('/__/auth')
      ) {
        return true;
      }
    } catch (e) {
      if (url.includes('accounts.google.com') || url.includes('firebaseapp.com')) {
        return true;
      }
    }
    return false;
  }

  // Intercept all window.open and target="_blank" links
  // 1. Google OAuth & Firebase Auth: Allow clean embedded popup window so desktop app gets logged in directly!
  // 2. All other external links (WhatsApp, external portals, help, downloads): Open in Google Chrome
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    console.log('[WindowOpenHandler] Intercepted window request:', url);

    if (isAuthOrOAuthUrl(url)) {
      console.log('[WindowOpenHandler] Allowing Google/Firebase OAuth popup window in Electron:', url);
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 680,
          minWidth: 420,
          minHeight: 500,
          title: 'Sign in with Google - InvoCentric',
          autoHideMenuBar: true,
          parent: mainWindow,
          modal: false,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true
          }
        }
      };
    }

    // External URLs (WhatsApp, websites, docs) open directly in Google Chrome
    openInChrome(url);
    return { action: 'deny' };
  });

  // Intercept standard in-page clicks navigating to external URLs
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const isLocal = url.startsWith('http://127.0.0.1') || 
                    url.startsWith('http://localhost') || 
                    url.startsWith('file://');
    
    // Allow local navigation and OAuth redirects within the app
    if (isLocal || isAuthOrOAuthUrl(url)) {
      return;
    }

    event.preventDefault();
    console.log('[WillNavigate] Prevented in-app navigation and redirecting to Chrome:', url);
    openInChrome(url);
  });

  mainWindow.webContents.on('console-message', (event) => {
    console.log('[Renderer Console]', event.message);
  });

  mainWindow.webContents.on('did-finish-load', () => {
    setTimeout(async () => {
      try {
        const pageInfo = await mainWindow.webContents.executeJavaScript('({ url: window.location.href, title: document.title, text: document.body.innerText.slice(0, 100).replace(/\\s+/g, " ") })');
        console.log('[ELECTRON VERIFIED READY]', JSON.stringify(pageInfo));
      } catch (err) {}
    }, 1500);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    if (localHttpServer) {
      try { localHttpServer.close(); } catch (e) {}
    }
  });

  // Initialize WhatsApp Local Automation for Electron
  try {
    whatsAppAutomation.init(mainWindow);
  } catch (err) {
    console.error('[WhatsAppAutomation] Init error:', err);
  }
}

// IPC Handlers for External Browser & Chrome Launching
ipcMain.handle('open-external-url', (event, url) => openInChrome(url));
ipcMain.handle('open-in-chrome', (event, url) => openInChrome(url));

// IPC Handlers for Local PC Offline Storage
ipcMain.handle('get-app-version', () => app.getVersion());


ipcMain.handle('get-app-path', (event, name) => {
  if (name === 'userData') return app.getPath('userData');
  if (name === 'localDb') return localDbDir;
  return app.getPath('documents');
});

ipcMain.handle('save-local-file', async (event, filename, content) => {
  try {
    const safeFilename = path.basename(filename);
    const targetPath = path.join(localDbDir, safeFilename);
    fs.writeFileSync(targetPath, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
    return { success: true, path: targetPath };
  } catch (err) {
    console.error('Error saving local file in Electron:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('read-local-file', async (event, filename) => {
  try {
    const safeFilename = path.basename(filename);
    const targetPath = path.join(localDbDir, safeFilename);
    if (!fs.existsSync(targetPath)) return { success: true, data: null };
    const content = fs.readFileSync(targetPath, 'utf8');
    return { success: true, data: content };
  } catch (err) {
    console.error('Error reading local file in Electron:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('list-local-files', async () => {
  try {
    const files = fs.readdirSync(localDbDir);
    return { success: true, files };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Dedicated Daily Backup Handlers in specific folder
ipcMain.handle('save-daily-backup', async (event, filename, content) => {
  try {
    const safeFilename = path.basename(filename);
    const targetPath = path.join(backupDir, safeFilename);
    const dirOfTarget = path.dirname(targetPath);
    if (!fs.existsSync(dirOfTarget)) {
      fs.mkdirSync(dirOfTarget, { recursive: true });
    }
    fs.writeFileSync(targetPath, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
    return { success: true, path: targetPath };
  } catch (err) {
    console.error('Error saving daily backup in Electron:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('get-backup-dir', () => backupDir);

ipcMain.handle('open-backup-dir', () => {
  try {
    if (fs.existsSync(backupDir)) {
      shell.openPath(backupDir);
      return { success: true, path: backupDir };
    }
  } catch (e) {
    console.error('Error opening backup directory:', e);
  }
  return { success: false };
});

// Hardware & Printing Handlers
ipcMain.handle('print-silent', async (event, options = {}) => {
  if (!mainWindow) return { success: false };
  return new Promise((resolve) => {
    mainWindow.webContents.print({ silent: true, printBackground: true, ...options }, (success, failureReason) => {
      resolve({ success, failureReason });
    });
  });
});

ipcMain.handle('print-to-pdf', async (event, defaultName = 'Invoice.pdf') => {
  if (!mainWindow) return { success: false };
  try {
    const safeDefaultName = path.basename(String(defaultName || 'Invoice.pdf')).replace(/[^\w.\- ()]/g, '_') || 'Invoice.pdf';
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Save Invoice PDF',
      defaultPath: path.join(app.getPath('documents'), safeDefaultName),
      filters: [{ name: 'PDF Document', extensions: ['pdf'] }]
    });
    if (canceled || !filePath) return { success: false, canceled: true };
    const data = await mainWindow.webContents.printToPDF({ printBackground: true });
    fs.writeFileSync(filePath, data);
    return { success: true, filePath };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Auto-Updater handlers and events
let isUpdateDownloaded = false;
let isUpdateDownloading = false;

// Auto-Updater handlers and events
ipcMain.handle('check-for-updates', async () => {
  if (!autoUpdater) {
    return { status: 'disabled', message: 'Auto-updater is not available' };
  }
  if (!app.isPackaged) {
    return { status: 'dev-mode', message: 'Auto-update is disabled in development mode' };
  }
  if (isUpdateDownloaded) {
    console.log('[AutoUpdater] Update is already downloaded and ready to install. Skipping check/download.');
    return { status: 'downloaded', message: 'Update already downloaded and ready to install.' };
  }
  if (isUpdateDownloading) {
    console.log('[AutoUpdater] Update is already currently downloading. Skipping redundant check.');
    return { status: 'downloading', message: 'Update is currently downloading.' };
  }
  try {
    const result = await autoUpdater.checkForUpdates();
    return { status: 'success', updateInfo: result?.updateInfo };
  } catch (err) {
    console.error('[AutoUpdater] Error checking for updates:', err);
    return { status: 'error', error: err?.message || err };
  }
});

ipcMain.handle('restart-and-install', () => {
  if (autoUpdater) {
    try {
      console.log('[AutoUpdater] Initiating restart and in-place installer execution...');
      // Pass isSilent: true, isForceRunAfter: true so the NSIS installer runs seamlessly and restarts the app
      autoUpdater.quitAndInstall(true, true);
      return { success: true };
    } catch (err) {
      console.error('[AutoUpdater] Error during quitAndInstall (silent), attempting non-silent fallback:', err);
      try {
        autoUpdater.quitAndInstall(false, true);
        return { success: true };
      } catch (fallbackErr) {
        return { success: false, error: err?.message || String(err) };
      }
    }
  }
  return { success: false, error: 'autoUpdater not available' };
});

if (autoUpdater) {
  autoUpdater.on('checking-for-update', () => {
    console.log('[AutoUpdater] Checking for updates...');
  });

  autoUpdater.on('update-available', (info) => {
    console.log('[AutoUpdater] Update available:', info?.version);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-available', info);
    }
  });

  autoUpdater.on('update-not-available', (info) => {
    isUpdateDownloaded = false;
    isUpdateDownloading = false;
    console.log('[AutoUpdater] Software is up to date.');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-not-available', info);
    }
  });

  autoUpdater.on('download-progress', (progressObj) => {
    isUpdateDownloading = true;
    console.log(`[AutoUpdater] Download: ${progressObj?.percent?.toFixed(1)}%`);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('download-progress', progressObj);
    }
  });

  autoUpdater.on('update-downloaded', (info) => {
    isUpdateDownloading = false;
    isUpdateDownloaded = true;
    console.log('[AutoUpdater] Update downloaded successfully:', info?.version);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-downloaded', info);
    }
  });

  autoUpdater.on('error', (err) => {
    isUpdateDownloading = false;
    isUpdateDownloaded = false;
    console.error('[AutoUpdater] Update error:', err?.message || err);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-error', { message: err?.message || String(err) });
    }
  });
}

// Ensure all webContents (including OAuth popup windows) use genuine Chrome User Agent
app.on('web-contents-created', (event, contents) => {
  try {
    const rawUA = contents.getUserAgent();
    const cleanUA = rawUA.replace(/Electron\/[0-9\.]+\s?/g, '');
    contents.setUserAgent(cleanUA);
  } catch (err) {
    console.warn('[WebContents] Error sanitizing user agent:', err);
  }
});

// App lifecycle
app.whenReady().then(() => {
  ensureAppDirectories();
  createWindow();

  // Startup auto-updater is driven cleanly by renderer updateService.ts via IPC to avoid duplicate racing checks

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
