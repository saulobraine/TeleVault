'use strict';
const { app, BrowserWindow, ipcMain, Tray, Menu, shell, safeStorage, nativeImage, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const brand = require('./src/brand');
const { Engine } = require('./src/engine');
const { winfspInstalled } = require('./src/mount');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

// Versão portátil: guarda tudo ao lado do .exe
const portableDir = process.env.PORTABLE_EXECUTABLE_DIR;
const dataDir = portableDir ? path.join(portableDir, brand.dataFolderName) : path.join(app.getPath('userData'), 'dados');
fs.mkdirSync(dataDir, { recursive: true });
const configFile = path.join(dataDir, 'config.json');
const rclonePath = app.isPackaged ? path.join(process.resourcesPath, 'vendor', 'rclone.exe') : path.join(__dirname, 'vendor', 'rclone.exe');
const iconPath = path.join(__dirname, 'assets', 'icon.ico');
const winfspMsi = app.isPackaged ? path.join(process.resourcesPath, 'vendor', 'winfsp.msi') : path.join(__dirname, 'vendor', 'winfsp.msi');

// ---------- Config com segredos cifrados (safeStorage / DPAPI do Windows) ----------
const SECRET_KEYS = ['apiHash', 'session', 'masterKey'];
const arqRegistro = path.join(dataDir, 'registro.log');
function registrar(line) {
  try {
    const st = fs.statSync(arqRegistro);
    if (st.size > 1024 * 1024) fs.renameSync(arqRegistro, arqRegistro + '.1');
  } catch {}
  try { fs.appendFileSync(arqRegistro, line + '\r\n'); } catch {}
}

function loadConfig() {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') registrar('config.json ilegível: ' + e.message); }
  const cfg = { ...raw };
  delete cfg.masterKey; // nunca aceitar masterKey em texto claro de disco
  registrar(`--- Iniciando ${brand.appName} v${app.getVersion()} (${app.isPackaged ? 'instalado' : 'dev'}) dados=${dataDir} cifra=${safeStorage.isEncryptionAvailable()}`);
  for (const k of SECRET_KEYS) {
    if (raw[k + 'Enc']) {
      try { cfg[k] = safeStorage.decryptString(Buffer.from(raw[k + 'Enc'], 'base64')); registrar(`${k}: lido (${cfg[k].length})`); }
      catch (e) { cfg[k] = ''; registrar(`${k}: NÃO consegui decifrar: ${e.message}`); }
      delete cfg[k + 'Enc'];
    } else registrar(`${k}: ${cfg[k] ? 'em texto' : 'não salvo'}`);
  }
  return cfg;
}

function saveConfig(cfg) {
  const out = { ...cfg };
  const canEncrypt = safeStorage.isEncryptionAvailable();
  for (const k of SECRET_KEYS) {
    if (out[k]) {
      if (canEncrypt) {
        out[k + 'Enc'] = safeStorage.encryptString(out[k]).toString('base64');
        delete out[k];
      } else if (k === 'masterKey') {
        registrar('Aviso: safeStorage indisponível; masterKey não foi salva em disco.');
        delete out[k];
      }
    }
  }
  const tmp = configFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2));
  fs.renameSync(tmp, configFile);
}

let win = null;
let tray = null;
let engine = null;
let quitting = false;
let config = {};

function send(ch, data) { if (win && !win.isDestroyed()) win.webContents.send(ch, data); }

function createWindow() {
  win = new BrowserWindow({
    width: 1040, height: 700, minWidth: 760, minHeight: 540,
    backgroundColor: '#070b12',
    title: brand.appName,
    icon: iconPath,
    autoHideMenuBar: true,
    show: !process.argv.includes('--oculto'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  if (process.env.TELEVAULT_SHOT && !app.isPackaged) {
    win.webContents.on('did-finish-load', () => setTimeout(async () => {
      fs.writeFileSync(process.env.TELEVAULT_SHOT, (await win.webContents.capturePage()).toPNG());
      quitting = true; app.exit(0);
    }, 2500));
  }
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!config.trayHintShown && tray) {
      tray.displayBalloon({ title: brand.appName, content: 'Continua rodando na bandeja. A unidade segue montada.', iconType: 'info' });
      config.trayHintShown = true;
      saveConfig(config);
    }
  });
}

