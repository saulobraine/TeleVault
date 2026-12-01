// Interface do TeleVault (sem Node: só window.api via preload)
const $ = (id) => document.getElementById(id);
const api = window.api;
let estado = null;
let telaAtual = 'unidade';
let aba = 'qr';
let qrPedido = false;
let ultimoEstadoCofre = null;
const resetImportacoes = [];

function limparInputsSenha(...ids) {
  for (const id of ids) {
    const el = $(id);
    if (el) el.value = '';
  }
}

function limparTodasSenhasCofre() {
  limparInputsSenha(
    'inpVaultCriarSenha',
    'inpVaultCriarConfirma',
    'inpVaultDesbloquearSenha',
    'inpVaultSenhaAtual',
    'inpVaultTrocarNova',
    'inpVaultTrocarConfirma',
    'inpVaultExportSenha',
    'inpImportarSenhaCriar',
    'inpImportarSenhaDesbloquear',
    'inpImportarSenhaOpcoes',
  );
}

function fecharFluxosImportacao() {
  for (const reset of resetImportacoes) reset();
}

function erroInline(cartao, msg) {
  toast(msg, true);
  const el = cartao ? cartao.querySelector('.erro-inline') : null;
  if (el) { el.textContent = msg; el.classList.remove('oculto'); }
}

function limparErroInline(cartao) {
  const el = cartao ? cartao.querySelector('.erro-inline') : null;
  if (el) { el.textContent = ''; el.classList.add('oculto'); }
}

function syncOpcaoDpapi(chkId, dicaId, canRemember, defaultChecked, syncChecked) {
  const chk = $(chkId);
  const dica = $(dicaId);
  if (!chk) return;
  const disponivel = !!canRemember;
  chk.disabled = !disponivel;
  const label = chk.closest('.chave');
  if (label) label.classList.toggle('desabilitada', !disponivel);
  if (dica) dica.classList.toggle('oculto', disponivel);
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

  $('cartaoCriarCofre').classList.toggle('oculto', !(logado && vs === 'sem-cofre'));
  $('cartaoDesbloquearCofre').classList.toggle('oculto', !(logado && vs === 'bloqueado'));
  $('avisoIndiceRemoto').classList.toggle('oculto', !v.remoteLocked);

  syncOpcaoDpapi('chkVaultCriarLembrar', 'dicaVaultCriarDpapi', v.canRemember, false, mudou && vs === 'sem-cofre');
  syncOpcaoDpapi('chkVaultDesbloquearLembrar', 'dicaVaultDesbloquearDpapi', v.canRemember, v.remembered, mudou && vs === 'bloqueado');
  syncOpcaoDpapi('chkVaultTrocarLembrar', 'dicaVaultTrocarDpapi', v.canRemember, v.remembered, mudou && vs === 'desbloqueado');
  syncOpcaoDpapi('chkVaultImportarOpcoesLembrar', 'dicaVaultImportarOpcoesDpapi', v.canRemember, v.remembered, mudou);

  if (mudou) {
    fecharFluxosImportacao();
    limparErroInline($('cartaoCriarCofre'));
    limparErroInline($('cartaoDesbloquearCofre'));
    limparErroInline($('cartaoCofreOpcoes'));
  }

  const badge = $('badgeEstadoCofre');
  badge.textContent = rotulosCofre[vs] || 'Sem cofre';
  badge.className = 'badge-cofre ' + (rotulosCofre[vs] ? vs : 'sem-cofre');
  $('infoCofreRemember').textContent = v.remembered ? 'Chave lembrada neste computador (DPAPI).' : '';
  $('btVaultBloquear').classList.toggle('oculto', vs !== 'desbloqueado');
  $('btVaultBloquear').disabled = vs !== 'desbloqueado';
  $('secTrocarSenha').classList.toggle('oculto', vs !== 'desbloqueado');
  $('secExportarChave').classList.toggle('oculto', vs !== 'desbloqueado');
  $('dicaTrocaSenhaBloqueado').classList.toggle('oculto', vs === 'desbloqueado');

  ultimoEstadoCofre = vs;
}

