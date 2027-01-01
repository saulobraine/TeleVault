'use strict';
// Bootstrap failure paths. main.ts voids bootstrap.start(), so a throw
// during engine construction or IPC registration becomes an unhandled
// rejection: the crash guard logs it but the process stays alive with no
// window (zombie holding the single-instance lock). These probes drive
// the real ApplicationBootstrap.start() with a fake electron and a fake
// Engine constructor — the real app is never opened.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const { resolveDataDir } = require('../src/main/bootstrap-paths');
const { createBoundedStartupFallback } = require('../src/main/startup-timing');

for (const name of ['TELEVAULT_LOOP_WATCH', 'TELEVAULT_LEGACY_USER_DATA_DIR', 'PORTABLE_EXECUTABLE_DIR']) {
  delete process.env[name];
}

const holder = {
  userDataDir: '',
  homeDir: '',
  quitCalls: 0,
  windowCount: 0,
  dialogCalls: [],
  handleCalls: 0,
  failHandleAtCall: 0,
  registeredChannels: new Map(),
};

class FakeBrowserWindow {
  constructor() {
    holder.windowCount += 1;
    this.webContents = {
      once() {},
      on() {},
      send() {},
      setWindowOpenHandler() {},
      isDestroyed: () => false,
    };
  }

  on() {}

  once() {}

  isDestroyed() { return false; }

  isMaximized() { return false; }

  async loadFile() {}

  show() {}
}

const fakeElectron = {
  app: {
    on() {},
    whenReady: async () => {},
    setAppUserModelId() {},
    getPath: (name) => (name === 'home' ? holder.homeDir : holder.userDataDir),
    quit: () => { holder.quitCalls += 1; },
    relaunch() {},
    exit() {},
  },
  BrowserWindow: FakeBrowserWindow,
  ipcMain: {
    handle: (channel, fn) => {
      holder.handleCalls += 1;
      if (holder.failHandleAtCall === holder.handleCalls) {
        throw new Error('registro falhou em C:\\segredo\\canal-' + channel);
      }
      holder.registeredChannels.set(channel, fn);
    },
    on() {},
    removeListener() {},
    removeHandler() {},
  },
  dialog: { showErrorBox: (...args) => holder.dialogCalls.push(args) },
  shell: { openPath: async () => '' },
  nativeTheme: {},
  Menu: { setApplicationMenu() {} },
};

function loadBootstrap() {
  const bootstrapPath = path.join(ROOT, 'src/main/application-bootstrap.js');
  delete require.cache[bootstrapPath];
  const origLoad = Module._load;
  Module._load = function patchedLoad(request) {
    if (request === 'electron') return fakeElectron;
    return origLoad.apply(this, arguments);
  };
  try {
    return require(bootstrapPath).ApplicationBootstrap;
  } finally {
    Module._load = origLoad;
  }
}

const ApplicationBootstrap = loadBootstrap();

class FakeEngine {
  constructor(opts) {
    this.config = opts.config;
  }

  state() { return {}; }

  async resume() {}

  async shutdown() {}

  vaultStatus() { return 'bloqueado'; }
}

function resetHolder() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-boot-'));
  holder.userDataDir = path.join(tmp, 'userData');
  holder.homeDir = path.join(tmp, 'home');
  fs.mkdirSync(holder.homeDir, { recursive: true });
  holder.quitCalls = 0;
  holder.windowCount = 0;
  holder.dialogCalls = [];
  holder.handleCalls = 0;
  holder.failHandleAtCall = 0;
  holder.registeredChannels = new Map();
  return tmp;
}

function readAllLogs(dataDir) {
  const logDir = path.join(dataDir, 'logs');
  if (!fs.existsSync(logDir)) return '';
  return fs.readdirSync(logDir)
    .map((name) => fs.readFileSync(path.join(logDir, name), 'utf8'))
    .join('\n');
}

class ThrowingEngine {
  constructor() {
    throw new Error('engine boom em C:\\segredo\\indice.json');
  }
}

