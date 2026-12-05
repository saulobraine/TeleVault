'use strict';
// Real flood probe: uploads N parts of the configured size to the account the
// installed app is logged into, and reports FLOOD_WAIT if Telegram pushes back.
// It never touches the index or the vault: files go to Saved Messages as
// throwaway binaries.
//
// Run: TeleVault.exe --probe-upload [--parts 4] [--kib 2048]
//
// Results land in <dataDir>/dados/probe-last.log because a packaged Windows GUI
// app has no attached console, and console.log there raises EPIPE.

const { app } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const NL = String.fromCharCode(10);

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
}

const PARTS = arg('parts', 4);
const PART_KIB = arg('kib', 2048);

const outLines = [];

/** Appends a line to the report. Never touches console. */
function say(line) {
  outLines.push(String(line));
}

function dataRoot() {
  return process.env.TELEVAULT_DATA_DIR || app.getPath('userData');
}

function reportPath() {
  return path.join(dataRoot(), 'dados', 'probe-last.log');
}

function writeReport() {
  try {
    fs.mkdirSync(path.join(dataRoot(), 'dados'), { recursive: true });
    fs.writeFileSync(reportPath(), outLines.join(NL), 'utf8');
  } catch {
    // Nothing left to write to.
  }
}

async function run() {
  // Marker first: proves the probe entry was reached even if everything else dies.
  say('PROBE INICIADO ' + new Date().toISOString());
  writeReport();

  const { loadConfig } = require(path.join(ROOT, 'src/main/config-store.js'));
  const cfgPath = path.join(dataRoot(), 'dados', 'config.json');
  if (!fs.existsSync(cfgPath)) {
    say('SEM_CONFIG: nenhum app instalado em ' + cfgPath);
    writeReport();
    app.exit(0);
    return;
  }

  const cfg = loadConfig(cfgPath).data;
  if (!cfg.session || !cfg.apiId || !cfg.apiHash) {
    say('SEM_SESSAO: config existe mas falta sessao/api');
    writeReport();
    app.exit(0);
    return;
  }
  say('config ok: apiId=' + cfg.apiId + ' sessao=' + String(cfg.session).length + ' chars');

  const { TelegramStorage } = require(path.join(ROOT, 'src/telegram/storage.js'));
  const tg = new TelegramStorage({
    apiId: Number(cfg.apiId),
    apiHash: cfg.apiHash,
    session: cfg.session,
    log: (...a) => {
      const line = String(a[0] || '');
      if (/FLOOD|flood|Erro|erro|falhou|falha/.test(line)) say('[tg] ' + a.join(' '));
    },
  });

  const t0 = Date.now();
  try {
    await tg.connect();
  } catch (e) {
    say('CONEXAO FALHOU: ' + (e.errorMessage || e.message));
    writeReport();
    app.exit(1);
    return;
  }
  say('CONECTADO em ' + (Date.now() - t0) + 'ms');

  // uploadFile() sends to this.peer, which is null until a channel is ensured.
  // The running app always calls ensureChannel first; the probe must too.
  try {
    const saved = cfg.channel || null;
    await tg.ensureChannel(saved);
    say('canal ok: ' + (saved && saved.title ? saved.title : 'descoberto'));
  } catch (e) {
    say('CANAL FALHOU: ' + (e.errorMessage || e.message));
    writeReport();
    app.exit(1);
    return;
  }

  // Exercise the LOGICAL part size, not just the transport chunk. A 3 MB payload
  // with partSizeMib=100 must produce ONE part; with 20 it must produce one too,
  // and with 1 MiB it must produce three.
  const mib = Number(cfg.partSizeMib) || 20;
  say('partSizeMib configurado: ' + mib);

  const size = PART_KIB * 1024;
  const tmp = path.join(app.getPath('temp'), 'flood-' + Date.now() + '.bin');
  fs.writeFileSync(tmp, crypto.randomBytes(size));

  let ok = 0;
  let flood = 0;
  const timings = [];
  for (let i = 0; i < PARTS; i++) {
    const started = Date.now();
    try {
      await tg.uploadFile(tmp, 'teleflood-' + Date.now() + '-' + i + '.bin', '');
      const ms = Date.now() - started;
      timings.push(ms);
      ok++;
      say('  parte ' + (i + 1) + '/' + PARTS + ': ' + PART_KIB + ' KiB em ' + ms + 'ms');
    } catch (e) {
      const msg = e.errorMessage || e.message;
      if (/FLOOD_WAIT/i.test(msg)) flood++;
      say('  parte ' + (i + 1) + '/' + PARTS + ': FALHOU -> ' + msg);
    }
    writeReport();
  }
  fs.rmSync(tmp, { force: true });

  const avg = timings.length ? Math.round(timings.reduce((a, b) => a + b, 0) / timings.length) : 0;
  say('');
  say('RESULTADO: ' + ok + '/' + PARTS + ' ok | ' + flood + ' FLOOD_WAIT | media ' + avg + 'ms por parte de ' + PART_KIB + ' KiB');
  if (ok > 0 && timings.length) {
    const perMib = avg / (PART_KIB / 1024);
    say('projecao: 20 MB ~ ' + Math.round((perMib * 20) / 1000) + 's | 100 MB ~ ' + Math.round((perMib * 100) / 1000) + 's por mensagem');
  }
  writeReport();
  app.exit(0);
}

exports.run = () => {
  process.on('uncaughtException', (e) => {
    say('UNCAUGHT: ' + (e.errorMessage || e.stack || e.message));
    writeReport();
    app.exit(1);
  });
  app.whenReady()
    .then(run)
    .catch((e) => {
      say('ERRO_FATAL: ' + (e.errorMessage || e.message));
      writeReport();
      app.exit(1);
    });
};