const fmt = (b) => {
  if (!b) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(Math.floor(Math.log(b) / Math.log(1024)), u.length - 1);
  return (b / 1024 ** i).toFixed(i ? 1 : 0).replace('.', ',') + ' ' + u[i];
};

function toast(msg, erro) {
  const t = $('toast');
  t.textContent = msg; t.className = 'toast' + (erro ? ' erro' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('oculto'), erro ? 7000 : 3500);
}

async function chamar(botao, fn, ...args) {
  if (botao) botao.disabled = true;
  const erroEl = botao && botao.closest('.cartao') ? botao.closest('.cartao').querySelector('.erro-inline') : null;
  if (erroEl) erroEl.classList.add('oculto');
  try {
    const r = await api[fn](...args);
    if (!r || !r.ok) {
      const msg = (r && r.error) || 'Operação falhou.';
      toast(msg, true);
      if (erroEl) { erroEl.textContent = msg; erroEl.classList.remove('oculto'); }
      return null;
    }
    return r.data === undefined ? true : r.data;
  } catch (e) {
    const msg = (e && e.message) ? e.message : 'Erro de comunicação.';
    toast(msg, true);
    if (erroEl) { erroEl.textContent = msg; erroEl.classList.remove('oculto'); }
    return null;
  } finally { if (botao) botao.disabled = false; }
}

function mostrar(id) {
  for (const s of document.querySelectorAll('.tela')) s.classList.toggle('oculto', s.id !== id);
}

function aplicarMarca(brand) {
  if (!brand) return;
  document.title = brand.appName;
  $('brandName').textContent = brand.appName;
  $('brandTagline').textContent = brand.tagline;
  $('brandCanalLogin').textContent = brand.channelTitle;
  $('brandAvisoWinfsp').textContent = brand.appName;
  $('brandCaminho').textContent = brand.volumeLabel;
  $('brandOutrosPcs').textContent = brand.appName;
}