function updateTray(state) {
  if (!tray) return;
  const m = state && state.mounted;
  tray.setToolTip(m ? `${brand.appName} — unidade ${m.letter}: montada` : brand.appName);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Abrir ${brand.appName}`, click: () => { win.show(); win.focus(); } },
    m ? { label: `Abrir unidade ${m.letter}:`, click: () => shell.openPath(`${m.letter}:\\`) } : { label: 'Montar unidade', enabled: state && state.status === 'conectado', click: () => doMount() },
    m ? { label: 'Desmontar', click: () => engine.unmount() } : { type: 'separator' },
    { type: 'separator' },
    { label: 'Sair', click: () => quitApp() },
  ]));
}

// ---------- WinFsp (vem junto no app): sem ele a unidade fica limitada a arquivos de 50 MB ----------
let instalandoWinfsp = null;
function instalarWinfsp() {
  if (winfspInstalled()) return Promise.resolve(true);
  if (!fs.existsSync(winfspMsi)) return Promise.resolve(false);
  if (instalandoWinfsp) return instalandoWinfsp;
  engine.log('Instalando o WinFsp (componente da unidade). Confirme a permissão do Windows...');
  instalandoWinfsp = new Promise((resolve) => {
    const p = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'msiexec.exe'), ['/i', winfspMsi, '/passive', '/norestart'], { windowsHide: false });
    p.on('error', () => resolve(-1));
    p.on('exit', (code) => resolve(code));
  }).then((code) => {
    const ok = winfspInstalled();
    engine.log(ok ? 'WinFsp instalado: unidade sem limite de tamanho.' : `O WinFsp não foi instalado (código ${code}). A unidade vai funcionar no modo limitado.`);
    instalandoWinfsp = null;
    engine._emit();
    return ok;
  });
  return instalandoWinfsp;
}

async function doMount(letter) {
  if (engine.mounter.letter) return engine.state();
  if (!winfspInstalled() && !config.winfspPerguntado) {
    config.winfspPerguntado = true; saveConfig(config);
    await instalarWinfsp();
  }
  try { return await engine.mount(letter); }
  catch (e) { engine.log('Erro ao montar:', e.message); throw e; }
}

async function quitApp() {
  const busy = engine && engine.server && [...engine.server.active.values()].some((a) => a.type === 'enviando' || a.type === 'recebendo');
  if (busy) {
    const r = await dialog.showMessageBox(win, { type: 'warning', buttons: ['Esperar', 'Sair mesmo assim'], defaultId: 0, cancelId: 0, title: 'Envio em andamento', message: 'Há arquivos sendo enviados ao Telegram. Se sair agora, eles serão reenviados na próxima vez que a unidade for montada.' });
    if (r.response === 0) return;
  }
  quitting = true;
  try { await engine.shutdown(); } catch {}
  app.quit();
}

app.whenReady().then(async () => {
  app.setAppUserModelId(brand.appId);
  config = loadConfig();
  engine = new Engine({
    dataDir, rclonePath, config,
    canRememberKey: safeStorage.isEncryptionAvailable(),
    saveConfig: (c) => { config = c; saveConfig(c); },
    log: (line) => { console.log(line); registrar(line); },
    onState: (s) => { send('estado', s); updateTray(s); },
  });
  engine.onLoggedIn = () => {
    if (config.autoMount !== false && engine.vaultStatus() === 'desbloqueado') {
      doMount().then(() => engine.refreshLetters()).catch(() => {});
    }
  };
  createWindow();
  tray = new Tray(nativeImage.createFromPath(iconPath));
  tray.on('click', () => { win.show(); win.focus(); });
  updateTray(engine.state());
  engine.refreshLetters();

  try {
    await engine.resume();
  } catch (e) { engine.log('Não reconectou:', e.message); }
  engine.refreshLetters();
});

app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });
app.on('before-quit', (e) => { if (!quitting) { e.preventDefault(); quitApp(); } });

// ---------- IPC (só invoke; o renderer não tem Node) ----------
const wrap = (fn) => async (e, ...args) => {
  try {
    if (!win || win.isDestroyed() || e.sender !== win.webContents || e.senderFrame !== win.webContents.mainFrame) {
      throw new Error('Origem IPC não autorizada');
    }
    return { ok: true, data: await fn(...args) };
  } catch (err) {
    const m = traduz(err);
    if (engine) engine.log('Erro:', m);
    return { ok: false, error: m };
  }
};
function traduz(e) {
  const m = e.errorMessage || e.message || String(e);
  const map = {
    PHONE_NUMBER_INVALID: 'Número de telefone inválido. Digite com DDD, ex.: +55 00 00000-0000',
    PHONE_CODE_INVALID: 'Código incorreto.',
    PHONE_CODE_EXPIRED: 'Código expirou. Peça outro.',
    PASSWORD_HASH_INVALID: 'Senha de verificação em duas etapas incorreta.',
    API_ID_INVALID: 'As credenciais api_id/api_hash do Telegram estão inválidas. Confira os dados de my.telegram.org.',
    FLOOD_WAIT: 'Muitas tentativas. Aguarde alguns minutos.',
    PHONE_NUMBER_BANNED: 'Esse número está banido pelo Telegram.',
  };
  for (const k of Object.keys(map)) if (m.includes(k)) return map[k];
  return m;
}

const MAX_KEY_FILE_BYTES = 1048576;
let pendingImport = null;

ipcMain.handle('estado', wrap(async () => engine.state()));
ipcMain.handle('salvarApi', wrap(({ apiId, apiHash }) => engine.setApiCredentials(apiId, apiHash)));
ipcMain.handle('vaultConfigurar', wrap((o) => engine.vaultConfigurar(o)));
ipcMain.handle('vaultDesbloquear', wrap((o) => engine.vaultDesbloquear(o)));
ipcMain.handle('vaultBloquear', wrap(() => { pendingImport = null; return engine.vaultBloquear(); }));
ipcMain.handle('vaultTrocarSenha', wrap((o) => engine.vaultTrocarSenha(o)));
ipcMain.handle('vaultExportarChave', wrap(async ({ exportPassword } = {}) => {
  if (engine.vaultStatus() !== 'desbloqueado') {
    throw new Error('Desbloqueie o cofre antes de exportar a chave.');
  }
  const res = await dialog.showSaveDialog(win, {
    title: 'Exportar chave do cofre',
    defaultPath: 'televault-chave.tvkey',
    filters: [{ name: 'Chave TeleVault', extensions: ['tvkey', 'json'] }],
  });
  if (res.canceled || !res.filePath) return { cancelled: true };
  const { json, encrypted } = await engine.vaultExportarPayload(exportPassword);
  fs.writeFileSync(res.filePath, json, 'utf8');
  return { cancelled: false, encrypted, fileName: path.basename(res.filePath) };
}));
ipcMain.handle('vaultImportarChave', wrap(async ({ filePath, exportPassword, remember, cancel } = {}) => {
  if (cancel === true) {
    pendingImport = null;
    return { cancelled: true };
  }

  if (!filePath) {
    const res = await dialog.showOpenDialog(win, {
      title: 'Importar chave do cofre',
      properties: ['openFile'],
      filters: [{ name: 'Chave TeleVault', extensions: ['tvkey', 'json'] }],
    });
    if (res.canceled || !res.filePaths || !res.filePaths.length) {
      pendingImport = null;
      return { cancelled: true };
    }
    const chosenPath = res.filePaths[0];
    const fd = fs.openSync(chosenPath, 'r');
    let rawText;
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > MAX_KEY_FILE_BYTES) {
        pendingImport = null;
        throw new Error('Arquivo de chave muito grande ou inválido (máximo de 1 MB).');
      }
      const buf = Buffer.alloc(st.size);
      let offset = 0;
      while (offset < st.size) {
        const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
        if (n <= 0) break;
        offset += n;
      }
      rawText = buf.subarray(0, offset).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    pendingImport = { filePath: chosenPath, rawText };
  } else {
    if (!pendingImport || path.resolve(String(filePath)) !== path.resolve(pendingImport.filePath)) {
      throw new Error('Seleção de arquivo de chave inválida ou expirada. Escolha o arquivo novamente.');
    }
  }

  const { filePath: chosenPath, rawText } = pendingImport;
  try {
    const vault = await engine.vaultImportarPayload({ rawText, exportPassword, remember });
    pendingImport = null;
    return { cancelled: false, needPassword: false, vault };
  } catch (err) {
    if (err && err.code === 'EXPORT_PASSWORD_REQUIRED') {
      return { cancelled: false, needPassword: true, filePath: chosenPath };
    }
    if (!filePath) pendingImport = null;
    throw err;
  }
}));
ipcMain.handle('enviarCodigo', wrap((phone) => engine.sendCode(phone)));
ipcMain.handle('entrar', wrap((code) => engine.signIn(code)));
ipcMain.handle('senha', wrap((pw) => engine.checkPassword(pw)));
ipcMain.handle('qrIniciar', wrap(() => { engine.startQr().catch((e) => send('erro', traduz(e))); return true; }));
ipcMain.handle('qrCancelar', wrap(() => engine.cancelQr()));
ipcMain.handle('pararReconexao', wrap(() => engine.pararReconexao()));
ipcMain.handle('limparPrevias', wrap(() => engine.limparPrevias()));
ipcMain.handle('montar', wrap((letter) => doMount(letter)));
ipcMain.handle('desmontar', wrap(() => engine.unmount()));
ipcMain.handle('instalarWinfsp', wrap(async () => {
  const ok = await instalarWinfsp();
  if (!ok) throw new Error('O WinFsp não foi instalado. Tente de novo e clique em "Sim" quando o Windows pedir permissão.');
  if (engine.mounter.letter && engine.mounter.mode !== 'rclone') { const L = engine.mounter.letter; await engine.unmount(); await doMount(L); }
  return true;
}));
ipcMain.handle('abrirUnidade', wrap(() => { if (engine.mounter.letter) shell.openPath(`${engine.mounter.letter}:\\`); }));
ipcMain.handle('letras', wrap(() => engine.refreshLetters()));
ipcMain.handle('backup', wrap(() => engine.backupNow()));
ipcMain.handle('conversas', wrap(() => engine.listarConversas()));
ipcMain.handle('salvarSync', wrap((o) => engine.salvarSync(o)));
ipcMain.handle('sincronizar', wrap(() => { engine.sincronizar().catch((e) => send('erro', traduz(e))); return true; }));
ipcMain.handle('buscarMudancas', wrap(() => engine.buscarMudancas()));
ipcMain.handle('reativarPasta', wrap((k) => engine.reativarPasta(k)));
ipcMain.handle('sair', wrap(async () => { pendingImport = null; await engine.logout(); }));
ipcMain.handle('abrirDados', wrap(() => shell.openPath(dataDir)));
ipcMain.handle('opcoes', wrap(() => ({
  autoMount: config.autoMount !== false,
  autoStart: app.getLoginItemSettings().openAtLogin,
  cacheSizeGB: config.cacheSizeGB || 10,
  miniaturas: config.miniaturas !== false,
  portable: !!portableDir,
})));
ipcMain.handle('salvarOpcoes', wrap((o) => {
  if ('autoMount' in o) config.autoMount = !!o.autoMount;
  if ('cacheSizeGB' in o) engine.setCacheSize(o.cacheSizeGB);
  if ('miniaturas' in o) engine.setMiniaturas(o.miniaturas);
  if ('autoStart' in o) app.setLoginItemSettings({ openAtLogin: !!o.autoStart, path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, args: ['--oculto'] });
  saveConfig(config);
  return true;
}));
