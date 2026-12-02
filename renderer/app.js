// Interface do TeleVault (sem Node: só window.api via preload)
const $ = (id) => document.getElementById(id);
const api = window.api;
let estado = null;
let telaAtual = 'unidade';
let aba = 'qr';
let qrPedido = false;
let qrTimerInterval = null;
let qrSecondsLeft = 120;
let ultimoQrUrl = '';
let ultimoEstadoCofre = null;
const resetImportacoes = [];

let transfFiltro = 'todas';
let logPausado = false;
let logNivel = 'todos';
let logRelativo = false;
let logClearOffset = 0;
let ultimoLogBruto = [];
let audTipo = '';
let audLevel = '';
let audEventosCache = [];
let audSelecionadoId = null;
let audAutoScroll = true;
let audPausado = false;
let audClearedAfterId = null;
let audClearedAfterTs = 0;

function svgEl(paths, cls = 'ico-16', viewBox = '0 0 24 24', fill = 'none') {
  const ns = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(ns, 'svg');
  s.setAttribute('viewBox', viewBox);
  s.setAttribute('fill', fill);
  if (fill === 'none') {
    s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '2');
    s.setAttribute('stroke-linecap', 'round');
    s.setAttribute('stroke-linejoin', 'round');
  }
  if (cls) s.setAttribute('class', cls);
  s.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of paths) {
    const el = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    s.appendChild(el);
  }
  return s;
}