function render(s) {
  estado = s;
  const appName = (s.brand && s.brand.appName) || 'TeleVault';
  aplicarMarca(s.brand);

  const logado = s.status === 'conectado' || s.status === 'montado';
  document.querySelector('nav').classList.toggle('oculto', !logado);
  $('usuario').innerHTML = s.user ? `Conectado como<br><b></b>` : '';
  if (s.user) $('usuario').querySelector('b').textContent = s.user.name || s.user.phone;

  $('semChave').classList.toggle('oculto', !!s.hasApi);
  if (!logado) {
    mostrar('telaLogin');
    const reconectando = s.status === 'reconectando';
    $('passoReconectando').classList.toggle('oculto', !reconectando);
    $('dicaReconectando').textContent = s.semRede ? 'Sem internet ou o Telegram não respondeu. Tentando de novo sozinho... (o login continua salvo)' : 'Usando o login salvo. Não precisa escanear de novo.';
    const inicio = s.status === 'desconectado' || s.status === 'aguardando-qr';
    $('abas').classList.toggle('oculto', !(inicio && s.hasApi));
    $('passoQr').classList.toggle('oculto', !(inicio && s.hasApi && aba === 'qr'));
    $('passoTel').classList.toggle('oculto', !(inicio && s.hasApi && aba === 'tel'));
    $('passoCod').classList.toggle('oculto', s.status !== 'aguardando-codigo');
    $('passoSenha').classList.toggle('oculto', s.status !== 'aguardando-senha');
    document.querySelectorAll('.aba').forEach((x) => x.classList.toggle('ativo', x.dataset.aba === aba));
    if (s.qr) { $('qrImg').src = s.qr.dataUrl; $('qrCarregando').classList.add('oculto'); }
    else { $('qrImg').removeAttribute('src'); $('qrCarregando').classList.remove('oculto'); }
    if (s.hasApi && aba === 'qr' && s.status === 'desconectado' && !qrPedido) { qrPedido = true; api.qrIniciar(); }
    if (s.status === 'aguardando-qr') qrPedido = true;
  } else {
    qrPedido = false;
    mostrar({ unidade: 'telaUnidade', sync: 'telaSync', opcoes: 'telaOpcoes', registro: 'telaRegistro' }[telaAtual]);
    renderSync(s.sync);
  }

  // painel da unidade
  renderCofre(s, logado);
  const vs = (s.vault && s.vault.status) || 'sem-cofre';
  const podeMontar = logado && vs === 'desbloqueado';
  const m = s.mounted;
  $('disco').classList.toggle('montado', !!m);
  $('discoTitulo').textContent = m ? `${appName} (${m.letter}:)` : appName;
  $('discoSub').textContent = m
    ? 'Montado — abra pelo Explorador de Arquivos como um HD comum'
    : (!logado ? 'Desconectado' : vs === 'sem-cofre' ? 'Crie o cofre com senha mestra para montar' : vs === 'bloqueado' ? 'Cofre bloqueado — desbloqueie para montar' : 'Pronto para montar');
  $('discoUso').textContent = `${fmt(s.stats.bytes)} usados · espaço ilimitado`;
  $('btMontar').classList.toggle('oculto', !!m);
  $('btMontar').disabled = !podeMontar;
  $('btAbrir').classList.toggle('oculto', !m);
  $('btDesmontar').classList.toggle('oculto', !m);
  $('letra').disabled = !!m || !podeMontar;
  const sel = $('letra');
  const letras = [...new Set([...(m ? [m.letter] : []), ...s.freeLetters])].sort();
  const atual = m ? m.letter : (sel.value || s.letter);
  if (sel.dataset.l !== letras.join()) {
    const frag = document.createDocumentFragment();
    for (const L of letras) {
      const opt = document.createElement('option');
      opt.value = L;
      opt.textContent = `${L}:`;
      frag.appendChild(opt);
    }
    sel.replaceChildren(frag);
    sel.dataset.l = letras.join();
  }
  sel.value = letras.includes(atual) ? atual : (letras.includes(s.letter) ? s.letter : letras[letras.length - 1] || '');
  $('nArq').textContent = s.stats.files.toLocaleString('pt-BR');
  $('nPastas').textContent = s.stats.dirs.toLocaleString('pt-BR');
  $('nUso').textContent = fmt(s.stats.bytes);
  $('nModo').textContent = m ? (m.mode === 'rclone' ? 'Completo' : 'Nativo') : '—';
  $('avisoWinfsp').classList.toggle('oculto', s.winfsp);
  if (s.channel) $('nomeCanal').textContent = s.channel.title;
  const mi = s.miniaturas;
  $('infoMiniaturas').textContent = !mi || !mi.ligado ? 'Desligado.' : !s.mounted ? 'Começa quando a unidade estiver montada.'
    : mi.total ? `${mi.feitos.toLocaleString('pt-BR')} de ${mi.total.toLocaleString('pt-BR')} prontos${mi.rodando ? ' — preparando...' : mi.feitos >= mi.total ? ' ✓' : ''}` : (mi.ativo ? 'Começando...' : '');
  $('infoPrevias').textContent = s.previas ? `Em uso: ${fmt(s.previas.bytes)} (${s.previas.arquivos.toLocaleString('pt-BR')} prévias)` : '';

  const at = $('atividade');
  if (!s.activity.length) {
    const p = document.createElement('p');
    p.className = 'vazio';
    p.textContent = 'Nenhuma transferência agora.';
    at.replaceChildren(p);
  } else {
    const frag = document.createDocumentFragment();
    for (const a of s.activity) {
      const pct = a.total ? Math.min(100, (a.done / a.total) * 100) : 0;
      const el = document.createElement('div');
      el.className = 'item';
      const tipo = document.createElement('span');
      tipo.className = 'tipo';
      tipo.textContent = a.type;
      const nome = document.createElement('span');
      nome.className = 'nome';
      nome.textContent = a.name;
      const tam = document.createElement('span');
      tam.textContent = a.total ? `${fmt(a.done)} / ${fmt(a.total)}` : fmt(a.done);
      const barra = document.createElement('div');
      barra.className = 'barra';
      const barraFill = document.createElement('i');
      barraFill.style.width = `${pct.toFixed(1)}%`;
      barra.appendChild(barraFill);
      el.append(tipo, nome, tam, barra);
      frag.appendChild(el);
    }
    at.replaceChildren(frag);
  }
  const log = $('log');
  const fim = log.scrollTop + log.clientHeight >= log.scrollHeight - 10;
  log.textContent = s.log.join('\n');
  if (fim) log.scrollTop = log.scrollHeight;
}