test('startup: throw na construcao do engine loga completo, sai limpo e nao cria janela', async () => {
  const tmp = resetHolder();
  try {
    const boot = new ApplicationBootstrap(ROOT, ThrowingEngine);
    await boot.start();
    assert.equal(holder.quitCalls, 1, 'processo deve sair limpo, nao ficar zumbi sem janela');
    assert.equal(holder.windowCount, 0);
    assert.deepEqual(holder.dialogCalls, []);
    const logs = readAllLogs(resolveDataDir(holder.userDataDir));
    assert.ok(
      logs.includes('engine boom em C:\\segredo\\indice.json'),
      'log do servidor mantem o erro completo',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('startup: throw no registro de canais apos 2 registros sai limpo sem janela', async () => {
  const tmp = resetHolder();
  try {
    holder.failHandleAtCall = 3;
    const boot = new ApplicationBootstrap(ROOT, FakeEngine);
    await boot.start();
    assert.equal(holder.quitCalls, 1, 'processo deve sair limpo apos falha de registro');
    assert.equal(holder.windowCount, 0);
    assert.equal(holder.registeredChannels.size, 2, 'registro parcial fica documentado');
    assert.deepEqual(holder.dialogCalls, []);
    const logs = readAllLogs(resolveDataDir(holder.userDataDir));
    assert.ok(logs.includes('registro falhou em C:\\segredo'), 'log do servidor mantem o erro completo');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('startup: syncRootPath invalido cai para o padrao logado e o boot continua com janela', async () => {
  const tmp = resetHolder();
  try {
    const dataDir = resolveDataDir(holder.userDataDir);
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ syncRootPath: 'C:\\' }), 'utf8');
    const boot = new ApplicationBootstrap(ROOT, FakeEngine);
    await boot.start();
    assert.equal(holder.quitCalls, 0);
    assert.equal(holder.windowCount, 1);
    const runtime = boot.getCfApiRuntime();
    assert.ok(runtime && runtime.syncRootPath !== 'C:\\', 'runtime recebe a raiz padrao');
    const logs = readAllLogs(dataDir);
    assert.ok(logs.includes('Pasta sincronizada inválida'), 'fallback registrado no log do servidor sem expor o caminho absoluto');
    assert.equal(logs.includes('C:\\'), false, 'o log não deve expor o caminho absoluto inválido');
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    assert.equal(saved.syncRootPath, runtime.syncRootPath);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('startup: falha no mkdir inicial deixa diagnostico no fallback, sai limpo e nao cria janela', async () => {
  const tmp = resetHolder();
  try {
    const blocker = path.join(tmp, 'blocker');
    fs.writeFileSync(blocker, 'x', 'utf8');
    holder.userDataDir = path.join(blocker, 'userData');
    const fallbackFile = path.join(tmp, 'emergency-startup.log');
    const fallback = createBoundedStartupFallback(fallbackFile);
    const boot = new ApplicationBootstrap(ROOT, FakeEngine, [], fallback.clear, fallback.log);
    await boot.start();
    await fallback.flush();
    assert.equal(holder.quitCalls, 1, 'processo deve sair por quit controlado');
    assert.equal(holder.windowCount, 0);
    assert.deepEqual(holder.dialogCalls, []);
    const emergency = fs.readFileSync(fallbackFile, 'utf8');
    assert.ok(emergency.includes('Falha crítica na inicialização inicial'), 'erro completo no arquivo de emergencia');
    assert.ok(emergency.includes('blocker'), 'caminho do erro preservado no diagnostico');
    assert.equal(readAllLogs(resolveDataDir(holder.userDataDir)), '', 'sem log principal: o dataDir nao existe');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runtime mount: _handleLoggedIn loga o erro completo e tenta de novo no proximo login', async () => {
  const logs = [];
  const boot = Object.create(ApplicationBootstrap.prototype);
  boot._log = (line) => logs.push(String(line));
  let mountCalls = 0;
  boot._engine = {
    config: { autoMount: true },
    vaultStatus: () => 'desbloqueado',
    mounter: { letter: null },
    mount: async () => {
      mountCalls += 1;
      if (mountCalls === 1) throw new Error('mount falhou em C:\\segredo\\SyncRoot');
      return {};
    },
  };
  boot._cfapi = { running: false };
  await boot._handleLoggedIn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(
    logs.some((line) => line.includes('mount falhou em C:\\segredo\\SyncRoot')),
    'bootstrap loga a mensagem completa, nao so o nome',
  );
  await boot._handleLoggedIn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mountCalls, 2, 'falha nao trava a proxima tentativa');
});

test('startup: varredura remove diagnosticos de pids mortos e mantem o clear do pid atual', async () => {
  const tmp = resetHolder();
  const savedTemp = process.env.TEMP;
  try {
    const fixtureTmp = path.join(tmp, 'temp');
    fs.mkdirSync(fixtureTmp, { recursive: true });
    const dead1 = path.join(fixtureTmp, 'televault-startup-diagnostics-987654.log');
    const dead2 = path.join(fixtureTmp, 'televault-startup-diagnostics-876543.log');
    const current = path.join(fixtureTmp, `televault-startup-diagnostics-${process.pid}.log`);
    const unrelated = path.join(fixtureTmp, 'outro-arquivo.log');
    for (const file of [dead1, dead2, current, unrelated]) fs.writeFileSync(file, 'diagnostico\n', 'utf8');
    process.env.TEMP = fixtureTmp;
    const fallback = createBoundedStartupFallback(current);
    const boot = new ApplicationBootstrap(ROOT, FakeEngine, [], fallback.clear, fallback.log);
    await boot.start();
    assert.equal(holder.quitCalls, 0);
    assert.equal(holder.windowCount, 1);
    assert.equal(fs.existsSync(dead1), false, 'pid morto 987654 removido pela varredura');
    assert.equal(fs.existsSync(dead2), false, 'pid morto 876543 removido pela varredura');
    assert.equal(fs.existsSync(current), false, 'pid atual segue o clear existente pos-FileLogger');
    assert.equal(fs.existsSync(unrelated), true, 'arquivos fora do padrao ficam intactos');
  } finally {
    if (savedTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = savedTemp;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('startup: TEMP ilegivel nao derruba o boot na varredura de diagnosticos', async () => {
  const tmp = resetHolder();
  const savedTemp = process.env.TEMP;
  try {
    const blocker = path.join(tmp, 'temp-blocker');
    fs.writeFileSync(blocker, 'x', 'utf8');
    process.env.TEMP = blocker;
    const boot = new ApplicationBootstrap(ROOT, FakeEngine);
    await boot.start();
    assert.equal(holder.quitCalls, 0);
    assert.equal(holder.windowCount, 1);
  } finally {
    if (savedTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = savedTemp;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('startup: varredura arquiva diagnostico de boot falho anterior na pasta de logs', async () => {
  const tmp = resetHolder();
  const savedTemp = process.env.TEMP;
  try {
    const fixtureTmp = path.join(tmp, 'temp');
    fs.mkdirSync(fixtureTmp, { recursive: true });
    const dead = path.join(fixtureTmp, 'televault-startup-diagnostics-987654.log');
    fs.writeFileSync(dead, '[startup] Falha crítica na inicialização inicial: ENOTDIR blocker\n', 'utf8');
    process.env.TEMP = fixtureTmp;
    const boot = new ApplicationBootstrap(ROOT, FakeEngine);
    await boot.start();
    assert.equal(holder.quitCalls, 0);
    assert.equal(fs.existsSync(dead), false, 'arquivo solto no TEMP sai na varredura');
    const archived = path.join(resolveDataDir(holder.userDataDir), 'logs', 'televault-startup-diagnostics-987654.log');
    assert.ok(fs.existsSync(archived), 'diagnostico do boot falho arquivado na pasta de logs');
    assert.ok(fs.readFileSync(archived, 'utf8').includes('Falha crítica'), 'conteudo preservado no arquivo');
  } finally {
    if (savedTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = savedTemp;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('startup: colisao no destino da varredura pousa no proximo sufixo e limpa a fonte', async () => {
  const tmp = resetHolder();
  const savedTemp = process.env.TEMP;
  try {
    const fixtureTmp = path.join(tmp, 'temp');
    fs.mkdirSync(fixtureTmp, { recursive: true });
    const dead = path.join(fixtureTmp, 'televault-startup-diagnostics-987654.log');
    fs.writeFileSync(dead, 'diagnostico do boot morto\n', 'utf8');
    const logsDir = path.join(resolveDataDir(holder.userDataDir), 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const preExisting = path.join(logsDir, 'televault-startup-diagnostics-987654.log');
    fs.writeFileSync(preExisting, 'arquivo anterior\n', 'utf8');
    process.env.TEMP = fixtureTmp;
    const boot = new ApplicationBootstrap(ROOT, FakeEngine);
    await boot.start();
    assert.equal(holder.quitCalls, 0);
    assert.equal(holder.windowCount, 1);
    assert.equal(fs.existsSync(dead), false, 'fonte sai apos escrita completa no proximo sufixo');
    assert.match(fs.readFileSync(preExisting, 'utf8'), /arquivo anterior/);
    const landed = path.join(logsDir, 'televault-startup-diagnostics-987654-2.log');
    assert.ok(fs.existsSync(landed), 'copia pousa no sufixo -2');
    assert.match(fs.readFileSync(landed, 'utf8'), /diagnostico do boot morto/);
  } finally {
    if (savedTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = savedTemp;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('startup: diagnostico morto com mtime antigo arquiva fresco e sobrevive ao prune do mesmo boot', async () => {
  const tmp = resetHolder();
  const savedTemp = process.env.TEMP;
  try {
    const fixtureTmp = path.join(tmp, 'temp');
    fs.mkdirSync(fixtureTmp, { recursive: true });
    const dead = path.join(fixtureTmp, 'televault-startup-diagnostics-987654.log');
    fs.writeFileSync(dead, 'diagnostico velho de boot falho\n', 'utf8');
    const oldTime = new Date(Date.now() - 30 * 86_400_000);
    fs.utimesSync(dead, oldTime, oldTime);
    process.env.TEMP = fixtureTmp;
    const boot = new ApplicationBootstrap(ROOT, FakeEngine);
    await boot.start();
    assert.equal(holder.quitCalls, 0);
    const dataDir = resolveDataDir(holder.userDataDir);
    const archived = path.join(dataDir, 'logs', 'televault-startup-diagnostics-987654.log');
    assert.ok(fs.existsSync(archived), 'arquivado apesar do mtime antigo da fonte');
    assert.ok(fs.statSync(archived).mtimeMs > Date.now() - 60_000, 'copia nasce com mtime fresco');
    const { FileLogger } = require('../src/main/file-logger');
    new FileLogger({ logDir: path.join(dataDir, 'logs'), prefix: 'main', retentionDays: 14 });
    assert.ok(fs.existsSync(archived), 'prune posterior nao apaga arquivo fresco do proprio boot');
    assert.ok(fs.readFileSync(archived, 'utf8').includes('diagnostico velho'));
  } finally {
    if (savedTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = savedTemp;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('startup: fallback pre-cheio perto do teto preserva a mensagem critica inteira', async () => {
  const tmp = resetHolder();
  try {
    const blocker = path.join(tmp, 'blocker');
    fs.writeFileSync(blocker, 'x', 'utf8');
    holder.userDataDir = path.join(blocker, 'userData');
    const fallbackFile = path.join(tmp, 'emergency-startup.log');
    const fallback = createBoundedStartupFallback(fallbackFile);
    const filler = 'x'.repeat(500);
    while (!fs.existsSync(fallbackFile) || fs.statSync(fallbackFile).size < 15_000) {
      fallback.log(filler);
      await fallback.flush();
    }
    const boot = new ApplicationBootstrap(ROOT, FakeEngine, [], fallback.clear, fallback.log);
    await boot.start();
    await fallback.flush();
    assert.equal(holder.quitCalls, 1, 'processo sai por quit controlado');
    assert.equal(holder.windowCount, 0);
    const emergency = fs.readFileSync(fallbackFile, 'utf8');
    assert.ok(emergency.includes('Falha crítica na inicialização inicial'), 'linha critica sobrevive ao teto');
    assert.ok(emergency.includes('ENOTDIR'), 'mensagem principal inteira apos o overflow');
    assert.ok(emergency.includes('dados'), 'caminho do erro preservado ate o fim da mensagem');
    assert.ok(fs.statSync(fallbackFile).size <= 16_384 + 600, 'arquivo segue limitado pelo teto');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('startup: varredura com destino cheio ate -100 mantem a fonte no TEMP e o boot completa', async () => {
  const tmp = resetHolder();
  const savedTemp = process.env.TEMP;
  try {
    const fixtureTmp = path.join(tmp, 'temp');
    fs.mkdirSync(fixtureTmp, { recursive: true });
    const dead = path.join(fixtureTmp, 'televault-startup-diagnostics-987654.log');
    fs.writeFileSync(dead, 'diagnostico do boot morto\n', 'utf8');
    const logsDir = path.join(resolveDataDir(holder.userDataDir), 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'televault-startup-diagnostics-987654.log'), 'semente-base\n', 'utf8');
    for (let n = 2; n <= 100; n += 1) {
      fs.writeFileSync(path.join(logsDir, `televault-startup-diagnostics-987654-${n}.log`), `semente-${n}\n`, 'utf8');
    }
    process.env.TEMP = fixtureTmp;
    const boot = new ApplicationBootstrap(ROOT, FakeEngine);
    await boot.start();
    assert.equal(holder.quitCalls, 0);
    assert.equal(holder.windowCount, 1);
    assert.equal(fs.existsSync(dead), true, 'fonte fica para o proximo boot');
    assert.match(fs.readFileSync(path.join(logsDir, 'televault-startup-diagnostics-987654-100.log'), 'utf8'), /semente-100/);
    const bootLogs = readAllLogs(resolveDataDir(holder.userDataDir));
    assert.ok(bootLogs.includes('televault-startup-diagnostics-987654.log'), 'log nomeia o arquivo mantido no TEMP');
    assert.ok(bootLogs.includes('TEMP'), 'log nomeia o TEMP como destino do resto');
  } finally {
    if (savedTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = savedTemp;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('startup: varredura pousa no sufixo -100 quando ele e o unico livre', async () => {
  const tmp = resetHolder();
  const savedTemp = process.env.TEMP;
  try {
    const fixtureTmp = path.join(tmp, 'temp');
    fs.mkdirSync(fixtureTmp, { recursive: true });
    const dead = path.join(fixtureTmp, 'televault-startup-diagnostics-987654.log');
    fs.writeFileSync(dead, 'diagnostico do boot morto\n', 'utf8');
    const logsDir = path.join(resolveDataDir(holder.userDataDir), 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const baseSeed = path.join(logsDir, 'televault-startup-diagnostics-987654.log');
    fs.writeFileSync(baseSeed, 'semente-base\n', 'utf8');
    for (let n = 2; n <= 99; n += 1) {
      fs.writeFileSync(path.join(logsDir, `televault-startup-diagnostics-987654-${n}.log`), `semente-${n}\n`, 'utf8');
    }
    process.env.TEMP = fixtureTmp;
    const boot = new ApplicationBootstrap(ROOT, FakeEngine);
    await boot.start();
    assert.equal(holder.quitCalls, 0);
    assert.equal(holder.windowCount, 1);
    assert.equal(fs.existsSync(dead), false, 'fonte sai apos pousar no -100');
    assert.match(fs.readFileSync(path.join(logsDir, 'televault-startup-diagnostics-987654-100.log'), 'utf8'), /diagnostico do boot morto/);
    assert.match(fs.readFileSync(baseSeed, 'utf8'), /semente-base/);
  } finally {
    if (savedTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = savedTemp;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('startup: irmao -2 por diretorio na varredura segue para o -3 sem tocar no diretorio', async () => {
  const tmp = resetHolder();
  const savedTemp = process.env.TEMP;
  try {
    const fixtureTmp = path.join(tmp, 'temp');
    fs.mkdirSync(fixtureTmp, { recursive: true });
    const dead = path.join(fixtureTmp, 'televault-startup-diagnostics-987654.log');
    fs.writeFileSync(dead, 'diagnostico do boot morto\n', 'utf8');
    const logsDir = path.join(resolveDataDir(holder.userDataDir), 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'televault-startup-diagnostics-987654.log'), 'semente-base\n', 'utf8');
    fs.mkdirSync(path.join(logsDir, 'televault-startup-diagnostics-987654-2.log'));
    process.env.TEMP = fixtureTmp;
    const boot = new ApplicationBootstrap(ROOT, FakeEngine);
    await boot.start();
    assert.equal(holder.quitCalls, 0);
    assert.equal(holder.windowCount, 1);
    assert.equal(fs.existsSync(dead), false);
    assert.match(fs.readFileSync(path.join(logsDir, 'televault-startup-diagnostics-987654-3.log'), 'utf8'), /diagnostico do boot morto/);
    assert.equal(fs.statSync(path.join(logsDir, 'televault-startup-diagnostics-987654-2.log')).isDirectory(), true);
  } finally {
    if (savedTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = savedTemp;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('startup: varredura com destino cheio e fonte ilegivel engole as duas falhas e nomeia o resto no log', async () => {
  const tmp = resetHolder();
  const savedTemp = process.env.TEMP;
  try {
    const fixtureTmp = path.join(tmp, 'temp');
    fs.mkdirSync(fixtureTmp, { recursive: true });
    const deadDir = path.join(fixtureTmp, 'televault-startup-diagnostics-987654.log');
    fs.mkdirSync(deadDir, { recursive: true });
    const logsDir = path.join(resolveDataDir(holder.userDataDir), 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'televault-startup-diagnostics-987654.log'), 'semente-base\n', 'utf8');
    for (let n = 2; n <= 100; n += 1) {
      fs.writeFileSync(path.join(logsDir, `televault-startup-diagnostics-987654-${n}.log`), `semente-${n}\n`, 'utf8');
    }
    process.env.TEMP = fixtureTmp;
    const boot = new ApplicationBootstrap(ROOT, FakeEngine);
    await boot.start();
    assert.equal(holder.quitCalls, 0);
    assert.equal(holder.windowCount, 1);
    assert.equal(fs.existsSync(deadDir), true, 'fonte ilegível fica para o próximo boot');
    const bootLogs = readAllLogs(resolveDataDir(holder.userDataDir));
    assert.ok(bootLogs.includes('televault-startup-diagnostics-987654.log'), 'log nomeia o resto');
    assert.ok(bootLogs.includes('TEMP'), 'log nomeia o TEMP como destino do resto');
  } finally {
    if (savedTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = savedTemp;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