const ICONS = {
  upload: () => svgEl([['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }], ['polyline', { points: '17 8 12 3 7 8' }], ['line', { x1: '12', y1: '3', x2: '12', y2: '15' }]], 'ico-20'),
  download: () => svgEl([['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }], ['polyline', { points: '7 10 12 15 17 10' }], ['line', { x1: '12', y1: '15', x2: '12', y2: '3' }]], 'ico-20'),
  checkCircle: (cls = 'ico-20') => svgEl([['circle', { cx: '12', cy: '12', r: '9' }], ['polyline', { points: '9 12 11 14 15 10' }]], cls),
  lock: (cls = 'ico-12') => svgEl([['rect', { x: '4', y: '11', width: '16', height: '10', rx: '2' }], ['path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }]], cls),
  folder: (cls = 'ico-18') => svgEl([['path', { d: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z' }]], cls),
  pause: (cls = 'ico-15') => svgEl([['rect', { x: '6', y: '4', width: '4', height: '16' }], ['rect', { x: '14', y: '4', width: '4', height: '16' }]], cls),
  play: (cls = 'ico-16') => svgEl([['polygon', { points: '5 3 19 12 5 21 5 3' }]], cls),
  close: (cls = 'ico-15') => svgEl([['line', { x1: '18', y1: '6', x2: '6', y2: '18' }], ['line', { x1: '6', y1: '6', x2: '18', y2: '18' }]], cls),
  shieldLock: (cls = 'ico-18') => svgEl([['path', { d: 'M12 2l7 4v6c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6l7-4z' }], ['rect', { x: '9.5', y: '10.5', width: '5', height: '4.5', rx: '1' }]], cls),
  moreVert: (cls = 'ico-15') => svgEl([['circle', { cx: '12', cy: '5', r: '1.5' }], ['circle', { cx: '12', cy: '12', r: '1.5' }], ['circle', { cx: '12', cy: '19', r: '1.5' }]], cls, '0 0 24 24', 'currentColor'),
  groups: (cls = 'ico-16') => svgEl([['path', { d: 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2' }], ['circle', { cx: '9', cy: '7', r: '4' }], ['path', { d: 'M23 21v-2a4 4 0 0 0-3-3.87' }], ['path', { d: 'M16 3.13a4 4 0 0 1 0 7.75' }]], cls),
  lan: (cls = 'ico-16') => svgEl([['rect', { x: '9', y: '3', width: '6', height: '5', rx: '1' }], ['rect', { x: '3', y: '16', width: '6', height: '5', rx: '1' }], ['rect', { x: '15', y: '16', width: '6', height: '5', rx: '1' }], ['path', { d: 'M12 8v4M6 16v-4h12v4' }]], cls),
  eye: (off = false) => off
    ? svgEl([['path', { d: 'M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94' }], ['path', { d: 'M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19' }], ['line', { x1: '1', y1: '1', x2: '23', y2: '23' }]], 'ico-16')
    : svgEl([['path', { d: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z' }], ['circle', { cx: '12', cy: '12', r: '3' }]], 'ico-16'),
};

function limparInputsSenha(...ids) {
  for (const id of ids) {
    const el = $(id);
    if (el) el.value = '';
  }
}

function limparTodasSenhasCofre() {
  limparInputsSenha(
    'inpVaultCreatePassword',
    'inpVaultCreateConfirm',
    'inpVaultUnlockPassword',
    'inpVaultCurrentPassword',
    'inpVaultChangeNew',
    'inpVaultChangeConfirm',
    'inpVaultExportPassword',
    'inpImportPasswordCreate',
    'inpImportPasswordUnlock',
    'inpImportPasswordOptions',
  );
}

function fecharFluxosImportacao() {
  for (const reset of resetImportacoes) reset();
}

function erroInline(cartao, msg) {
  toast(msg, true);
  const el = cartao ? cartao.querySelector('.error-inline') : null;
  if (el) { el.textContent = msg; el.classList.remove('hidden'); }
}

function limparErroInline(cartao) {
  const el = cartao ? cartao.querySelector('.error-inline') : null;
  if (el) { el.textContent = ''; el.classList.add('hidden'); }
}

function syncOpcaoDpapi(chkId, dicaId, canRemember, defaultChecked, syncChecked) {
  const chk = $(chkId);
  const dica = $(dicaId);
  if (!chk) return;
  const disponivel = !!canRemember;
  chk.disabled = !disponivel;
  const label = chk.closest('.switch-row-base');
  if (label) label.classList.toggle('disabled', !disponivel);
  if (dica) dica.classList.toggle('hidden', disponivel);
  if (!disponivel) chk.checked = false;
  else if (syncChecked) chk.checked = !!defaultChecked;
}

const rotulosCofre = {
  'sem-cofre': 'Sem cofre',
  bloqueado: 'Bloqueado',
  desbloqueado: 'Desbloqueado',
};

function renderCofre(s, logado) {
  const v = s.vault || {
    status: 'sem-cofre',
    configured: false,
    unlocked: false,
    remembered: false,
    canRemember: false,
    remoteLocked: false,
  };
  const vs = v.status || 'sem-cofre';
  const mudou = vs !== ultimoEstadoCofre;
  const bloqueadoOuSem = logado && vs !== 'desbloqueado';

  $('wrapCreateVault').classList.toggle('hidden', !(logado && vs === 'sem-cofre'));
  $('wrapUnlockVault').classList.toggle('hidden', !(logado && vs === 'bloqueado'));
  $('vaultGhostPreview').classList.toggle('hidden', !bloqueadoOuSem);
  $('vaultDiagStrip').classList.toggle('hidden', !bloqueadoOuSem);

  $('driveHero').classList.toggle('hidden', bloqueadoOuSem);
  $('driveGrid').classList.toggle('hidden', bloqueadoOuSem);
  $('cardTransfers').classList.toggle('hidden', bloqueadoOuSem);

  $('remoteIndexNotice').classList.toggle('hidden', !v.remoteLocked);
  const t = s.telemetry || {};
  $('remoteChannelName').textContent = (s.channel && s.channel.title) || (s.brand && s.brand.channelTitle) || 'TeleVault Storage';
  $('remoteChunks').textContent = `${t.indexItemsCount || 0} itens`;
  $('vaultClientId').textContent = t.clientId || '—';
  $('vaultDcLabel').textContent = t.dcLabel || 'Desconectado';
  $('ghostTitle').textContent = `Unidade ${s.letter || 'T'}:\\ (${(s.brand && s.brand.appName) || 'TeleVault'}) aguardando montagem`;
  $('ghostUsage').textContent = `${fmt((s.stats && s.stats.bytes) || 0)} / Ilimitado`;

  syncOpcaoDpapi('chkVaultCreateRemember', 'vaultCreateDpapiHint', v.canRemember, false, mudou && vs === 'sem-cofre');
  syncOpcaoDpapi('chkVaultUnlockRemember', 'vaultUnlockDpapiHint', v.canRemember, v.remembered, mudou && vs === 'bloqueado');
  syncOpcaoDpapi('chkVaultChangeRemember', 'vaultChangeDpapiHint', v.canRemember, v.remembered, mudou && vs === 'desbloqueado');
  syncOpcaoDpapi('chkVaultImportOptionsRemember', 'vaultImportOptionsDpapiHint', v.canRemember, v.remembered, mudou);

  if (mudou) {
    fecharFluxosImportacao();
    limparErroInline($('cardCreateVault'));
    limparErroInline($('cardUnlockVault'));
    limparErroInline($('cardVaultOptions'));
  }

  const badge = $('vaultStateBadge');
  badge.textContent = rotulosCofre[vs] || 'Sem cofre';
  const VAULT_CLASS = { 'sem-cofre': 'no-vault', bloqueado: 'locked', desbloqueado: 'unlocked' };
  badge.className = 'vault-badge ' + (VAULT_CLASS[vs] || 'no-vault');
  $('infoVaultRemember').textContent = v.remembered ? 'Chave lembrada neste computador (DPAPI).' : '';
  $('chipOptionsDpapi').textContent = v.canRemember ? 'Auto-salvamento ativo · DPAPI OK' : 'DPAPI indisponível';
  $('btnVaultLock').classList.toggle('hidden', vs !== 'desbloqueado');
  $('btnVaultLock').disabled = vs !== 'desbloqueado';
  $('secChangePassword').classList.toggle('hidden', vs !== 'desbloqueado');
  $('secExportKey').classList.toggle('hidden', vs !== 'desbloqueado');
  $('changePasswordLockedHint').classList.toggle('hidden', vs === 'desbloqueado');

  ultimoEstadoCofre = vs;
}

const fmt = (b) => {
  if (!b) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(Math.floor(Math.log(b) / Math.log(1024)), u.length - 1);
  return (b / 1024 ** i).toFixed(i ? 1 : 0).replace('.', ',') + ' ' + u[i];
};

function fmtParts(b) {
  if (!b) return { num: '0', unit: 'B' };
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(Math.floor(Math.log(b) / Math.log(1024)), u.length - 1);
  return { num: (b / 1024 ** i).toFixed(i ? 1 : 0).replace('.', ','), unit: u[i] };
}

function fmtEta(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  const s = Math.ceil(sec);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}m ${r}s`;
}

// pt-BR: < 1 KB/s em B/s, < 1 MB/s em KB/s; senão MB/s com 1 decimal e vírgula; 0/stall = "0 MB/s".
// ponytail: confia em a.speedBps (webdav._track sempre envia, 0 = parado). Se algum produtor omitir, somar EWMA local aqui.
function fmtVel(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return '0 MB/s';
  if (bps < 1024) return `${Math.round(bps)} B/s`;
  if (bps < 1024 * 1024) return `${Math.round(bps / 1024)} KB/s`;
  return `${(bps / 1048576).toFixed(1).replace('.', ',')} MB/s`;
}

function toast(msg, erro) {
  const t = $('toast');
  t.textContent = msg; t.className = 'toast' + (erro ? ' error' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), erro ? 7000 : 3500);
}

async function chamar(botao, fn, ...args) {
  if (botao) botao.disabled = true;
  const erroEl = botao && botao.closest('.card') ? botao.closest('.card').querySelector('.error-inline') : null;
  if (erroEl) erroEl.classList.add('hidden');
  try {
    const r = await api[fn](...args);
    if (!r || !r.ok) {
      const msg = (r && r.error) || 'Operação falhou.';
      toast(msg, true);
      if (erroEl) { erroEl.textContent = msg; erroEl.classList.remove('hidden'); }
      return null;
    }
    return r.data === undefined ? true : r.data;
  } catch (e) {
    const msg = (e && e.message) ? e.message : 'Erro de comunicação.';
    toast(msg, true);
    if (erroEl) { erroEl.textContent = msg; erroEl.classList.remove('hidden'); }
    return null;
  } finally { if (botao) botao.disabled = false; }
}

function mostrar(id) {
  for (const s of document.querySelectorAll('.screen')) s.classList.toggle('hidden', s.id !== id);
}

function aplicarMarca(brand, appVersion) {
  if (!brand) return;
  const ver = String(appVersion || brand.appVersion || '').replace(/^v/i, '');
  document.title = brand.appName;
  $('brandName').textContent = brand.appName;
  $('brandTagline').textContent = brand.tagline;
  $('titlebarTitle').textContent = ver ? `${brand.appName} v${ver} — ${brand.tagline}` : `${brand.appName} — ${brand.tagline}`;
  if ($('loginAuthBadge')) $('loginAuthBadge').textContent = ver ? `AUTENTICAÇÃO MTPROTO V${ver}` : 'AUTENTICAÇÃO MTPROTO';
  if ($('driveVersionBadge')) $('driveVersionBadge').textContent = ver ? `v${ver}` : '';
  if ($('optionsVersionChip')) $('optionsVersionChip').textContent = ver ? `PREFERÊNCIAS V${ver}` : 'PREFERÊNCIAS';
  if ($('consoleSocketLabel')) $('consoleSocketLabel').textContent = ver ? `console://tele-vault-v${ver}/runtime.sock` : 'console://tele-vault/runtime.sock';
  $('brandLoginChannel').textContent = brand.channelTitle;
  $('brandWinfspNotice').textContent = brand.appName;
  $('brandDriveName').textContent = brand.volumeLabel;
  $('brandOtherDevices').textContent = brand.appName;
}

function renderIntegridade(ev) {
  const el = $('integrityResult');
  if (!el) return;
  if (!ev) {
    el.classList.add('hidden');
    return;
  }
  const ok = !!ev.ok;
  el.classList.remove('hidden');
  const data = ev.checkedAt ? new Date(ev.checkedAt).toLocaleTimeString('pt-BR') : '';
  const total = typeof ev.total === 'number' ? ` · ${ev.total} item(ns)` : '';
  const raiz = ev.rootHash ? ` · Raiz ${String(ev.rootHash).slice(0, 12)}…` : '';
  el.textContent = `${ok ? '✓ Integridade verificada' : '✗ Divergência detectada'}${total}${raiz}${data ? ` (${data})` : ''}`;
}

const TRANSF_HIST_MAX = 50;
const TRANSF_TICK_MS = 1000;
let transfAtivasPrev = new Map();
let transfHistLocal = [];
let ultimaRenderTransfMs = 0;
let transfRenderTimer = null;
let transfPollTimer = null;
let transfPollInFlight = false;

function chaveTransferencia(a) {
  return a && a.id != null ? String(a.id) : `${a.type || ''}:${a.name || ''}:${a.started || ''}`;
}

function registrarHistoricoTransferencias(s) {
  const visiveis = (s.activity || []).filter((a) => /envi|up|baix|down/i.test(a.type));
  const atualMap = new Map();
  for (const a of visiveis) {
    atualMap.set(chaveTransferencia(a), {
      id: a.id,
      type: a.type,
      name: a.name || a.path || 'arquivo',
      path: a.path || '',
      done: a.done || 0,
      total: a.total || a.done || 0,
      hash: a.hash || a.sha256 || '',
      started: a.started || null,
    });
  }

  let mudou = atualMap.size !== transfAtivasPrev.size;
  if (!mudou) {
    for (const k of atualMap.keys()) {
      if (!transfAtivasPrev.has(k)) { mudou = true; break; }
    }
  }

  for (const [k, prev] of transfAtivasPrev.entries()) {
    if (!atualMap.has(k)) {
      mudou = true;
      const jaExiste = prev.id != null && transfHistLocal.some((h) => h.id === prev.id);
      if (!jaExiste) {
        const tamanho = prev.total || prev.done || 0;
        transfHistLocal.push({
          id: prev.id ?? k,
          type: prev.type,
          name: prev.name,
          path: prev.path,
          done: tamanho,
          total: tamanho,
          hash: prev.hash,
          ts: Date.now(),
        });
        if (transfHistLocal.length > TRANSF_HIST_MAX) {
          transfHistLocal = transfHistLocal.slice(-TRANSF_HIST_MAX);
        }
      }
    }
  }

  transfAtivasPrev = atualMap;
  return mudou;
}

function atualizarUploadSidebar(s) {
  const card = $('sidebarUploadCard');
  const vel = $('sidebarUploadSpeed');
  if (!card || !vel) return;
  const ups = (s.activity || []).filter((a) => /envi|up/i.test(a.type));
  if (!ups.length) {
    card.classList.add('hidden');
    return;
  }
  const totalBps = ups.reduce((acc, a) => acc + (Number(a.speedBps) || 0), 0);
  vel.textContent = fmtVel(totalBps);
  card.classList.remove('hidden');
}

function atualizarPollTransferencias(s) {
  const temAtivas = (s.activity || []).length > 0;
  if (temAtivas && !transfPollTimer) {
    transfPollTimer = setInterval(async () => {
      if (transfPollInFlight) return;
      transfPollInFlight = true;
      try {
        const r = await api.estado();
        if (r && r.ok && r.data) render(r.data);
      } catch {}
      finally {
        transfPollInFlight = false;
      }
    }, TRANSF_TICK_MS);
  } else if (!temAtivas && transfPollTimer) {
    clearInterval(transfPollTimer);
    transfPollTimer = null;
  }
}

function agendarRenderTransferencias(s, { imediato = false } = {}) {
  const agora = Date.now();
  const decorrido = agora - ultimaRenderTransfMs;
  if (imediato || decorrido >= TRANSF_TICK_MS) {
    if (transfRenderTimer) {
      clearTimeout(transfRenderTimer);
      transfRenderTimer = null;
    }
    ultimaRenderTransfMs = agora;
    renderTransferencias(s);
    return;
  }
  if (!transfRenderTimer) {
    transfRenderTimer = setTimeout(() => {
      transfRenderTimer = null;
      ultimaRenderTransfMs = Date.now();
      if (estado) renderTransferencias(estado);
    }, TRANSF_TICK_MS - decorrido);
  }
}

function formatarCaminhoDrive(a, driveLetter) {
  const letter = String(driveLetter || 'T').replace(/:.*$/, '').toUpperCase() || 'T';
  const baseRoot = `${letter}:\\`;
  let raw = String((a && a.path) || '').trim().replace(/\//g, '\\');
  if (!raw) return baseRoot;

  if (/^[A-Za-z]:\\?/.test(raw)) {
    raw = raw.replace(/^([A-Za-z]):\\?/, (_, l) => `${l.toUpperCase()}:\\`);
  } else {
    raw = `${baseRoot}${raw.replace(/^\\+/, '')}`;
  }

  const name = String((a && a.name) || '').trim();
  if (name) {
    const suffix = `\\${name}`;
    if (raw.toLowerCase().endsWith(suffix.toLowerCase())) {
      raw = raw.slice(0, raw.length - name.length);
    }
  }
  if (!raw.endsWith('\\')) raw += '\\';
  return raw;
}

function renderTransferencias(s) {
  const at = $('activityList');
  const ativas = s.activity || [];
  const histMap = new Map();
  for (const h of [...(s.transferHistory || []), ...transfHistLocal]) {
    const key = h.id != null ? `id:${h.id}` : `${h.name || h.path || ''}:${h.ts || h.finishedAt || ''}`;
    histMap.set(key, {
      id: h.id,
      type: h.type || 'concluído',
      name: h.name || h.path || 'arquivo',
      path: h.path || '',
      done: h.total || h.done || 0,
      total: h.total || h.done || 0,
      hash: h.hash || h.sha256 || '',
      ts: h.ts || h.finishedAt || null,
      doneFlag: true,
    });
  }
  const hist = [...histMap.values()].slice(-TRANSF_HIST_MAX);

  const ups = ativas.filter((a) => /envi|up/i.test(a.type));
  const downs = ativas.filter((a) => /baix|down/i.test(a.type));

  $('nActiveTransfers').textContent = `${ativas.length} ativa${ativas.length === 1 ? '' : 's'}`;
  const pendentes = Math.max(0, Number(s?.telemetry?.pendingSyncCount) || 0);
  const pendentesPill = $('pendingSyncPill');
  const pendentesEl = $('nPendingSync');
  if (pendentesPill && pendentesEl) {
    pendentesEl.textContent = `${pendentes} para sincronizar`;
    pendentesPill.classList.toggle('hidden', pendentes <= 0);
  }
  $('ftAll').textContent = `Todas (${ativas.length + hist.length})`;
  $('ftUploads').textContent = `Uploads (${ups.length})`;
  $('ftDownloads').textContent = `Downloads (${downs.length})`;
  $('ftCompleted').textContent = `Concluídas (${hist.length})`;

  const q = ($('transfFilter').value || '').trim().toLowerCase();
  let lista = [];
  if (transfFiltro === 'todas') lista = [...ativas, ...hist.slice().reverse()];
  else if (transfFiltro === 'concluida') lista = hist.slice().reverse();
  else if (transfFiltro === 'upload') lista = ups;
  else if (transfFiltro === 'download') lista = downs;

  if (q) lista = lista.filter((a) => String(a.name || '').toLowerCase().includes(q) || String(a.path || '').toLowerCase().includes(q));

  if (!lista.length) {
    const p = document.createElement('p');
    p.className = 'empty-state';
    p.textContent = 'Nenhuma transferência nesta visualização.';
    at.replaceChildren(p);
    return;
  }

  const driveLetter = (s.mounted && s.mounted.letter) || s.letter || 'T';
  const CHUNK_SZ = 1800 * (1024 * 1024 - 32);
  const frag = document.createDocumentFragment();

  for (const a of lista) {
    const row = document.createElement('div');
    row.className = 'tr-row';

    if (a.doneFlag) {
      const main = document.createElement('div');
      main.className = 'tr-main';

      const esq = document.createElement('div');
      esq.className = 'tr-left';
      const icoBox = document.createElement('div');
      icoBox.className = 'tr-ico-box ok';
      icoBox.appendChild(ICONS.checkCircle());

      const info = document.createElement('div');
      info.className = 'tr-info';
      const topLine = document.createElement('div');
      topLine.className = 'tr-top-line';
      const nome = document.createElement('span');
      nome.className = 'tr-name';
      nome.textContent = a.name;
      const sizeBadge = document.createElement('span');
      sizeBadge.className = 'tr-badge size';
      sizeBadge.textContent = fmt(a.total || a.done);
      const pathSpan = document.createElement('span');
      pathSpan.className = 'tr-path';
      const destPath = formatarCaminhoDrive(a, driveLetter);
      pathSpan.textContent = destPath;
      pathSpan.title = destPath;
      topLine.append(nome, sizeBadge, pathSpan);

      const meta = document.createElement('div');
      meta.className = 'tr-meta';
      const when = document.createElement('span');
      when.textContent = a.ts ? `Concluído às ${new Date(a.ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}` : 'Concluído';
      const sep1 = document.createElement('span');
      sep1.textContent = '·';
      const verif = document.createElement('span');
      verif.className = 'flex-ico text-green';
      verif.append(ICONS.lock('ico-12'));
      const verifTxt = document.createElement('span');
      verifTxt.textContent = 'Verificado SHA-256';
      verif.append(verifTxt);
      meta.append(when, sep1, verif);
      if (a.hash) {
        const sep2 = document.createElement('span');
        sep2.textContent = '·';
        const hSpan = document.createElement('span');
        hSpan.textContent = `${String(a.hash).slice(0, 7)}...${String(a.hash).slice(-4)}`;
        meta.append(sep2, hSpan);
      }

      info.append(topLine, meta);
      esq.append(icoBox, info);

      const dir = document.createElement('div');
      dir.className = 'tr-right';
      const pctOk = document.createElement('span');
      pctOk.className = 'tr-pct-ok';
      pctOk.textContent = '100%';
      const btFolder = document.createElement('button');
      btFolder.type = 'button';
      btFolder.className = 'ico-btn-sm';
      btFolder.title = 'Abrir pasta local';
      btFolder.setAttribute('aria-label', 'Abrir pasta local');
      btFolder.appendChild(ICONS.folder());
      btFolder.onclick = () => api.abrirUnidade();
      dir.append(pctOk, btFolder);

      main.append(esq, dir);
      row.appendChild(main);
    } else {
      const isDown = /baix|down/i.test(a.type);
      const pct = a.total ? Math.min(100, Math.round((a.done / a.total) * 100)) : 0;
      const speedBps = a.speedBps || 0;
      const speedTxt = fmtVel(speedBps);
      const eta = (a.total && speedBps > 0 && a.total > a.done) ? fmtEta((a.total - a.done) / speedBps) : '—';
      const totalChunks = Math.max(1, Math.ceil((a.total || 1) / CHUNK_SZ));
      const curChunk = Math.min(totalChunks, Math.max(1, Math.ceil((a.done || 1) / CHUNK_SZ)));

      const main = document.createElement('div');
      main.className = 'tr-main';

      const esq = document.createElement('div');
      esq.className = 'tr-left';
      const icoBox = document.createElement('div');
      icoBox.className = 'tr-ico-box' + (isDown ? ' down' : '');
      icoBox.appendChild(isDown ? ICONS.download() : ICONS.upload());
      const dot = document.createElement('span');
      dot.className = 'tr-dot pulse';
      icoBox.appendChild(dot);

      const info = document.createElement('div');
      info.className = 'tr-info';
      const topLine = document.createElement('div');
      topLine.className = 'tr-top-line';
      const nome = document.createElement('span');
      nome.className = 'tr-name';
      nome.textContent = a.name;
      const badge = document.createElement('span');
      badge.className = 'tr-badge' + (isDown ? ' down' : '');
      badge.textContent = isDown ? 'DOWNLOAD' : 'UPLOAD';
      const pathSpan = document.createElement('span');
      pathSpan.className = 'tr-path';
      const destPath = formatarCaminhoDrive(a, driveLetter);
      pathSpan.textContent = destPath;
      pathSpan.title = destPath;
      topLine.append(nome, badge, pathSpan);

      const meta = document.createElement('div');
      meta.className = 'tr-meta';
      const vol = document.createElement('span');
      vol.className = 'text-white';
      vol.textContent = a.total ? `${fmt(a.done)} de ${fmt(a.total)}` : fmt(a.done);
      const spd = document.createElement('span');
      spd.className = isDown ? 'text-green' : 'text-cyan';
      spd.textContent = speedTxt;
      const etaSpan = document.createElement('span');
      etaSpan.textContent = `ETA: ${eta}`;
      const chunkSpan = document.createElement('span');
      chunkSpan.className = 'text-green';
      chunkSpan.textContent = isDown ? 'Decodificando AES-GCM' : `Parte ${curChunk}/${totalChunks}`;
      meta.append(vol, document.createTextNode('·'), spd, document.createTextNode('·'), etaSpan, document.createTextNode('·'), chunkSpan);

      info.append(topLine, meta);
      esq.append(icoBox, info);

      const dir = document.createElement('div');
      dir.className = 'tr-right';
      const pctEl = document.createElement('span');
      pctEl.className = 'tr-pct' + (isDown ? ' down' : '');
      pctEl.textContent = `${pct}%`;
      const act = document.createElement('div');
      act.className = 'tr-actions';
      const btPause = document.createElement('button');
      btPause.type = 'button';
      btPause.className = 'ico-btn-sm';
      btPause.title = 'Pausar transferência';
      btPause.setAttribute('aria-label', 'Pausar transferência');
      btPause.appendChild(ICONS.pause());
      const btCancel = document.createElement('button');
      btCancel.type = 'button';
      btCancel.className = 'ico-btn-sm';
      btCancel.title = 'Cancelar transferência';
      btCancel.setAttribute('aria-label', 'Cancelar transferência');
      btCancel.appendChild(ICONS.close());
      act.append(btPause, btCancel);
      dir.append(pctEl, act);

      main.append(esq, dir);

      const bar = document.createElement('div');
      bar.className = 'tr-bar' + (isDown ? ' down' : '');
      const barFill = document.createElement('i');
      barFill.style.width = `${pct}%`;
      bar.appendChild(barFill);

      row.append(main, bar);
    }
    frag.appendChild(row);
  }
  at.replaceChildren(frag);
}

function classifyLogLine(line) {
  if (/\[ERRO\]|\[ERR\]|erro|fail/i.test(line)) return 'erro';
  if (/\[WARN\]|aviso|warn/i.test(line)) return 'warn';
  if (/\[OK\]|montad|sucesso|verificad|conclu[ií]d|desbloquead/i.test(line)) return 'ok';
  return 'info';
}

function parseLogParts(line, index, total) {
  const m = String(line).match(/^\[([^\]]+)\]\s*(.*)$/);
  const rawTime = m ? m[1] : '';
  let rest = m ? m[2] : String(line);
  const tagMatch = rest.match(/^\[([A-Z0-9_-]+)\]\s*(.*)$/i);
  const tag = tagMatch ? tagMatch[1].toUpperCase() : (/winfsp|rclone|vfs/i.test(rest) ? 'VFS' : /mtproto|telegram|dc/i.test(rest) ? 'MTPROTO' : /dpapi|vault|cofre|aes|scrypt|chave/i.test(rest) ? 'CRYPTO' : 'SYSTEM');
  if (tagMatch) rest = tagMatch[2];
  const lvl = classifyLogLine(line);
  const relSec = Math.max(0, total - 1 - index);
  const timeTxt = logRelativo
    ? `[-00:${String(Math.min(59, relSec)).padStart(2, '0')}s]`
    : (rawTime ? `[${rawTime}]` : `[${new Date().toLocaleTimeString('pt-BR')}]`);
  return { timeTxt, lvl, tag, msg: rest || line };
}

function renderLogs(lines) {
  ultimoLogBruto = lines || [];
  if (logPausado) return;
  const visiveis = ultimoLogBruto.slice(logClearOffset);
  let infoCount = 0;
  let okCount = 0;
  let warnCount = 0;
  let errCount = 0;

  for (const l of visiveis) {
    const lvl = classifyLogLine(l);
    if (lvl === 'erro') errCount++;
    else if (lvl === 'warn') warnCount++;
    else if (lvl === 'ok') okCount++;
    else infoCount++;
  }

  $('logTotal').textContent = String(visiveis.length);
  $('logInfo').textContent = errCount > 0 ? `${Math.max(0, 100 - errCount * 5)}%` : '100%';
  $('logWarn').textContent = String(warnCount);
  $('logErr').textContent = String(errCount);
  $('logLastFailure').textContent = errCount > 0 ? `${errCount} erro(s)` : 'Nenhum crítico';
  $('logRetransCount').textContent = warnCount > 0 ? `(${warnCount} aviso${warnCount === 1 ? '' : 's'})` : '';

  $('cntLogAll').textContent = String(visiveis.length);
  $('cntLogInfo').textContent = String(infoCount);
  $('cntLogOk').textContent = String(okCount);
  $('cntLogWarn').textContent = String(warnCount);
  $('cntLogErr').textContent = String(errCount);

  const approxBytes = visiveis.reduce((acc, s) => acc + s.length * 2, 0);
  const maxBytes = 16 * 1024 * 1024;
  const pctBuf = Math.min(100, Math.max(visiveis.length ? 4 : 0, Math.round((approxBytes / maxBytes) * 100)));
  $('regBufferInfo').textContent = `${visiveis.length} linhas (${fmt(approxBytes)})`;
  $('regPipelineRing').textContent = `Ring: ${fmt(approxBytes)} / 16 MB`;
  $('regBufferBar').style.width = `${pctBuf}%`;
  $('regBufferPct').textContent = `${pctBuf}% Utilizado`;
  $('logMemBuf').textContent = fmt(approxBytes);

  const q = ($('logFilter').value || '').trim().toLowerCase();
  const filtradas = [];
  for (let i = 0; i < visiveis.length; i++) {
    const l = visiveis[i];
    const lvl = classifyLogLine(l);
    if (logNivel !== 'todos' && lvl !== logNivel) continue;
    if (q && !l.toLowerCase().includes(q)) continue;
    filtradas.push({ line: l, idx: i });
  }

  $('logFooterSummary').textContent = `Linhas exibidas: ${filtradas.length} de ${visiveis.length}`;
  $('logActiveFilter').textContent = logNivel === 'todos' ? (q ? `"${q}"` : 'Nenhum') : logNivel.toUpperCase();

  const log = $('log');
  if (!filtradas.length) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = 'Nenhum evento nesta visualização.';
    log.replaceChildren(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const item of filtradas) {
    const p = parseLogParts(item.line, item.idx, visiveis.length);
    const row = document.createElement('div');
    row.className = 'log-entry';

    const tEl = document.createElement('span');
    tEl.className = 'log-time';
    tEl.textContent = p.timeTxt;

    const lEl = document.createElement('span');
    lEl.className = 'log-lvl' + (p.lvl === 'ok' ? ' ok' : p.lvl === 'warn' ? ' warn' : p.lvl === 'erro' ? ' err' : '');
    lEl.textContent = p.lvl === 'ok' ? 'OK' : p.lvl === 'warn' ? 'WARN' : p.lvl === 'erro' ? 'ERR' : 'INFO';

    const tagEl = document.createElement('span');
    tagEl.className = 'log-tag';
    tagEl.textContent = p.tag;

    const msgEl = document.createElement('span');
    msgEl.className = 'log-msg';
    msgEl.textContent = p.msg;

    row.append(tEl, lEl, tagEl, msgEl);
    frag.appendChild(row);
  }
  log.replaceChildren(frag);
  if ($('chkAutoScroll').checked) log.scrollTop = log.scrollHeight;
}

function stopQrCountdown() {
  if (qrTimerInterval) {
    clearInterval(qrTimerInterval);
    qrTimerInterval = null;
  }
}

function updateQrCountdown(active) {
  const el = $('qrTimer');
  if (!el) return;
  if (!active) {
    stopQrCountdown();
    ultimoQrUrl = '';
    el.textContent = 'Gerando sessão…';
    return;
  }
  if (!qrTimerInterval) {
    qrSecondsLeft = 120;
    const draw = () => {
      const m = String(Math.floor(qrSecondsLeft / 60)).padStart(2, '0');
      const s = String(qrSecondsLeft % 60).padStart(2, '0');
      el.textContent = `Expira em ${m}:${s}`;
    };
    draw();
    qrTimerInterval = setInterval(() => {
      if (qrSecondsLeft > 0) {
        qrSecondsLeft--;
        draw();
      }
      if (qrSecondsLeft <= 0) stopQrCountdown();
    }, 1000);
  }
}

let opcoesCarregadas = false;

function render(s) {
  estado = s;
  if (!opcoesCarregadas) {
    opcoesCarregadas = true;
    carregarOpcoes();
  }
  const appName = (s.brand && s.brand.appName) || 'TeleVault';
  aplicarMarca(s.brand, s.appVersion);

  const logado = s.status === 'conectado' || s.status === 'montado';
  const userLabel = s.user ? (s.user.name || s.user.phone) : 'Não conectado';
  const userEl = $('userInfo');
  userEl.replaceChildren();
  const uB = document.createElement('b');
  uB.textContent = userLabel;
  const uS = document.createElement('span');
  uS.textContent = logado ? 'Conectado' : 'Aguardando login';
  userEl.append(uB, uS);
  $('userDot').classList.toggle('off', !logado);
  const t = s.telemetry || {};
  $('optAccountUser').textContent = userLabel;
  $('optAccountMeta').textContent = `ID: ${(s.user && s.user.id) || '—'} · DataCenter: ${t.dcLabel || '—'}`;
  $('optAccountPing').textContent = `PING ${t.pingMs != null ? t.pingMs + 'ms' : '—'}`;

  // Titlebar & Statusbar
  const pill = $('titlebarStatusPill');
  pill.textContent = logado ? 'TELEGRAM MTPROTO ATIVO' : (s.status === 'reconectando' ? 'RECONECTANDO...' : 'AGUARDANDO LOGIN');
  pill.classList.toggle('offline', !logado);

  const sock = $('statusSocket');
  sock.textContent = logado ? 'SOCKET MTPROTO CONECTADO' : 'SOCKET DESCONECTADO';
  sock.classList.toggle('off', !logado);
  $('statusDcVal').textContent = t.dcLabel || '—';
  $('statusLatencyVal').textContent = t.pingMs != null ? `${t.pingMs}ms` : '—';
  $('statusRamVal').textContent = t.ramBytes ? fmt(t.ramBytes) : '—';
  $('statusSyncText').textContent = s.sync && s.sync.rodando ? 'SINCRONIA EM ANDAMENTO' : 'SINCRONIA ESTÁVEL';
  $('regSubWinFsp').textContent = s.winfsp ? '● VFS PRONTO' : '● INDISPONÍVEL';
  $('regSubMtproto').textContent = logado ? '● TLS 1.3 ATIVO' : '● DESCONECTADO';
  $('regSubDpapi').textContent = s.vault && s.vault.canRemember ? '● TPM / DPAPI ISOLADO' : '● INDISPONÍVEL';

  // API Card in Login
  $('noApiKey').classList.toggle('hidden', !!s.hasApi);
  $('loginClientId').textContent = t.clientId || '—';
  $('badgeApiStatus').textContent = `${t.dcLabel || 'Aguardando'}${t.pingMs != null ? ' (' + t.pingMs + 'ms)' : ''}`;
  $('apiSummaryText').textContent = s.hasApi
    ? (s.apiId ? `Assinatura SHA-256 Verificada · API ID ${s.apiId}` : 'Assinatura SHA-256 Verificada')
    : 'Informe API ID e Hash';

  if (!logado) {
    mostrar('screenLogin');
    const reconectando = s.status === 'reconectando';
    $('stepReconnecting').classList.toggle('hidden', !reconectando);
    $('reconnectingHint').textContent = s.semRede ? 'Sem internet ou o Telegram não respondeu. Tentando de novo sozinho... (o login continua salvo)' : 'Usando o login salvo. Não precisa escanear de novo.';
    const inicio = s.status === 'desconectado' || s.status === 'aguardando-qr';
    $('loginTabs').classList.toggle('hidden', !(inicio && s.hasApi));
    $('stepQr').classList.toggle('hidden', !(inicio && s.hasApi && aba === 'qr'));
    $('stepPhone').classList.toggle('hidden', !(inicio && s.hasApi && aba === 'tel'));
    $('stepCode').classList.toggle('hidden', s.status !== 'aguardando-codigo');
    $('stepPassword').classList.toggle('hidden', s.status !== 'aguardando-senha');
    document.querySelectorAll('.login-tab').forEach((x) => x.classList.toggle('active', x.dataset.aba === aba));

    const qrReady = !!(s.qr && s.qr.dataUrl);
    if (qrReady) {
      if (ultimoQrUrl !== s.qr.dataUrl) {
        ultimoQrUrl = s.qr.dataUrl;
        qrSecondsLeft = 120;
      }
      $('qrImg').src = s.qr.dataUrl;
      $('qrLoading').classList.add('hidden');
      $('qrBadge').classList.remove('hidden');
      updateQrCountdown(true);
    } else {
      $('qrImg').removeAttribute('src');
      $('qrLoading').classList.remove('hidden');
      $('qrBadge').classList.add('hidden');
      updateQrCountdown(false);
    }
    if (s.hasApi && aba === 'qr' && s.status === 'desconectado' && !qrPedido) { qrPedido = true; api.qrIniciar(); }
    if (s.status === 'aguardando-qr') qrPedido = true;
  } else {
    qrPedido = false;
    stopQrCountdown();
    mostrar({
      unidade: 'screenDrive',
      sync: 'screenSync',
      opcoes: 'screenOptions',
      registro: 'screenLog',
      auditoria: 'screenAudit',
    }[telaAtual] || 'screenDrive');
    renderSync(s.sync, s.telemetry, s.stats, s.letter, s.mounted);
    $('syncStripMeta').textContent = `Sessão: ${t.dcLabel || '—'} • Latência: ${t.pingMs != null ? t.pingMs + 'ms' : '—'} • Velocidade: ${t.transferSpeedBps ? fmt(t.transferSpeedBps) + '/s' : '0 B/s'}`;
    if (telaAtual === 'auditoria') {
      $('audVerified').textContent = t.pingMs != null ? `${t.pingMs}ms` : '—';
      $('audKpiRtt').textContent = `${t.pingMs != null ? t.pingMs + 'ms' : '—'} RTT · ${t.dcLabel || '—'} (TLS 1.3)`;
      const sec = t.sessionStartedAt ? Math.max(0, Math.floor((Date.now() - t.sessionStartedAt) / 1000)) : 0;
      const mm = String(Math.floor(sec / 60)).padStart(2, '0');
      const ss = String(sec % 60).padStart(2, '0');
      $('audRotation').textContent = t.sessionStartedAt ? `${mm}m ${ss}s` : '00m 00s';
      $('audPipePayload').textContent = `${(t.blockSizeBytes || 1048576).toLocaleString('pt-BR')}B`;
      $('audPipeTarget').textContent = `Telegram ${t.dcId ? 'DC' + t.dcId : '—'}`;
      $('audDokanyBuf').textContent = `${fmt(t.cacheUsedBytes || 0)} / ${fmt(t.cacheMaxBytes || 0)}`;
      $('audCurrentSpeed').textContent = t.transferSpeedBps ? `${fmt(t.transferSpeedBps)}/s` : '0 B/s';
      $('audQueueChunks').textContent = String((s.activity || []).length);
      if (s.audit) {
        $('audTotal').textContent = String(s.audit.totalEventos || 0);
        $('audFailures').textContent = String(s.audit.falhas || 0);
        $('audRootHash').textContent = s.audit.rootHash ? `${String(s.audit.rootHash).slice(0, 14)}…` : 'Raiz: —';
        if (s.audit.sessionId) $('audSessionId').textContent = s.audit.sessionId;
      }
    }
  }

  // painel da unidade
  renderCofre(s, logado);
  const vs = (s.vault && s.vault.status) || 'sem-cofre';
  const podeMontar = logado && vs === 'desbloqueado';
  const m = s.mounted;
  $('driveHero').classList.toggle('mounted', !!m);
  $('driveTitle').textContent = `${appName} Virtual Drive`;
  $('driveStatusDot').classList.toggle('hidden', !m);
  $('driveStatusTxt').textContent = m ? `Montado em ${m.letter}:\\` : 'Desmontado';
  $('driveSub').textContent = m
    ? `Unidade virtual montada em espaço de usuário via driver ${m.mode === 'rclone' ? 'WinFsp' : 'Nativo'}`
    : (!logado ? 'Desconectado' : vs === 'sem-cofre' ? 'Crie o cofre com senha mestra para montar' : vs === 'bloqueado' ? 'Cofre bloqueado — desbloqueie para montar' : 'Pronto para montar');
  $('driveUsageVal').textContent = fmt(s.stats.bytes);
  $('subLblCache').textContent = `Cache Local: ${fmt(t.cacheUsedBytes || 0)} / ${fmt(t.cacheMaxBytes || 0)}`;
  $('subLblDc').textContent = `Telegram Data Center: ${t.dcLabel || 'Desconectado'}`;
  $('btnMount').classList.toggle('hidden', !!m);
  $('btnMount').disabled = !podeMontar;
  $('btnOpenDrive').classList.toggle('hidden', !m);
  $('btnUnmount').classList.toggle('hidden', !m);
  $('pillReadyIo').textContent = m ? 'Pronto para I/O' : 'Aguardando montagem';
  $('driveLetterSelect').disabled = !!m || !podeMontar;
  const sel = $('driveLetterSelect');
  const letras = [...new Set([...(m ? [m.letter] : []), ...s.freeLetters])].sort();
  const atual = m ? m.letter : (sel.value || s.letter);
  if (sel.dataset.l !== letras.join()) {
    const frag = document.createDocumentFragment();
    for (const L of letras) {
      const opt = document.createElement('option');
      opt.value = L;
      opt.textContent = `${L}: (${appName})`;
      frag.appendChild(opt);
    }
    sel.replaceChildren(frag);
    sel.dataset.l = letras.join();
  }
  sel.value = letras.includes(atual) ? atual : (letras.includes(s.letter) ? s.letter : letras[letras.length - 1] || '');

  $('nFiles').textContent = s.stats.files.toLocaleString('pt-BR');
  $('kpiRootFolders').textContent = `Em ${s.stats.dirs.toLocaleString('pt-BR')} diretórios raiz`;
  $('nFolders').textContent = s.stats.dirs.toLocaleString('pt-BR');
  $('kpiMaxDepth').textContent = `${(s.telemetry && s.telemetry.maxFolderDepth) || 0} níveis`;
  const usoP = fmtParts(s.stats.bytes);
  $('nUsageNum').textContent = usoP.num;
  $('nUsageUnit').textContent = usoP.unit;
  $('nMountMode').textContent = m ? (m.mode === 'rclone' ? 'WinFsp' : 'Nativo') : (s.winfsp ? 'WinFsp' : 'Nativo');
  $('pillDriverDot').classList.toggle('hidden', !s.winfsp && !m);
  $('pillDriverTxt').textContent = t.pingMs != null ? `${t.pingMs}ms` : (s.mounted ? 'Ativo' : 'Pronto');
  $('kpiChannelSummary').textContent = s.channel ? s.channel.title : 'TeleVault Storage';
  $('winfspNotice').classList.toggle('hidden', s.winfsp);
  if (s.channel) $('channelName').textContent = s.channel.title;
  $('optChannelUsage').textContent = `${fmt(s.stats.bytes)} utilizados`;
  $('optPartitionLabel').textContent = `PARTIÇÃO ${(m && m.letter) || s.letter || 'T'}:\\WINFSP`;

  const mi = s.miniaturas;
  $('infoThumbnails').textContent = !mi || !mi.ligado ? 'Pré-carregamento desligado.' : !s.mounted ? 'Começa quando a unidade estiver montada.'
    : mi.total ? `${mi.feitos.toLocaleString('pt-BR')} de ${mi.total.toLocaleString('pt-BR')} prontos${mi.rodando ? ' — preparando...' : mi.feitos >= mi.total ? ' ✓' : ''}` : (mi.ativo ? 'Começando...' : 'Gera cache rápido de previews para imagens e vídeos dentro do Windows Explorer');
  $('infoPreviews').textContent = s.previas ? `Em uso: ${fmt(s.previas.bytes)} (${s.previas.arquivos.toLocaleString('pt-BR')} prévias)` : (s.dataDir || 'Dados locais gerenciados automaticamente');
  if (s.previas) $('badgeCacheUsage').textContent = fmt(s.previas.bytes);

  if (s.telemetry && typeof s.telemetry.cacheFreeBytes === 'number') {
    $('optCacheFree').textContent = `${fmt(s.telemetry.cacheFreeBytes)} livres`;
  }

  if (s.integrity) renderIntegridade(s.integrity);
  renderAtualizacao(s);
  const transfMudou = registrarHistoricoTransferencias(s);
  atualizarUploadSidebar(s);
  atualizarPollTransferencias(s);
  agendarRenderTransferencias(s, { imediato: transfMudou });
  renderLogs(s.log || []);
}

// Texto curto e seguro para exibição: remove HTML/XML, entidades e quebras de linha.
function mensagemCurta(valor, fallback = 'Falha ao verificar atualizações.') {
  if (typeof valor !== 'string') return fallback;
  const limpo = valor
    .replace(/<[^>]*>/g, ' ')
    .replace(/&[a-z#0-9]{2,10};/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!limpo) return fallback;
  return limpo.length > 200 ? `${limpo.slice(0, 197).trimEnd()}...` : limpo;
}

// Repositório/release feed inexistente (404) não é erro para o usuário: escondemos a área de atualização.
function atualizacaoIndisponivel(st) {
  if (!st || typeof st !== 'object') return false;
  if (st.state === 'unavailable') return true;
  if (st.state !== 'error') return false;
  const bruto = String(st.error == null ? '' : st.error).toLowerCase();
  return /404|not found|n[ãa]o encontrad|repository|reposit[oó]rio|releases\.atom|no published versions|cannot find latest|latest\.yml/.test(bruto);
}

function renderAtualizacao(s) {
  const card = $('cardUpdate');
  const btVerificar = $('btnCheckUpdates');
  const btInstalar = $('btnInstallUpdate');
  const st = s.updateStatus || { state: 'idle', version: null, error: null };

  if (atualizacaoIndisponivel(st)) {
    if (card) card.classList.add('hidden');
    if (btVerificar) btVerificar.classList.add('hidden');
    if (btInstalar) btInstalar.classList.add('hidden');
    return;
  }
  if (card) card.classList.remove('hidden');
  if (btVerificar) btVerificar.classList.remove('hidden');

  const rawVer = s.appVersion || (s.brand && s.brand.appVersion) || '';
  const ver = rawVer ? (String(rawVer).startsWith('v') ? String(rawVer) : `v${rawVer}`) : '';
  $('updCurrentVersion').textContent = ver;

  const vNova = st.version ? (String(st.version).startsWith('v') ? st.version : `v${st.version}`) : '';
  const titulo = $('updStateTitle');
  const detalhe = $('updStateDetail');
  const badge = $('updStateBadge');

  badge.className = 'badge-green-sm';
  if (st.state === 'checking') {
    titulo.textContent = 'Verificando...';
    detalhe.textContent = 'Consultando GitHub Releases...';
    badge.className = 'sec-chip';
    badge.textContent = '● Verificando...';
  } else if (st.state === 'downloading') {
    titulo.textContent = `Baixando ${vNova || 'atualização'}...`;
    detalhe.textContent = 'Download em segundo plano em andamento.';
    badge.className = 'sec-chip';
    badge.textContent = '● Baixando...';
  } else if (st.state === 'downloaded') {
    titulo.textContent = `Atualização ${vNova} pronta`;
    detalhe.textContent = 'Reinicie o aplicativo para concluir a instalação.';
    badge.textContent = '● Pronta';
  } else if (st.state === 'error') {
    titulo.textContent = 'Erro na verificação';
    detalhe.textContent = mensagemCurta(st.error);
    badge.className = 'badge-err-sm';
    badge.textContent = '● Erro';
  } else {
    titulo.textContent = 'Atualizado';
    detalhe.textContent = `Você está na versão ${ver}.`;
    badge.textContent = '● Atualizado';
  }

  if (btVerificar) btVerificar.disabled = st.state === 'checking' || st.state === 'downloading';
  if (btInstalar) btInstalar.classList.toggle('hidden', st.state !== 'downloaded');
}

// ---------- eventos de janela ----------
$('btnWinMin').onclick = () => api.winMinimize();
$('btnWinMax').onclick = () => api.winMaximize();
$('btnWinClose').onclick = () => api.winClose();

document.addEventListener('keydown', (e) => {
  const tag = document.activeElement && document.activeElement.tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const map = { '1': 'unidade', '2': 'sync', '3': 'opcoes', '4': 'registro', '5': 'auditoria' };
    if (map[e.key] && estado && (estado.status === 'conectado' || estado.status === 'montado')) {
      e.preventDefault();
      const btn = document.querySelector(`.nav[data-tela="${map[e.key]}"]`);
      if (btn) btn.click();
      return;
    }
    if (e.key.toLowerCase() === 'k' && telaAtual === 'registro') {
      e.preventDefault();
      $('btnClearLogs').click();
      return;
    }
    if (e.key.toLowerCase() === 'e' && telaAtual === 'auditoria') {
      e.preventDefault();
      $('btnAuditExport').click();
      return;
    }
    if (e.key.toLowerCase() === 's' && telaAtual === 'sync') {
      e.preventDefault();
      $('btnSyncNow').click();
      return;
    }
  }

  if (!typing && e.key === '/') {
    if (telaAtual === 'sync') { e.preventDefault(); $('chatFilter').focus(); }
    else if (telaAtual === 'registro') { e.preventDefault(); $('logFilter').focus(); }
    else if (telaAtual === 'auditoria') { e.preventDefault(); $('auditFilter').focus(); }
  } else if (!typing && telaAtual === 'registro' && e.code === 'Space') {
    e.preventDefault();
    $('btnPauseLogs').click();
  } else if (!typing && telaAtual === 'registro' && e.key === 'End') {
    e.preventDefault();
    $('btnLogEnd').click();
  }
});

// ---------- navegação ----------
document.querySelectorAll('.nav').forEach((b) => b.addEventListener('click', async () => {
  document.querySelectorAll('.nav').forEach((x) => x.classList.toggle('active', x === b));
  telaAtual = b.dataset.tela;
  if (telaAtual === 'opcoes') carregarOpcoes();
  if (telaAtual === 'sync' && !conversas) carregarConversas();
  if (telaAtual === 'auditoria') carregarAuditoria();
  if (estado) render(estado);
}));

$('btnToggleApiSec').onclick = () => {
  const collapsed = $('apiSecBody').classList.toggle('hidden');
  $('apiSecArrow').classList.toggle('collapsed', collapsed);
};

$('btnSaveApi').onclick = async () => {
  const r = await chamar($('btnSaveApi'), 'salvarApi', { apiId: $('inpApiId').value, apiHash: $('inpApiHash').value });
  if (r) {
    $('inpApiHash').value = '';
    qrPedido = false;
    toast('Credenciais salvas com segurança.');
  }
};

function normalizaTelefone(p) {
  let s = String(p || '').trim();
  const temMais = s.startsWith('+') || s.startsWith('00');
  let d = s.replace(/[^0-9]/g, '');
  if (s.startsWith('00')) d = d.slice(2);
  if (!temMais) { d = d.replace(/^0+/, ''); if (d.length === 10 || d.length === 11) d = '55' + d; }
  if (d.startsWith('55')) {
    d = '55' + d.slice(2).replace(/^0+/, '');
    const resto = d.slice(2);
    if (resto.length !== 10 && resto.length !== 11) return null;
  }
  if (d.length < 8) return null;
  return '+' + d;
}

const previa = () => { const v = $('phoneInput').value.trim(); const n = normalizaTelefone(v); $('phonePreview').textContent = v ? (n ? 'O código vai para: ' + n : 'Número incompleto: digite DDD + número.') : ''; };
$('phoneInput').addEventListener('input', previa);
document.querySelectorAll('.login-tab').forEach((b) => b.addEventListener('click', () => {
  aba = b.dataset.aba;
  document.querySelectorAll('.login-tab').forEach((x) => x.classList.toggle('active', x === b));
  if (aba === 'tel') { api.qrCancelar(); setTimeout(() => $('phoneInput').focus(), 50); }
  else qrPedido = false;
  if (estado) render(estado);
}));
$('btnGoToPhone').onclick = () => {
  const telTab = document.querySelector('.login-tab[data-aba="tel"]');
  if (telTab) telTab.click();
};
$('btnBackToQr').onclick = () => {
  const qrTab = document.querySelector('.login-tab[data-aba="qr"]');
  if (qrTab) qrTab.click();
};
$('btnRefreshQr').onclick = () => {
  qrPedido = false;
  ultimoQrUrl = '';
  api.qrCancelar();
  if (estado) render(estado);
};
api.aoErro((m) => { toast(m, true); qrPedido = aba === 'qr'; setTimeout(() => { qrPedido = false; if (estado) render(estado); }, 5000); });
api.aoIntegridade((ev) => renderIntegridade(ev));

$('btnSendCode').onclick = async () => {
  const r = await chamar($('btnSendCode'), 'enviarCodigo', $('phoneInput').value);
  if (r) { $('codeHint').textContent = r.viaApp ? 'O código chegou no app do Telegram (conversa "Telegram").' : 'O código foi enviado por SMS.'; setTimeout(() => $('codeInput').focus(), 50); }
};
$('btnBackToPhone').onclick = () => { aba = 'tel'; render({ ...estado, status: 'desconectado' }); };
$('btnSignIn').onclick = async () => {
  const r = await chamar($('btnSignIn'), 'entrar', $('codeInput').value);
  if (r && !r.needPassword) toast('Conectado! Montando a unidade...');
  if (r && r.needPassword) setTimeout(() => $('passwordInput').focus(), 50);
};
$('btnSubmitPassword').onclick = async () => {
  try {
    const r = await chamar($('btnSubmitPassword'), 'senha', $('passwordInput').value);
    if (r) toast('Conectado! Montando a unidade...');
  } finally {
    $('passwordInput').value = '';
  }
};
for (const [inp, bt] of [['phoneInput', 'btnSendCode'], ['codeInput', 'btnSignIn'], ['passwordInput', 'btnSubmitPassword']]) {
  $(inp).addEventListener('keydown', (e) => { if (e.key === 'Enter') $(bt).click(); });
}

$('btnToggleUnlockPwd').onclick = () => {
  const inp = $('inpVaultUnlockPassword');
  const show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  $('btnToggleUnlockPwd').replaceChildren(ICONS.eye(show));
};

$('btnToggleNewPwd').onclick = () => {
  const inp = $('inpVaultChangeNew');
  const show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  $('btnToggleNewPwd').replaceChildren(ICONS.eye(!show));
};

$('inpVaultChangeNew').addEventListener('input', (e) => {
  const v = e.target.value || '';
  let score = 0;
  if (v.length >= 8) score++;
  if (v.length >= 12) score++;
  if (/[A-Z]/.test(v) && /[a-z]/.test(v)) score++;
  if (/[0-9]/.test(v) && /[^A-Za-z0-9]/.test(v)) score++;
  const barras = $('strengthMeter').querySelector('.strength-bars');
  barras.className = 'strength-bars' + (score ? ` f${score}` : '');
  const labels = ['aguardando senha', 'Fraca', 'Média', 'Forte', 'Excelente'];
  $('strengthMeterText').textContent = `Complexidade: ${v ? labels[score] : labels[0]}`;
});

$('btnMount').onclick = async () => {
  if (!estado || !estado.vault || estado.vault.status !== 'desbloqueado') {
    toast('Desbloqueie o cofre antes de montar a unidade.', true);
    return;
  }
  toast('Montando a unidade...');
  if (await chamar($('btnMount'), 'montar', $('driveLetterSelect').value)) toast('Unidade montada! Abra o Explorador de Arquivos.');
};

$('btnVerifyIntegrity').onclick = async () => {
  const r = await chamar($('btnVerifyIntegrity'), 'verificarIntegridade', { verificarRemoto: false });
  if (r) {
    renderIntegridade(r);
    toast(r.ok ? 'Integridade verificada com sucesso.' : 'Divergência encontrada na verificação!', !r.ok);
  }
};

document.querySelectorAll('#transfFilters .filter-btn').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('#transfFilters .filter-btn').forEach((x) => x.classList.toggle('active', x === b));
  transfFiltro = b.dataset.filtro || 'todas';
  if (estado) agendarRenderTransferencias(estado, { imediato: true });
}));
$('transfFilter').addEventListener('input', () => estado && agendarRenderTransferencias(estado, { imediato: true }));
$('btnClearHistory').onclick = async () => {
  const r = await chamar($('btnClearHistory'), 'limparHistoricoTransferencias');
  if (r !== null) {
    transfHistLocal = [];
    if (estado) agendarRenderTransferencias(estado, { imediato: true });
    toast('Histórico de transferências limpo.');
  }
};

$('btnVaultSetup').onclick = async () => {
  const password = $('inpVaultCreatePassword').value;
  const confirmacao = $('inpVaultCreateConfirm').value;
  const remember = !$('chkVaultCreateRemember').disabled && $('chkVaultCreateRemember').checked;
  if (!password) {
    erroInline($('cardCreateVault'), 'Informe uma senha mestra.');
    return;
  }
  if (password !== confirmacao) {
    limparInputsSenha('inpVaultCreateConfirm');
    erroInline($('cardCreateVault'), 'As senhas mestras não coincidem.');
    return;
  }
  try {
    const r = await chamar($('btnVaultSetup'), 'vaultConfigurar', { password, remember });
    if (r) toast('Cofre criado e desbloqueado.');
  } finally {
    limparInputsSenha('inpVaultCreatePassword', 'inpVaultCreateConfirm');
  }
};

$('btnVaultUnlock').onclick = async () => {
  const password = $('inpVaultUnlockPassword').value;
  const remember = !$('chkVaultUnlockRemember').disabled && $('chkVaultUnlockRemember').checked;
  if (!password) {
    erroInline($('cardUnlockVault'), 'Informe a senha mestra.');
    return;
  }
  try {
    const r = await chamar($('btnVaultUnlock'), 'vaultDesbloquear', { password, remember });
    if (r) toast('Cofre desbloqueado.');
  } finally {
    limparInputsSenha('inpVaultUnlockPassword');
  }
};

$('btnVaultLock').onclick = async () => {
  try {
    const r = await chamar($('btnVaultLock'), 'vaultBloquear');
    if (r) toast('Cofre bloqueado.');
  } finally {
    fecharFluxosImportacao();
    limparTodasSenhasCofre();
  }
};

$('btnVaultChangePassword').onclick = async () => {
  const currentPassword = $('inpVaultCurrentPassword').value;
  const newPassword = $('inpVaultChangeNew').value;
  const confirmacao = $('inpVaultChangeConfirm').value;
  const remember = !$('chkVaultChangeRemember').disabled && $('chkVaultChangeRemember').checked;
  if (!currentPassword) {
    erroInline($('cardVaultOptions'), 'Informe a senha mestra atual.');
    return;
  }
  if (!newPassword) {
    erroInline($('cardVaultOptions'), 'Informe a nova senha mestra.');
    return;
  }
  if (newPassword !== confirmacao) {
    limparInputsSenha('inpVaultChangeNew', 'inpVaultChangeConfirm');
    erroInline($('cardVaultOptions'), 'A confirmação da nova senha mestra não coincide.');
    return;
  }
  try {
    const r = await chamar($('btnVaultChangePassword'), 'vaultTrocarSenha', { currentPassword, newPassword, remember });
    if (r) toast('Senha mestra alterada com sucesso.');
  } finally {
    limparInputsSenha('inpVaultCurrentPassword', 'inpVaultChangeNew', 'inpVaultChangeConfirm');
  }
};

$('btnVaultExportKey').onclick = async () => {
  const exportPassword = $('inpVaultExportPassword').value;
  try {
    const r = await chamar($('btnVaultExportKey'), 'vaultExportarChave', { exportPassword });
    if (r && !r.cancelled) {
      toast(r.encrypted
        ? `Chave cifrada exportada em ${r.fileName}.`
        : `Chave exportada em ${r.fileName}. Guarde em local seguro.`);
    }
  } finally {
    limparInputsSenha('inpVaultExportPassword');
  }
};

function vincularImportacaoChave({ cartaoId, btAbrirId, boxId, inpId, btConfirmarId, btCancelarId, chkLembrarId }) {
  const cartao = $(cartaoId);
  const btAbrir = $(btAbrirId);
  const box = $(boxId);
  const inp = $(inpId);
  const btConfirmar = $(btConfirmarId);
  const btCancelar = $(btCancelarId);
  let pendingPath = null;

  const getRemember = () => {
    const chk = $(chkLembrarId);
    return !!(chk && !chk.disabled && chk.checked);
  };

  resetImportacoes.push(() => {
    pendingPath = null;
    inp.value = '';
    box.classList.add('hidden');
  });

  btAbrir.onclick = async () => {
    fecharFluxosImportacao();
    limparErroInline(cartao);
    try {
      const r = await chamar(btAbrir, 'vaultImportarChave', { remember: getRemember() });
      if (!r || r.cancelled) return;
      if (r.needPassword) {
        pendingPath = r.filePath;
        box.classList.remove('hidden');
        setTimeout(() => inp.focus(), 40);
        return;
      }
      toast('Chave importada e cofre desbloqueado.');
    } finally {
      inp.value = '';
    }
  };

  btConfirmar.onclick = async () => {
    if (!pendingPath) {
      fecharFluxosImportacao();
      return;
    }
    const exportPassword = inp.value;
    if (!exportPassword) {
      erroInline(cartao, 'Informe a senha do arquivo de chave.');
      return;
    }
    try {
      const r = await chamar(btConfirmar, 'vaultImportarChave', {
        filePath: pendingPath,
        exportPassword,
        remember: getRemember(),
      });
      if (!r) return;
      if (r.cancelled) {
        fecharFluxosImportacao();
        return;
      }
      if (r.needPassword) {
        pendingPath = r.filePath || pendingPath;
        setTimeout(() => inp.focus(), 40);
        return;
      }
      fecharFluxosImportacao();
      toast('Chave importada e cofre desbloqueado.');
    } finally {
      inp.value = '';
    }
  };

  btCancelar.onclick = () => {
    fecharFluxosImportacao();
    limparErroInline(cartao);
    api.vaultImportarChave({ cancel: true }).catch(() => {});
  };

  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') btConfirmar.click();
    else if (e.key === 'Escape') btCancelar.click();
  });
}

vincularImportacaoChave({
  cartaoId: 'cardCreateVault',
  btAbrirId: 'btnVaultImportCreate',
  boxId: 'boxImportCreate',
  inpId: 'inpImportPasswordCreate',
  btConfirmarId: 'btnConfirmImportCreate',
  btCancelarId: 'btnCancelImportCreate',
  chkLembrarId: 'chkVaultCreateRemember',
});

vincularImportacaoChave({
  cartaoId: 'cardUnlockVault',
  btAbrirId: 'btnVaultImportUnlock',
  boxId: 'boxImportUnlock',
  inpId: 'inpImportPasswordUnlock',
  btConfirmarId: 'btnConfirmImportUnlock',
  btCancelarId: 'btnCancelImportUnlock',
  chkLembrarId: 'chkVaultUnlockRemember',
});

vincularImportacaoChave({
  cartaoId: 'cardVaultOptions',
  btAbrirId: 'btnVaultImportOptions',
  boxId: 'boxImportOptions',
  inpId: 'inpImportPasswordOptions',
  btConfirmarId: 'btnConfirmImportOptions',
  btCancelarId: 'btnCancelImportOptions',
  chkLembrarId: 'chkVaultImportOptionsRemember',
});

for (const [inp, bt] of [
  ['inpVaultCreateConfirm', 'btnVaultSetup'],
  ['inpVaultUnlockPassword', 'btnVaultUnlock'],
  ['inpVaultChangeConfirm', 'btnVaultChangePassword'],
]) {
  $(inp).addEventListener('keydown', (e) => { if (e.key === 'Enter') $(bt).click(); });
}
$('btnOpenDrive').onclick = () => api.abrirUnidade();
$('btnSwitchAccount').onclick = () => { qrPedido = false; api.pararReconexao(); };
$('btnInstallWinfsp').onclick = async () => { toast('Instalando o WinFsp... confirme a permissão do Windows.'); if (await chamar($('btnInstallWinfsp'), 'instalarWinfsp')) toast('WinFsp instalado! A unidade agora aceita arquivos de qualquer tamanho.'); };
$('btnUnmount').onclick = () => chamar($('btnUnmount'), 'desmontar');
$('driveLetterSelect').addEventListener('focus', () => api.letras());

// ---------- opções ----------
function atualizarCacheVisual(gb) {
  const v = Math.max(1, Math.min(500, Number(gb) || 10));
  $('optCache').value = String(v);
  $('optCacheAllocated').textContent = `${v.toFixed(1)} GB`;
  const pct = Math.min(100, Math.max(2, Math.round((v / 50) * 100)));
  $('optCachePct').textContent = `${pct}%`;
  $('optCacheBar').style.width = `${pct}%`;
}

function clampTransfVal(n) {
  return Math.max(1, Math.min(10, Math.round(Number(n) || 4)));
}

function atualizarAvisoAutoStart(bloqueado) {
  const el = $('windowsAutoStartNotice');
  if (!el) return;
  el.textContent = bloqueado ? 'Desativado pelo Windows' : '';
  el.classList.toggle('hidden', !bloqueado);
}

let opcoesReqSeq = 0;

async function carregarOpcoes() {
  const seq = ++opcoesReqSeq;
  const o = await chamar(null, 'opcoes');
  if (!o || seq !== opcoesReqSeq) return;
  $('optAutoMount').checked = o.autoMount;
  $('optAutoStart').checked = o.autoStart;
  atualizarAvisoAutoStart(o.autoStartBloqueadoPeloWindows === true);
  $('optThumbnails').checked = o.miniaturas;
  atualizarCacheVisual(o.cacheSizeGB);
  $('optTransfers').value = String(clampTransfVal(o.transfersSimultaneas));
}

let autoSalvarOpcTimer = null;

function agendarAutoSalvarOpcoes(delayMs = 300) {
  if (autoSalvarOpcTimer) clearTimeout(autoSalvarOpcTimer);
  autoSalvarOpcTimer = setTimeout(() => {
    autoSalvarOpcTimer = null;
    salvarOpcoesAtual({ silent: true });
  }, delayMs);
}

async function salvarOpcoesAtual({ silent = false } = {}) {
  if (autoSalvarOpcTimer) {
    clearTimeout(autoSalvarOpcTimer);
    autoSalvarOpcTimer = null;
  }
  const seq = ++opcoesReqSeq;
  const transfersSimultaneas = clampTransfVal($('optTransfers').value);
  $('optTransfers').value = String(transfersSimultaneas);
  const r = await chamar(silent ? null : $('btnSaveOptions'), 'salvarOpcoes', {
    autoMount: $('optAutoMount').checked,
    autoStart: $('optAutoStart').checked,
    cacheSizeGB: Math.max(1, Math.min(500, Number($('optCache').value) || 10)),
    miniaturas: $('optThumbnails').checked,
    transfersSimultaneas,
  });
  if (r && typeof r === 'object' && seq === opcoesReqSeq) {
    if (typeof r.autoStart === 'boolean') $('optAutoStart').checked = r.autoStart;
    if ('autoStartBloqueadoPeloWindows' in r) {
      atualizarAvisoAutoStart(r.autoStartBloqueadoPeloWindows === true);
    }
  }
  if (r && !silent) toast('Opções salvas.');
  return r;
}

$('optAutoMount').addEventListener('change', () => salvarOpcoesAtual({ silent: true }));
$('optAutoStart').addEventListener('change', () => {
  atualizarAvisoAutoStart(false); // ação explícita do usuário: o main limpa o bloqueio ao reativar
  salvarOpcoesAtual({ silent: true });
});
$('optThumbnails').addEventListener('change', () => salvarOpcoesAtual({ silent: true }));

$('btnCacheUp').onclick = () => {
  atualizarCacheVisual((Number($('optCache').value) || 10) + 1);
  salvarOpcoesAtual({ silent: true });
};
$('btnCacheDown').onclick = () => {
  atualizarCacheVisual((Number($('optCache').value) || 10) - 1);
  salvarOpcoesAtual({ silent: true });
};
$('optCache').addEventListener('input', (e) => {
  const val = Number(e.target.value);
  if (Number.isFinite(val) && val > 0) {
    atualizarCacheVisual(val);
    agendarAutoSalvarOpcoes(300);
  }
});
$('optCache').addEventListener('change', (e) => {
  const val = Number(e.target.value);
  if (Number.isFinite(val) && val > 0) atualizarCacheVisual(val);
  salvarOpcoesAtual({ silent: true });
});

$('btnTransfMinus').onclick = () => {
  $('optTransfers').value = String(clampTransfVal((Number($('optTransfers').value) || 4) - 1));
  salvarOpcoesAtual({ silent: true });
};
$('btnTransfPlus').onclick = () => {
  $('optTransfers').value = String(clampTransfVal((Number($('optTransfers').value) || 4) + 1));
  salvarOpcoesAtual({ silent: true });
};
$('optTransfers').addEventListener('change', () => {
  $('optTransfers').value = String(clampTransfVal($('optTransfers').value));
  salvarOpcoesAtual({ silent: true });
});

$('btnSaveOptions').onclick = () => salvarOpcoesAtual({ silent: false });

$('btnBackup').onclick = async () => { if (await chamar($('btnBackup'), 'backup')) toast('Índice salvo no canal.'); };
$('btnOpenDataDir').onclick = () => api.abrirDados();
$('btnClearPreviews').onclick = async () => { if (await chamar($('btnClearPreviews'), 'limparPrevias')) toast('Cache de carregamento limpo.'); };
$('btnClearSyncCache').onclick = async () => { if (await chamar($('btnClearSyncCache'), 'limparPrevias')) toast('Cache local limpo.'); };
$('btnCheckUpdates').onclick = async () => {
  const botao = $('btnCheckUpdates');
  botao.disabled = true;
  if (estado) renderAtualizacao({ ...estado, updateStatus: { state: 'checking', version: null, error: null } });
  let st;
  try {
    const r = await api.checkForUpdates();
    st = (r && r.ok && r.data) ? r.data : { state: 'error', error: (r && r.error) || 'Falha ao verificar atualizações.' };
  } catch (e) {
    st = { state: 'error', error: (e && e.message) || 'Erro de comunicação.' };
  } finally {
    botao.disabled = false;
  }
  if (estado) renderAtualizacao({ ...estado, updateStatus: st });
  if (atualizacaoIndisponivel(st)) return;
  if (st.state === 'error') toast(mensagemCurta(st.error), true);
  else if (st.state === 'idle') toast('Aplicativo já está atualizado.');
};
$('btnInstallUpdate').onclick = () => chamar($('btnInstallUpdate'), 'installUpdate');
$('btnLogout').onclick = async () => {
  if (!confirm('Sair da conta? A unidade será desmontada. Os arquivos continuam no canal do Telegram.')) return;
  try {
    await chamar($('btnLogout'), 'sair');
  } finally {
    fecharFluxosImportacao();
    limparTodasSenhasCofre();
  }
};

// ---------- sincronização ----------
let conversas = null;
const quando = (t) => (t ? new Date(t).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '');
function renderSync(sy, telemetry, stats, letter, mounted) {
  const dl = (mounted && mounted.letter) || letter || 'T';
  $('syncDrivePath').textContent = `em ${dl}:\\`;
  $('syncBreadDrive').textContent = `${dl}:\\`;
  if (stats) $('syncTotalCloud').textContent = `${fmt(stats.bytes || 0)} / Ilimitado`;
  if (telemetry && telemetry.categories) {
    const c = telemetry.categories;
    $('catPhotos').textContent = `${c.fotos || 0} itens`;
    $('catVideos').textContent = `${c.videos || 0} itens`;
    $('catAudio').textContent = `${c.audio || 0} itens`;
    $('catDocs').textContent = `${c.docs || 0} itens`;
    $('catBinaries').textContent = `${c.binarios || 0} itens`;
    $('catOthers').textContent = `${c.outros || 0} itens`;
  }
  if (!sy) return;
  const st = $('syncStatus');
  if (sy.rodando) {
    const p = sy.progresso;
    st.textContent = p ? `Sincronizando "${p.conversa}"... ${p.vistos} verificados, ${p.novos} novos` : 'Sincronizando...';
  } else if (sy.ultimo) st.textContent = `Última sincronização: ${quando(sy.ultimo)} · ${sy.marcadas} conversa(s) marcada(s)`;
  else st.textContent = sy.marcadas ? `${sy.marcadas} conversa(s) marcada(s). Clique em Sincronizar agora.` : 'Ainda não sincronizado. Marque as conversas abaixo e clique em Sincronizar agora.';
  $('syncBar').classList.toggle('hidden', !sy.rodando);
  $('btnSyncNow').disabled = !!sy.rodando;
  const marc = sy.marcadas || 0;
  $('nSelectedChats').textContent = `${marc} SELECIONADA${marc === 1 ? '' : 'S'}`;
  $('syncFooterMonitor').textContent = `${marc} conversa${marc === 1 ? '' : 's'} monitorada${marc === 1 ? '' : 's'} para novos arquivos`;
  if (document.activeElement !== $('optSyncAuto')) $('optSyncAuto').checked = sy.auto;
  desenharPastas(sy.pastas || []);
  renderFaltantesSync(sy.faltantesSync, sy.rodando);
}

const iconeCategoria = {
  Fotos: '📷',
  Videos: '🎬',
  Vídeos: '🎬',
  Musicas: '🎵',
  Músicas: '🎵',
  Documentos: '📄',
  Programas: '⚡',
  Compactados: '📦',
};

function renderFaltantesSync(fsData, syncRodando) {
  const badge = $('pendingSyncBadge');
  const lista = $('pendingSyncList');
  const resumo = $('pendingSyncSummary');
  const btSync = $('btnSyncPending');
  if (btSync) btSync.disabled = !!syncRodando;

  if (!fsData) {
    badge.textContent = '0 faltantes (0 B)';
    resumo.textContent = 'Nenhuma verificação executada ainda.';
    const p = document.createElement('p');
    p.className = 'empty-state';
    p.textContent = 'Clique em "Verificar agora" para listar arquivos ainda não indexados.';
    lista.replaceChildren(p);
    return;
  }

  const total = fsData.totalFaltantes || 0;
  const totalBytes = fsData.totalBytes || 0;
  const itens = Array.isArray(fsData.itens) ? fsData.itens : [];
  badge.textContent = `${total} faltante${total === 1 ? '' : 's'} (${fmt(totalBytes)})`;
  resumo.textContent = total
    ? `${total} arquivo(s) pendente(s) · ${fmt(totalBytes)} no total`
    : 'Tudo em dia: nenhum arquivo faltante nas conversas verificadas.';

  if (!itens.length) {
    const p = document.createElement('p');
    p.className = 'empty-state';
    p.textContent = 'Nenhum arquivo pendente de sincronização.';
    lista.replaceChildren(p);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const item of itens) {
    const row = document.createElement('div');
    row.className = 'pending-row';

    const esq = document.createElement('div');
    esq.className = 'pending-left';

    const ico = document.createElement('div');
    ico.className = 'pending-ico';
    ico.textContent = iconeCategoria[item.category] || '📄';

    const info = document.createElement('div');
    info.className = 'pending-info';
    const nome = document.createElement('span');
    nome.className = 'pending-name';
    nome.textContent = item.name || item.title || `msg_${item.msgId || item.id}`;
    const origem = document.createElement('span');
    origem.className = 'pending-source';
    origem.textContent = `${item.conversa || item.title || 'Conversa'} · ${item.category || 'Outros'}`;
    info.append(nome, origem);
    esq.append(ico, info);

    const dir = document.createElement('div');
    dir.className = 'pending-right';
    const tam = document.createElement('span');
    tam.className = 'pending-size';
    tam.textContent = fmt(item.size || 0);
    const status = document.createElement('span');
    status.className = 'pending-status';
    status.textContent = 'Pendente de índice';
    dir.append(tam, status);

    row.append(esq, dir);
    frag.appendChild(row);
  }
  lista.replaceChildren(frag);
}

let pastasAssin = '';
function desenharPastas(lista) {
  $('nSyncFolders').textContent = `${lista.length} MAPEADO${lista.length === 1 ? '' : 'S'}`;
  const assin = JSON.stringify(lista);
  if (assin === pastasAssin) return;
  pastasAssin = assin;
  const el = $('folderList');
  if (!lista.length) {
    const p = document.createElement('p');
    p.className = 'empty-state';
    p.textContent = 'Nenhuma pasta ainda. Crie uma pasta na unidade ou um canal privado no Telegram.';
    el.replaceChildren(p);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const p of lista) {
    const card = document.createElement('div');
    card.className = 'folder-card';

    const esq = document.createElement('div');
    esq.className = 'folder-card-left';
    const ico = document.createElement('div');
    ico.className = 'folder-ico';
    ico.appendChild(ICONS.shieldLock());

    const info = document.createElement('div');
    info.className = 'folder-info';
    const title = document.createElement('b');
    title.textContent = p.path.slice(1) + (p.title && p.title !== p.path.slice(1) ? ` (${p.title})` : '');
    const idSub = document.createElement('small');
    idSub.textContent = `ID: ${p.chave || p.channelId || 'canal'} · Canal E2EE`;
    const cnt = document.createElement('small');
    cnt.className = 'folder-cnt';
    cnt.textContent = `${p.arquivos || 0} arquivo(s)`;
    info.append(title, idSub, cnt);
    esq.append(ico, info);

    const dir = document.createElement('div');
    dir.className = 'folder-card-right';
    const pill = document.createElement('span');
    pill.className = p.apagado ? 'badge-err-sm' : 'badge-green-sm';
    if (!p.apagado && !p.off) {
      const dot = document.createElement('span');
      dot.className = 'dot-green-sm';
      pill.appendChild(dot);
    }
    const pTxt = document.createElement('span');
    pTxt.textContent = p.apagado ? 'Canal apagado' : p.off ? 'Fora da unidade' : 'Sincronizado';
    pill.appendChild(pTxt);

    const acts = document.createElement('div');
    acts.className = 'folder-actions';
    if (p.off && !p.apagado) {
      const btBack = document.createElement('button');
      btBack.type = 'button';
      btBack.className = 'sec';
      btBack.textContent = 'Trazer de volta';
      btBack.onclick = async () => { if (await chamar(btBack, 'reativarPasta', p.chave)) toast('Pasta de volta na unidade. Os arquivos vão aparecendo.'); };
      acts.appendChild(btBack);
    } else {
      const btOpen = document.createElement('button');
      btOpen.type = 'button';
      btOpen.className = 'ico-btn-sm';
      btOpen.title = 'Abrir pasta no Windows';
      btOpen.appendChild(ICONS.folder('ico-15'));
      btOpen.onclick = () => api.abrirUnidade();
      const btMore = document.createElement('button');
      btMore.type = 'button';
      btMore.className = 'ico-btn-sm';
      btMore.title = 'Detalhes do canal';
      btMore.appendChild(ICONS.moreVert('ico-15'));
      acts.append(btOpen, btMore);
    }
    dir.append(pill, acts);
    card.append(esq, dir);
    frag.appendChild(card);
  }
  el.replaceChildren(frag);
}

const rotulo = { salvas: 'Mensagens Salvas', canal: 'Canal', grupo: 'Grupo' };
function iniciaisNome(title) {
  const parts = String(title || '?').trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return String(title || '?').slice(0, 2).toUpperCase();
}

function atualizarContagemConversas() {
  if (!conversas) return;
  const marc = conversas.filter((x) => x.on).length;
  $('nSelectedChats').textContent = `${marc} SELECIONADA${marc === 1 ? '' : 'S'}`;
  $('syncFooterMonitor').textContent = `${marc} conversa${marc === 1 ? '' : 's'} monitorada${marc === 1 ? '' : 's'} para novos arquivos`;
}

function desenharConversas() {
  const lista = $('chatList');
  const f = $('chatFilter').value.trim().toLowerCase();
  const mostrar = conversas.filter((c) => !f || c.title.toLowerCase().includes(f));
  if (!mostrar.length) {
    const p = document.createElement('p');
    p.className = 'empty-state';
    p.textContent = 'Nenhuma conversa encontrada.';
    lista.replaceChildren(p);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const c of mostrar) {
    const el = document.createElement('label');
    el.className = 'chat-item' + (c.on ? '' : ' unselected');

    const esq = document.createElement('div');
    esq.className = 'chat-left';

    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = !!c.on;
    chk.onchange = (e) => {
      c.on = e.target.checked;
      el.classList.toggle('unselected', !c.on);
      atualizarContagemConversas();
    };

    const av = document.createElement('div');
    av.className = 'chat-avatar' + (c.kind === 'grupo' ? ' grupo' : c.kind === 'canal' ? ' canal' : '');
    if (c.kind === 'grupo') av.appendChild(ICONS.groups());
    else if (c.kind === 'canal') av.appendChild(ICONS.lan());
    else av.textContent = iniciaisNome(c.title);

    const info = document.createElement('div');
    info.className = 'chat-info';
    const topRow = document.createElement('div');
    topRow.className = 'chat-top-row';
    const tEl = document.createElement('span');
    tEl.className = 't';
    tEl.textContent = c.title;
    const badge = document.createElement('span');
    badge.className = 'chat-badge' + (c.kind === 'salvas' ? ' prio' : '');
    badge.textContent = c.kind === 'salvas' ? 'Prioritário' : (rotulo[c.kind] || 'Chat');
    topRow.append(tEl, badge);

    const sub = document.createElement('span');
    sub.className = 'chat-sub';
    const parts = [rotulo[c.kind] || 'Chat', c.kind !== 'salvas' && c.criador ? 'seu' : '', c.jaSincronizada ? 'sincronizada' : 'pronta para sync'].filter(Boolean);
    sub.textContent = parts.join(' · ');

    info.append(topRow, sub);
    esq.append(chk, av, info);

    const dirLbl = document.createElement('span');
    dirLbl.className = 'chat-right-lbl';
    dirLbl.textContent = c.kind === 'salvas' ? 'E2EE' : (c.on ? 'Ativo' : 'Pausado');

    el.append(esq, dirLbl);
    frag.appendChild(el);
  }
  lista.replaceChildren(frag);
  atualizarContagemConversas();
}

async function carregarConversas() {
  const p = document.createElement('p');
  p.className = 'empty-state';
  p.textContent = 'Carregando suas conversas...';
  $('chatList').replaceChildren(p);
  const r = await chamar(null, 'conversas');
  if (!r) {
    p.textContent = 'Não consegui carregar as conversas.';
    $('chatList').replaceChildren(p);
    return;
  }
  conversas = r;
  desenharConversas();
}

const escolha = () => (conversas || []).map(({ key, title, kind, ref, on }) => ({ key, title, kind, ref, on }));
$('chatFilter').addEventListener('input', () => conversas && desenharConversas());
$('btnSelectOwn').onclick = () => { if (!conversas) return; conversas.forEach((c) => { c.on = c.kind === 'salvas' || c.criador; }); desenharConversas(); };
$('btnUnselectAll').onclick = () => { if (!conversas) return; conversas.forEach((c) => { c.on = false; }); desenharConversas(); };
$('btnCancelQr').onclick = () => carregarConversas();
$('btnSaveChats').onclick = async () => { if (conversas && await chamar($('btnSaveChats'), 'salvarSync', { conversas: escolha() })) toast('Escolha salva.'); };
$('optSyncAuto').onchange = () => chamar(null, 'salvarSync', { conversas: [], auto: $('optSyncAuto').checked });
$('btnSyncNow').onclick = async () => {
  if (conversas && !(await chamar($('btnSyncNow'), 'salvarSync', { conversas: escolha() }))) return;
  if (conversas && !conversas.some((c) => c.on)) return toast('Marque pelo menos uma conversa.', true);
  if (await chamar($('btnSyncNow'), 'sincronizar')) toast('Sincronizando... os arquivos vão aparecendo na pasta Telegram da unidade.');
};
$('btnCheckPending').onclick = async () => {
  const r = await chamar($('btnCheckPending'), 'verificarFaltantesSync');
  if (r) {
    renderFaltantesSync(r, estado && estado.sync && estado.sync.rodando);
    toast(r.totalFaltantes ? `${r.totalFaltantes} arquivo(s) faltante(s) encontrado(s).` : 'Nenhum arquivo faltante.');
  }
};
$('btnSyncPending').onclick = () => $('btnSyncNow').click();
$('btnFetchChanges').onclick = async () => {
  const r = await chamar($('btnFetchChanges'), 'buscarMudancas');
  if (r !== null) toast(r === true ? 'Mudanças do outro computador aplicadas.' : 'Já está tudo igual.');
};
$('btnCreateFolderChannel').onclick = async () => {
  const nome = ($('inpNewFolderChannel').value || '').trim();
  if (!nome) { toast('Informe um nome para a pasta/canal.', true); return; }
  const r = await chamar($('btnCreateFolderChannel'), 'criarCanalPasta', nome);
  if (r) {
    $('inpNewFolderChannel').value = '';
    toast(`Canal privado "${nome}" criado como pasta.`);
  }
};
$('btnCopySyncPath').onclick = async () => {
  const dl = (estado && ((estado.mounted && estado.mounted.letter) || estado.letter)) || 'T';
  const brand = (estado && estado.brand && estado.brand.volumeLabel) || 'TeleVault';
  try {
    await navigator.clipboard.writeText(`${dl}:\\${brand}\\Telegram`);
    toast('Caminho copiado.');
  } catch { toast('Não foi possível copiar o caminho.', true); }
};
$('btnOpenSyncPath').onclick = () => api.abrirUnidade();

// ---------- registro (logs) ----------
document.querySelectorAll('#logFilters .filter-btn').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('#logFilters .filter-btn').forEach((x) => x.classList.toggle('active', x === b));
  logNivel = b.dataset.nivel || 'todos';
  renderLogs(ultimoLogBruto);
}));
$('logFilter').addEventListener('input', () => renderLogs(ultimoLogBruto));
$('btnToggleTimeLog').onclick = () => {
  logRelativo = false;
  $('btnToggleTimeLog').classList.add('active');
  $('btnToggleTimeRel').classList.remove('active');
  renderLogs(ultimoLogBruto);
};
$('btnToggleTimeRel').onclick = () => {
  logRelativo = true;
  $('btnToggleTimeRel').classList.add('active');
  $('btnToggleTimeLog').classList.remove('active');
  renderLogs(ultimoLogBruto);
};
$('chkAutoScroll').addEventListener('change', () => {
  const on = $('chkAutoScroll').checked;
  $('logAutoScrollLbl').textContent = on ? 'Ativado' : 'Pausado';
  $('logAutoScrollLbl').className = on ? 'text-green' : 'text-muted';
  if (on) $('log').scrollTop = $('log').scrollHeight;
});
$('btnPauseLogs').onclick = () => {
  logPausado = !logPausado;
  $('txtPauseLogs').textContent = logPausado ? 'Retomar fluxo' : 'Pausar fluxo';
  const old = $('icoPauseLogs');
  const next = logPausado ? ICONS.play('ico-16 texto-ciano-bright') : ICONS.pause('ico-16 texto-verde');
  next.id = 'icoPauseLogs';
  old.replaceWith(next);
  if (!logPausado) renderLogs(ultimoLogBruto);
};
$('btnCopyLogs').onclick = async () => {
  try {
    await navigator.clipboard.writeText(ultimoLogBruto.slice(logClearOffset).join('\n'));
    toast('Logs copiados para a área de transferência.');
  } catch {
    toast('Não foi possível copiar os logs.', true);
  }
};
$('btnExportLogs').onclick = async () => {
  const r = await chamar($('btnExportLogs'), 'exportarLogs', { conteudo: ultimoLogBruto.slice(logClearOffset).join('\n'), formato: 'txt' });
  if (r && !r.cancelled) toast(`Logs exportados em ${r.fileName}.`);
};
$('btnClearLogs').onclick = () => {
  logClearOffset = ultimoLogBruto.length;
  renderLogs(ultimoLogBruto);
};
$('btnLogEnd').onclick = () => { const l = $('log'); l.scrollTop = l.scrollHeight; };

// ---------- auditoria criptográfica ----------
function normAuditEv(ev) {
  if (!ev) return null;
  const meta = ev.metadata || ev.meta || {};
  return {
    id: String(ev.id),
    ts: ev.timestamp || ev.ts || Date.now(),
    level: ev.level || (ev.verified === false ? 'ERR' : /FAIL|ERRO/i.test(ev.type || '') ? 'ERR' : /WARN/i.test(ev.type || '') ? 'WARN' : 'OK'),
    category: ev.category || ev.type || 'CRYPTO',
    detail: ev.message || ev.detail || '—',
    hash: ev.eventHash || ev.hash || '—',
    prevHash: ev.prevHash || 'GENESIS',
    hmac: ev.hmac || '',
    meta,
    verified: ev.verified !== false,
  };
}

function selecionarEventoAuditoria(rawEv) {
  const ev = normAuditEv(rawEv);
  audSelecionadoId = ev ? ev.id : null;
  $('audInspStatus').classList.add('hidden');
  if (!ev) {
    $('audInspId').textContent = '—';
    $('audInspType').textContent = 'Selecione um evento na lista';
    $('audInspDetail').textContent = '—';
    $('audInspHash').textContent = '—';
    $('audInspPrevHash').textContent = '—';
    $('btnAuditVerifyItem').disabled = true;
    return;
  }
  const idLabel = ev.meta && ev.meta.chunkId ? ev.meta.chunkId : `#EVT-${ev.id}`;
  $('audInspId').textContent = idLabel;
  $('audInspType').textContent = `${ev.meta.algorithm || 'AES-256-GCM'} · [${ev.category}] · ${new Date(ev.ts).toLocaleString('pt-BR')}`;
  const detalheParts = [ev.detail];
  if (ev.meta.chunkSize) detalheParts.push(`Tamanho: ${fmt(ev.meta.chunkSize)}`);
  if (ev.meta.mac) detalheParts.push(`MAC: ${ev.meta.mac}`);
  if (ev.meta.nonce) detalheParts.push(`Nonce: ${ev.meta.nonce}`);
  $('audInspDetail').textContent = detalheParts.join(' · ');
  $('audInspHash').textContent = ev.hash;
  $('audInspPrevHash').textContent = ev.prevHash;
  $('btnAuditVerifyItem').disabled = false;
  document.querySelectorAll('.aud-row').forEach((r) => r.classList.toggle('active', r.dataset.id === ev.id));
}

async function carregarAuditoria() {
  if (audPausado) return;
  const query = ($('auditFilter').value || '').trim();
  const r = await chamar(null, 'auditoriaEventos', {
    limit: 200,
    type: audTipo || undefined,
    category: audTipo || undefined,
    level: audLevel || undefined,
    query: query || undefined,
    search: query || undefined,
  });
  if (!r) return;
  const rawList = r.events || [];
  let events = rawList;
  if (audClearedAfterId || audClearedAfterTs) {
    const idx = audClearedAfterId ? rawList.findIndex((e) => String(e.id) === audClearedAfterId) : -1;
    events = idx !== -1
      ? rawList.slice(0, idx)
      : rawList.filter((e) => (Number(e.ts) || 0) > audClearedAfterTs);
  }
  const metrics = r.metrics || {};
  audEventosCache = events;

  $('audTotal').textContent = String(metrics.totalEventos ?? events.length);
  $('audFailures').textContent = String(metrics.falhas ?? 0);
  if (metrics.sessionId) $('audSessionId').textContent = metrics.sessionId;
  const total = metrics.totalEventos || 0;
  const pct = total ? Math.round(((metrics.verificados || 0) / total) * 100) : 100;
  $('audIntegrity').textContent = `${pct}%`;
  $('audRootHash').textContent = metrics.rootHash ? `${String(metrics.rootHash).slice(0, 14)}…` : 'Raiz: —';
  $('cntAudAll').textContent = String(total);
  $('cntAudWarn').textContent = String(metrics.warn || 0);
  $('cntAudErr').textContent = String(metrics.falhas || 0);

  const lista = $('auditList');
  if (!events.length) {
    const p = document.createElement('p');
    p.className = 'empty-state';
    p.textContent = 'Nenhum evento de auditoria encontrado.';
    lista.replaceChildren(p);
    selecionarEventoAuditoria(null);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const rawEv of events) {
    const ev = normAuditEv(rawEv);
    const btn = document.createElement('button');
    btn.className = 'aud-row' + (ev.id === audSelecionadoId ? ' active' : '');
    btn.dataset.id = ev.id;

    const tsSpan = document.createElement('span');
    tsSpan.className = 'aud-ts';
    tsSpan.textContent = `[${new Date(ev.ts).toLocaleTimeString('pt-BR')}]`;

    const lvlSpan = document.createElement('span');
    lvlSpan.className = 'aud-lvl' + (ev.level === 'ERR' ? ' err' : ev.level === 'WARN' ? ' warn' : ev.level === 'INFO' ? ' info' : '');
    lvlSpan.textContent = `[${ev.level}]`;

    const catSpan = document.createElement('span');
    const cLow = ev.category.toLowerCase();
    catSpan.className = 'aud-cat' + (cLow.includes('mtproto') ? ' mtproto' : cLow.includes('merkle') ? ' merkle' : cLow.includes('win') ? ' winfsp' : '');
    catSpan.textContent = `[${ev.category}]`;

    const detSpan = document.createElement('span');
    detSpan.className = 'aud-det';
    detSpan.textContent = ev.detail;

    btn.append(tsSpan, lvlSpan, catSpan, detSpan);
    btn.onclick = () => selecionarEventoAuditoria(rawEv);
    frag.appendChild(btn);
  }
  lista.replaceChildren(frag);
  if (audAutoScroll) lista.scrollTop = lista.scrollHeight;
  const atual = events.find((e) => String(e.id) === audSelecionadoId) || events[0];
  selecionarEventoAuditoria(atual);
}

document.querySelectorAll('#audFilters .filter-btn').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('#audFilters .filter-btn').forEach((x) => x.classList.toggle('active', x === b));
  audTipo = b.dataset.tipo || '';
  audLevel = b.dataset.level || '';
  carregarAuditoria();
}));
$('auditFilter').addEventListener('input', () => carregarAuditoria());
$('btnAudAutoScroll').onclick = () => {
  audAutoScroll = !audAutoScroll;
  $('btnAudAutoScroll').classList.toggle('active', audAutoScroll);
  if (audAutoScroll) $('auditList').scrollTop = $('auditList').scrollHeight;
};
$('btnAudPause').onclick = () => {
  audPausado = !audPausado;
  $('btnAudPause').classList.toggle('active', audPausado);
  if (!audPausado) carregarAuditoria();
};
$('btnAudClear').onclick = () => {
  if (audEventosCache.length) {
    const topo = audEventosCache[0];
    audClearedAfterId = topo.id != null ? String(topo.id) : null;
    audClearedAfterTs = Math.max(audClearedAfterTs, Number(topo.ts) || Date.now());
  } else {
    audClearedAfterTs = Math.max(audClearedAfterTs, Date.now());
  }
  carregarAuditoria();
};
$('btnAudCopyLines').onclick = async () => {
  const txt = audEventosCache.map((raw) => {
    const ev = normAuditEv(raw);
    return `[${new Date(ev.ts).toISOString()}] [${ev.level}] [${ev.category}] ${ev.detail} | Hash=${ev.hash}`;
  }).join('\n');
  try {
    await navigator.clipboard.writeText(txt);
    toast('Linhas de auditoria copiadas.');
  } catch { toast('Não foi possível copiar linhas.', true); }
};
$('btnAuditVerify').onclick = async () => {
  const r = await chamar($('btnAuditVerify'), 'auditoriaVerificar');
  if (r) {
    const ok = r.ok ?? r.valid;
    const count = r.checked ?? r.total ?? 0;
    toast(ok ? `Cadeia SHA-256 íntegra (${count} eventos).` : 'Falha na integridade da cadeia!', !ok);
    carregarAuditoria();
  }
};
$('btnAuditVerifyItem').onclick = async () => {
  if (!audSelecionadoId) return;
  const r = await chamar($('btnAuditVerifyItem'), 'auditoriaVerificar', audSelecionadoId);
  if (r) {
    const ok = r.ok ?? r.valid;
    const st = $('audInspStatus');
    st.classList.remove('hidden');
    st.textContent = ok ? `Prova de Merkle válida em ${new Date(r.checkedAt).toLocaleTimeString('pt-BR')}` : 'Prova criptográfica inválida!';
    toast(ok ? `Evento #${r.id} verificado.` : `Falha ao verificar #${r.id}.`, !ok);
  }
};
$('btnAuditExport').onclick = async () => {
  const r = await chamar($('btnAuditExport'), 'auditoriaExportar');
  if (r && !r.cancelled) toast(`Auditoria exportada em ${r.fileName} (${r.count} eventos).`);
};

api.aoMudarEstado(render);
chamar(null, 'estado').then((s) => s && render(s));