// ---------- eventos ----------
document.querySelectorAll('.nav').forEach((b) => b.addEventListener('click', async () => {
  document.querySelectorAll('.nav').forEach((x) => x.classList.toggle('ativo', x === b));
  telaAtual = b.dataset.tela;
  if (telaAtual === 'opcoes') carregarOpcoes();
  if (telaAtual === 'sync' && !conversas) carregarConversas();
  if (estado) render(estado);
}));

$('btSalvarApi').onclick = async () => {
  const r = await chamar($('btSalvarApi'), 'salvarApi', { apiId: $('inpApiId').value, apiHash: $('inpApiHash').value });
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

const previa = () => { const v = $('tel').value.trim(); const n = normalizaTelefone(v); $('telPrevia').textContent = v ? (n ? 'O código vai para: ' + n : 'Número incompleto: digite DDD + número.') : ''; };
$('tel').addEventListener('input', previa);
document.querySelectorAll('.aba').forEach((b) => b.addEventListener('click', () => {
  aba = b.dataset.aba;
  document.querySelectorAll('.aba').forEach((x) => x.classList.toggle('ativo', x === b));
  if (aba === 'tel') { api.qrCancelar(); setTimeout(() => $('tel').focus(), 50); }
  else qrPedido = false;
  if (estado) render(estado);
}));
api.aoErro((m) => { toast(m, true); qrPedido = aba === 'qr'; setTimeout(() => { qrPedido = false; if (estado) render(estado); }, 5000); });
$('btCodigo').onclick = async () => {
  const r = await chamar($('btCodigo'), 'enviarCodigo', $('tel').value);
  if (r) { $('dicaCod').textContent = r.viaApp ? 'O código chegou no app do Telegram (conversa "Telegram").' : 'O código foi enviado por SMS.'; setTimeout(() => $('cod').focus(), 50); }
};
$('btVoltarTel').onclick = () => { aba = 'tel'; render({ ...estado, status: 'desconectado' }); };
$('btEntrar').onclick = async () => {
  const r = await chamar($('btEntrar'), 'entrar', $('cod').value);
  if (r && !r.needPassword) toast('Conectado! Montando a unidade...');
  if (r && r.needPassword) setTimeout(() => $('senha').focus(), 50);
};
$('btSenha').onclick = async () => {
  try {
    const r = await chamar($('btSenha'), 'senha', $('senha').value);
    if (r) toast('Conectado! Montando a unidade...');
  } finally {
    $('senha').value = '';
  }
};
for (const [inp, bt] of [['tel', 'btCodigo'], ['cod', 'btEntrar'], ['senha', 'btSenha']]) {
  $(inp).addEventListener('keydown', (e) => { if (e.key === 'Enter') $(bt).click(); });
}

$('btMontar').onclick = async () => {
  if (!estado || !estado.vault || estado.vault.status !== 'desbloqueado') {
    toast('Desbloqueie o cofre antes de montar a unidade.', true);
    return;
  }
  toast('Montando a unidade...');
  if (await chamar($('btMontar'), 'montar', $('letra').value)) toast('Unidade montada! Abra o Explorador de Arquivos.');
};

$('btVaultConfigurar').onclick = async () => {
  const password = $('inpVaultCriarSenha').value;
  const confirmacao = $('inpVaultCriarConfirma').value;
  const remember = !$('chkVaultCriarLembrar').disabled && $('chkVaultCriarLembrar').checked;
  if (!password) {
    erroInline($('cartaoCriarCofre'), 'Informe uma senha mestra.');
    return;
  }
  if (password !== confirmacao) {
    limparInputsSenha('inpVaultCriarConfirma');
    erroInline($('cartaoCriarCofre'), 'As senhas mestras não coincidem.');
    return;
  }
  try {
    const r = await chamar($('btVaultConfigurar'), 'vaultConfigurar', { password, remember });
    if (r) toast('Cofre criado e desbloqueado.');
  } finally {
    limparInputsSenha('inpVaultCriarSenha', 'inpVaultCriarConfirma');
  }
};

$('btVaultDesbloquear').onclick = async () => {
  const password = $('inpVaultDesbloquearSenha').value;
  const remember = !$('chkVaultDesbloquearLembrar').disabled && $('chkVaultDesbloquearLembrar').checked;
  if (!password) {
    erroInline($('cartaoDesbloquearCofre'), 'Informe a senha mestra.');
    return;
  }
  try {
    const r = await chamar($('btVaultDesbloquear'), 'vaultDesbloquear', { password, remember });
    if (r) toast('Cofre desbloqueado.');
  } finally {
    limparInputsSenha('inpVaultDesbloquearSenha');
  }
};

$('btVaultBloquear').onclick = async () => {
  try {
    const r = await chamar($('btVaultBloquear'), 'vaultBloquear');
    if (r) toast('Cofre bloqueado.');
  } finally {
    fecharFluxosImportacao();
    limparTodasSenhasCofre();
  }
};

$('btVaultTrocarSenha').onclick = async () => {
  const currentPassword = $('inpVaultSenhaAtual').value;
  const newPassword = $('inpVaultTrocarNova').value;
  const confirmacao = $('inpVaultTrocarConfirma').value;
  const remember = !$('chkVaultTrocarLembrar').disabled && $('chkVaultTrocarLembrar').checked;
  if (!currentPassword) {
    erroInline($('cartaoCofreOpcoes'), 'Informe a senha mestra atual.');
    return;
  }
  if (!newPassword) {
    erroInline($('cartaoCofreOpcoes'), 'Informe a nova senha mestra.');
    return;
  }
  if (newPassword !== confirmacao) {
    limparInputsSenha('inpVaultTrocarNova', 'inpVaultTrocarConfirma');
    erroInline($('cartaoCofreOpcoes'), 'A confirmação da nova senha mestra não coincide.');
    return;
  }
  try {
    const r = await chamar($('btVaultTrocarSenha'), 'vaultTrocarSenha', { currentPassword, newPassword, remember });
    if (r) toast('Senha mestra alterada com sucesso.');
  } finally {
    limparInputsSenha('inpVaultSenhaAtual', 'inpVaultTrocarNova', 'inpVaultTrocarConfirma');
  }
};

$('btVaultExportarChave').onclick = async () => {
  const exportPassword = $('inpVaultExportSenha').value;
  try {
    const r = await chamar($('btVaultExportarChave'), 'vaultExportarChave', { exportPassword });
    if (r && !r.cancelled) {
      toast(r.encrypted
        ? `Chave cifrada exportada em ${r.fileName}.`
        : `Chave exportada em ${r.fileName}. Guarde em local seguro.`);
    }
  } finally {
    limparInputsSenha('inpVaultExportSenha');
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
    box.classList.add('oculto');
  });

  btAbrir.onclick = async () => {
    fecharFluxosImportacao();
    limparErroInline(cartao);
    try {
      const r = await chamar(btAbrir, 'vaultImportarChave', { remember: getRemember() });
      if (!r || r.cancelled) return;
      if (r.needPassword) {
        pendingPath = r.filePath;
        box.classList.remove('oculto');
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
  cartaoId: 'cartaoCriarCofre',
  btAbrirId: 'btVaultImportarCriar',
  boxId: 'boxImportarCriar',
  inpId: 'inpImportarSenhaCriar',
  btConfirmarId: 'btConfirmarImportarCriar',
  btCancelarId: 'btCancelarImportarCriar',
  chkLembrarId: 'chkVaultCriarLembrar',
});

vincularImportacaoChave({
  cartaoId: 'cartaoDesbloquearCofre',
  btAbrirId: 'btVaultImportarDesbloquear',
  boxId: 'boxImportarDesbloquear',
  inpId: 'inpImportarSenhaDesbloquear',
  btConfirmarId: 'btConfirmarImportarDesbloquear',
  btCancelarId: 'btCancelarImportarDesbloquear',
  chkLembrarId: 'chkVaultDesbloquearLembrar',
});

vincularImportacaoChave({
  cartaoId: 'cartaoCofreOpcoes',
  btAbrirId: 'btVaultImportarOpcoes',
  boxId: 'boxImportarOpcoes',
  inpId: 'inpImportarSenhaOpcoes',
  btConfirmarId: 'btConfirmarImportarOpcoes',
  btCancelarId: 'btCancelarImportarOpcoes',
  chkLembrarId: 'chkVaultImportarOpcoesLembrar',
});

for (const [inp, bt] of [
  ['inpVaultCriarConfirma', 'btVaultConfigurar'],
  ['inpVaultDesbloquearSenha', 'btVaultDesbloquear'],
  ['inpVaultTrocarConfirma', 'btVaultTrocarSenha'],
]) {
  $(inp).addEventListener('keydown', (e) => { if (e.key === 'Enter') $(bt).click(); });
}
$('btAbrir').onclick = () => api.abrirUnidade();
$('btOutraConta').onclick = () => { qrPedido = false; api.pararReconexao(); };
$('btWinfsp').onclick = async () => { toast('Instalando o WinFsp... confirme a permissão do Windows.'); if (await chamar($('btWinfsp'), 'instalarWinfsp')) toast('WinFsp instalado! A unidade agora aceita arquivos de qualquer tamanho.'); };
$('btDesmontar').onclick = () => chamar($('btDesmontar'), 'desmontar');
$('letra').addEventListener('focus', () => api.letras());

async function carregarOpcoes() {
  const o = await chamar(null, 'opcoes');
  if (!o) return;
  $('optAutoMount').checked = o.autoMount;
  $('optAutoStart').checked = o.autoStart;
  $('optCache').value = o.cacheSizeGB;
  $('optMiniaturas').checked = o.miniaturas;
}
$('btSalvarOpc').onclick = async () => {
  if (await chamar($('btSalvarOpc'), 'salvarOpcoes', { autoMount: $('optAutoMount').checked, autoStart: $('optAutoStart').checked, cacheSizeGB: Number($('optCache').value), miniaturas: $('optMiniaturas').checked })) toast('Opções salvas.');
};
$('btBackup').onclick = async () => { if (await chamar($('btBackup'), 'backup')) toast('Índice salvo no canal.'); };
$('btDados').onclick = () => api.abrirDados();
$('btLimparPrevias').onclick = async () => { if (await chamar($('btLimparPrevias'), 'limparPrevias')) toast('Cache de carregamento limpo.'); };
$('btSair').onclick = async () => {
  if (!confirm('Sair da conta? A unidade será desmontada. Os arquivos continuam no canal do Telegram.')) return;
  try {
    await chamar($('btSair'), 'sair');
  } finally {
    fecharFluxosImportacao();
    limparTodasSenhasCofre();
  }
};

// ---------- sincronização ----------
let conversas = null;
const quando = (t) => (t ? new Date(t).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '');
function renderSync(sy) {
  if (!sy) return;
  const st = $('syncStatus');
  if (sy.rodando) {
    const p = sy.progresso;
    st.textContent = p ? `Sincronizando "${p.conversa}"... ${p.vistos} verificados, ${p.novos} novos` : 'Sincronizando...';
  } else if (sy.ultimo) st.textContent = `Última sincronização: ${quando(sy.ultimo)} · ${sy.marcadas} conversa(s) marcada(s)`;
  else st.textContent = sy.marcadas ? `${sy.marcadas} conversa(s) marcada(s). Clique em Sincronizar agora.` : 'Ainda não sincronizado. Marque as conversas abaixo e clique em Sincronizar agora.';
  $('syncBarra').classList.toggle('oculto', !sy.rodando);
  $('btSincronizar').disabled = !!sy.rodando;
  if (document.activeElement !== $('optSyncAuto')) $('optSyncAuto').checked = sy.auto;
  desenharPastas(sy.pastas || []);
}
let pastasAssin = '';
function desenharPastas(lista) {
  const assin = JSON.stringify(lista);
  if (assin === pastasAssin) return;
  pastasAssin = assin;
  const el = $('listaPastas');
  if (!lista.length) { el.innerHTML = '<p class="vazio">Nenhuma pasta ainda. Crie uma pasta na unidade ou um canal privado no Telegram.</p>'; return; }
  el.innerHTML = '';
  for (const p of lista) {
    const row = document.createElement('div');
    row.className = 'conv';
    row.innerHTML = '<span class="t"></span><span class="tag"></span>';
    row.querySelector('.t').textContent = p.path.slice(1) + (p.title && p.title !== p.path.slice(1) ? `  (canal "${p.title}")` : '');
    row.querySelector('.tag').textContent = p.apagado ? 'canal apagado no Telegram' : p.off ? 'fora da unidade' : `${p.arquivos} arquivo(s) · sincronizada`;
    if (p.off && !p.apagado) {
      const b = document.createElement('button');
      b.className = 'sec'; b.textContent = 'Trazer de volta';
      b.onclick = async () => { if (await chamar(b, 'reativarPasta', p.chave)) toast('Pasta de volta na unidade. Os arquivos vão aparecendo.'); };
      row.appendChild(b);
    }
    el.appendChild(row);
  }
}
const rotulo = { salvas: 'Mensagens Salvas', canal: 'Canal', grupo: 'Grupo' };
function desenharConversas() {
  const lista = $('listaConv');
  const f = $('filtroConv').value.trim().toLowerCase();
  lista.innerHTML = '';
  const mostrar = conversas.filter((c) => !f || c.title.toLowerCase().includes(f));
  if (!mostrar.length) { lista.innerHTML = '<p class="vazio">Nenhuma conversa encontrada.</p>'; return; }
  for (const c of mostrar) {
    const el = document.createElement('label');
    el.className = 'conv';
    el.innerHTML = '<input type="checkbox"><span class="t"></span><span class="tag"></span>';
    el.querySelector('input').checked = c.on;
    el.querySelector('input').onchange = (e) => { c.on = e.target.checked; };
    el.querySelector('.t').textContent = c.title;
    el.querySelector('.tag').textContent = [rotulo[c.kind], c.kind !== 'salvas' && c.criador ? 'seu' : '', c.jaSincronizada ? 'sincronizada' : ''].filter(Boolean).join(' · ');
    lista.appendChild(el);
  }
}
async function carregarConversas() {
  $('listaConv').innerHTML = '<p class="vazio">Carregando suas conversas...</p>';
  const r = await chamar(null, 'conversas');
  if (!r) { $('listaConv').innerHTML = '<p class="vazio">Não consegui carregar as conversas.</p>'; return; }
  conversas = r;
  desenharConversas();
}
const escolha = () => (conversas || []).map(({ key, title, kind, ref, on }) => ({ key, title, kind, ref, on }));
$('filtroConv').addEventListener('input', () => conversas && desenharConversas());
$('btMarcarMeus').onclick = () => { if (!conversas) return; conversas.forEach((c) => { c.on = c.kind === 'salvas' || c.criador; }); desenharConversas(); };
$('btDesmarcar').onclick = () => { if (!conversas) return; conversas.forEach((c) => { c.on = false; }); desenharConversas(); };
$('btSalvarConv').onclick = async () => { if (conversas && await chamar($('btSalvarConv'), 'salvarSync', { conversas: escolha() })) toast('Escolha salva.'); };
$('optSyncAuto').onchange = () => chamar(null, 'salvarSync', { conversas: [], auto: $('optSyncAuto').checked });
$('btSincronizar').onclick = async () => {
  if (conversas && !(await chamar($('btSincronizar'), 'salvarSync', { conversas: escolha() }))) return;
  if (conversas && !conversas.some((c) => c.on)) return toast('Marque pelo menos uma conversa.', true);
  if (await chamar($('btSincronizar'), 'sincronizar')) toast('Sincronizando... os arquivos vão aparecendo na pasta Telegram da unidade.');
};
$('btBuscar').onclick = async () => {
  const r = await chamar($('btBuscar'), 'buscarMudancas');
  if (r !== null) toast(r === true ? 'Mudanças do outro computador aplicadas.' : 'Já está tudo igual.');
};

api.aoMudarEstado(render);
chamar(null, 'estado').then((s) => s && render(s));
