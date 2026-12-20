const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');

type JsonRecord = Record<string, unknown>;
type Reconciliation = { screen: string; id: string; rationale: string; apply: (control: JsonRecord) => void };

const ROOT = path.resolve(__dirname, '..');
const PROTOTYPES = path.join(ROOT, 'prototypes');

function record(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}

function setResolution(control: JsonRecord, rationale: string): void {
  control.specificationStatus = 'confirmed';
  control.resolution = {
    decision: 'production-source-of-truth',
    rationale,
    resolvedAt: new Date().toISOString(),
  };
}

function resolveNavigation(control: JsonRecord): void {
  const spec = record(control.functionalSpec);
  const trigger = record(spec.trigger);
  const label = String(control.label || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const keyboard = label.includes('unidade') ? ['Ctrl+1', 'Cmd+1']
    : label.includes('sincronizar') ? ['Ctrl+2', 'Cmd+2']
      : label.includes('registro') ? ['Ctrl+4', 'Cmd+4'] : [];
  trigger.keyboard = keyboard;
  spec.trigger = trigger;

  if (label.includes('opcoes')) {
    spec.expectedBehavior = 'A tela Opções é aberta pela ação options no menu de perfil; não existe item Opções na sidebar de produção.';
  } else {
    const navigation = record(spec.navigation);
    const target = typeof navigation.targetScreen === 'string' ? navigation.targetScreen
      : typeof spec.navigation === 'string' ? spec.navigation : 'tela correspondente ao botão';
    spec.expectedBehavior = `O clique no botão .nav[data-tela] ativa a tela de produção ${target}; atalhos de teclado seguem exclusivamente Ctrl/Cmd+1 (Unidade), Ctrl/Cmd+2 (Sincronizar) e Ctrl/Cmd+4 (Registro).`;
  }
  control.functionalSpec = spec;
  setResolution(control, 'Divergência visual/atalho entre protótipo e renderer foi reconciliada usando SCREEN_MAP, CTRL_TAB_MAP e os handlers de navegação de renderer/app.ts como fonte de comportamento. O protótipo continua como referência visual.');
}

function applyControl(control: JsonRecord, rationale: string, update: (spec: JsonRecord, control: JsonRecord) => void): void {
  const spec = record(control.functionalSpec);
  update(spec, control);
  control.functionalSpec = spec;
  setResolution(control, rationale);
}

const reconciliations: Reconciliation[] = [];
const navigationScreens = [
  'arquivos-no-drive', 'auditoria', 'desbloquear-cofre', 'entrar-no-telegram',
  'opcoes', 'sincronizar', 'transferencias', 'unidade-montada',
];

for (const screen of navigationScreens) {
  const directory = path.join(PROTOTYPES, screen);
  const file = path.join(directory, 'actions.json');
  const document = JSON.parse(fs.readFileSync(file, 'utf8')) as JsonRecord;
  const controls = Array.isArray(document.controls) ? document.controls as JsonRecord[] : [];
  for (const control of controls) {
    const id = String(control.id || '');
    const mapping = record(control.productionMapping);
    const isNavigation = /^a-(?:4|5|6|7|9|10|11|12|13)$/.test(id)
      && ['_navigateTo', '_runProfileAction', 'TeleVaultApp._navigateTo', 'TeleVaultApp._runProfileAction', 'showScreen'].includes(String(mapping.method || ''));
    if (!isNavigation || control.specificationStatus !== 'conflict') continue;
    reconciliations.push({
      screen, id,
      rationale: 'A navegação e os atalhos do renderer prevalecem sobre os rótulos/atalhos divergentes do protótipo.',
      apply: resolveNavigation,
    });
  }
}

function add(screen: string, id: string, rationale: string, update: (spec: JsonRecord, control: JsonRecord) => void): void {
  reconciliations.push({ screen, id, rationale, apply: (control) => applyControl(control, rationale, update) });
}

const pinIds = ['button-46', 'button-49', 'button-52', 'button-55', 'button-58', 'button-61', 'button-73', 'button-76', 'button-79', 'button-82', 'button-85', 'button-88'];
for (const id of pinIds) {
  add('arquivos-no-drive', id,
    'A ação de produção é fileContextAction(action=pin), que marca o arquivo para cache offline; o rótulo/feedback de download simulado do protótipo não define o comportamento.',
    (spec) => {
      spec.expectedBehavior = 'Executa fileContextAction com action=pin para marcar o arquivo no cache offline; não inicia um download genérico simulado.';
      spec.sideEffects = ['Solicita a fixação do arquivo no cache offline por meio de fileContextAction(action=pin).'];
      const feedback = record(spec.feedback);
      feedback.success = 'Mensagem retornada pela ação de produção ou confirmação padrão de ação aplicada.';
      spec.feedback = feedback;
    });
}

for (const screen of ['arquivos-no-drive', 'unidade-montada']) {
  add(screen, 'button-2',
    'O botão inicia a verificação real de atualização (checkForUpdates); o progresso de download simulado no protótipo não é comportamento de produção. Instalação é uma ação separada (installUpdate).',
    (spec) => {
      spec.expectedBehavior = 'Executa _checkUpdates() e IPC checkForUpdates; a instalação só ocorre em ação separada quando uma atualização está pronta.';
      spec.stateChanges = ['updateStatus reflete o estado real da verificação e o resultado recebido do processo principal.'];
      const feedback = record(spec.feedback);
      feedback.type = 'inline';
      feedback.loading = 'Verificando atualizações...';
      spec.feedback = feedback;
    });
}

add('arquivos-no-drive', 'btn-clear-nvme-cache',
  'O fluxo de produção agora exige confirmação antes de nvmeCacheClear (com fallback limparPrevias); a capacidade exibida é derivada do estado real e não deve ser fixada no mock do protótipo.',
  (spec) => {
    spec.expectedBehavior = 'Após confirmação, chama nvmeCacheClear (ou limparPrevias como fallback) e atualiza o indicador conforme o estado retornado pelo backend.';
    spec.confirmation = { required: true, message: 'Limpar o cache local NVMe? Arquivos poderão precisar ser baixados novamente.', confirmAction: 'Executar limpeza', cancelAction: 'Manter cache' };
    spec.stateChanges = ['O estado de uso do cache é atualizado após a resposta do backend.'];
  });

for (const screen of ['sincronizar', 'transferencias']) {
  add(screen, 'a-17',
    'O handler de logout em renderer/app.ts apresenta confirmação; cancelar mantém a sessão e confirmar invoca o IPC sair.',
    (spec) => {
      spec.expectedBehavior = 'Solicita confirmação; se cancelada, mantém a sessão. Se confirmada, invoca IPC sair e o fluxo de encerramento da sessão.';
      spec.confirmation = { required: true, message: 'Sair da conta? A unidade será desmontada. Os arquivos continuam no canal do Telegram.', confirmAction: 'Executar IPC sair', cancelAction: 'Manter sessão ativa' };
    });
}

add('transferencias', 'button-35',
  'A produção oferece retentativa por parte com erro via retentarParteTransferencia; não há retentativa genérica de arquivo inteiro na linha.',
  (spec) => {
    spec.expectedBehavior = 'Exibe retentativa somente nas partes com erro e invoca retentarParteTransferencia com o identificador da transferência e índice da parte.';
    spec.testability = { ...record(spec.testability), automationId: '[data-retry-part]', recommendedAssertions: ['Somente parte em erro oferece retentativa', 'retentarParteTransferencia recebe item.id e partIndex'] };
  });

add('transferencias', 'button-36',
  'A remoção individual de erro histórico não existe em produção; o histórico é limpo globalmente e transferências ativas possuem cancelamento separado.',
  (spec) => {
    spec.expectedBehavior = 'A ação de remoção individual não está disponível em produção; limpar histórico remove o histórico global e cancelar atua apenas em transferências ativas.';
    spec.purpose = 'Registrar a ausência intencional de remoção unitária de erros históricos na interface de produção.';
  });

add('registro', 'btnClearLogs',
  'A produção apenas avança _clearOffset e re-renderiza a visualização; não exclui os arquivos de log persistidos, portanto não é uma operação destrutiva que exija confirmação.',
  (spec) => {
    spec.expectedBehavior = 'Avança _clearOffset para _rawLines.length e re-renderiza a visualização vazia; os logs persistidos não são apagados.';
    spec.confirmation = { required: false, message: null, confirmAction: null, cancelAction: null };
    spec.sideEffects = [];
  });

add('unidade-montada', 'drive-letter',
  'DriveView popula as letras livres a partir do estado; o seletor é desabilitado quando montado, sem permissão, durante montagem ou em modo nativo, e fica oculto em modo nativo.',
  (spec) => {
    spec.expectedBehavior = 'Lista letras livres reportadas pelo estado (com fallback para a letra atual/T:) e desabilita ou oculta o seletor conforme mounted, canMount, mounting e nativeMode.';
    spec.stateChanges = ['As opções refletem freeLetters do estado atual; o seletor não fica editável em modo nativo ou enquanto a unidade está montada/em montagem.'];
  });

add('unidade-montada', 'btn-transfers',
  'O botão navega para Transferências por clique; CTRL_TAB_MAP não define Ctrl/Cmd+3, portanto o protótipo não pode anunciar esse atalho como funcional.',
  (spec) => {
    const trigger = record(spec.trigger);
    trigger.keyboard = [];
    spec.trigger = trigger;
    spec.expectedBehavior = 'Aciona o botão .nav[data-tela=transferencias] por clique; não existe atalho Ctrl/Cmd+3 no CTRL_TAB_MAP de produção.';
  });

const optionSwitches = [
  {
    id: 'button-19',
    label: 'Montar a unidade automaticamente ao abrir',
    setting: 'autoMount',
    rationale: 'O controle corresponde ao optAutoMount em produção e persiste a opção autoMount por OptionsView.saveCurrent().',
  },
  {
    id: 'button-20',
    label: 'Iniciar com o Windows',
    setting: 'autoStart',
    rationale: 'O controle corresponde ao optAutoStart em produção e persiste autoStart, incluindo aviso quando o Windows bloqueia a inicialização.',
  },
  {
    id: 'button-21',
    label: 'Pré-carregamento automático de miniaturas',
    setting: 'miniaturas',
    rationale: 'O controle corresponde ao optThumbnails em produção e persiste miniaturas por OptionsView.saveCurrent().',
  },
];

for (const item of optionSwitches) {
  add('opcoes', item.id, item.rationale, (spec, control) => {
    spec.purpose = `Alternar a preferência "${item.label}" (${item.setting}).`;
    spec.expectedBehavior = `Atualiza a preferência ${item.setting} por meio de OptionsView e persiste as opções; o estado visual acompanha o valor retornado pelo estado salvo.`;
    spec.stateChanges = [`options.${item.setting} atualizado`];
    const accessibility = record(spec.accessibility);
    accessibility.role = 'switch';
    accessibility.accessibleName = item.label;
    accessibility.keyboardAccessible = true;
    spec.accessibility = accessibility;
    spec.testability = { ...record(spec.testability), automationId: item.setting, recommendedAssertions: [`Alterar ${item.setting} atualiza a opção persistida`] };
    control.label = item.label;
    control.acao = `Alternar ${item.label}`;
    control.productionMapping = { module: 'renderer/modules/options-view.ts', method: 'OptionsView.saveCurrent', ipcChannel: 'salvarOpcoes' };
    const evidence = Array.isArray(control.evidence) ? control.evidence as JsonRecord[] : [];
    evidence.push({
      source: 'renderer/index.html + renderer/modules/options-view.ts',
      type: 'PRODUCTION',
      description: `Controle de produção #opt${item.setting === 'autoMount' ? 'AutoMount' : item.setting === 'autoStart' ? 'AutoStart' : 'Thumbnails'} e persistência em OptionsView.saveCurrent().`,
    });
    control.evidence = evidence;
    control.ambiguities = [];
    const testCases = Array.isArray(control.testCases) ? control.testCases as JsonRecord[] : [];
    for (const testCase of testCases) {
      testCase.title = `Alternar e persistir ${item.label}`;
      testCase.expectedResults = [`A preferência ${item.setting} é atualizada e persistida.`];
      testCase.assertions = [`OptionsView.saveCurrent persiste ${item.setting}.`];
    }
  });
}

const byScreen = new Map<string, JsonRecord[]>();
for (const item of reconciliations) {
  const list = byScreen.get(item.screen) || [];
  list.push(item as unknown as JsonRecord);
  byScreen.set(item.screen, list);
}

let applied = 0;
let resolved = 0;
for (const [screen, items] of byScreen) {
  const file = path.join(PROTOTYPES, screen, 'actions.json');
  const document = JSON.parse(fs.readFileSync(file, 'utf8')) as JsonRecord;
  const controls = Array.isArray(document.controls) ? document.controls as JsonRecord[] : [];
  let changed = false;
  for (const item of items) {
    const id = String(item.id);
    const control = controls.find((candidate) => candidate.id === id);
    if (!control) throw new Error(`Reconciliation target missing: ${screen}/${id}`);
    if (control.specificationStatus !== 'conflict' && control.specificationStatus !== 'inferred') {
      if (record(control.resolution).decision === 'production-source-of-truth') {
        resolved += 1;
        continue;
      }
      throw new Error(`Reconciliation target is not an eligible unresolved specification: ${screen}/${id}`);
    }
    const rule = reconciliations.find((candidate) => candidate.screen === screen && candidate.id === id);
    if (!rule) throw new Error(`Reconciliation rule missing: ${screen}/${id}`);
    rule.apply(control);
    applied += 1;
    resolved += 1;
    changed = true;
  }
  if (changed) fs.writeFileSync(file, JSON.stringify(document, null, 2) + '\n');
}

let totalResolved = 0;
for (const entry of fs.readdirSync(PROTOTYPES, { withFileTypes: true }).filter((item) => item.isDirectory())) {
  const file = path.join(PROTOTYPES, entry.name, 'actions.json');
  if (!fs.existsSync(file)) continue;
  const document = JSON.parse(fs.readFileSync(file, 'utf8')) as JsonRecord;
  const controls = Array.isArray(document.controls) ? document.controls as JsonRecord[] : [];
  totalResolved += controls.filter((control) => record(control.resolution).decision === 'production-source-of-truth').length;
}
if (totalResolved !== 63) throw new Error(`Expected 63 evidence-backed reconciliations, found ${totalResolved}.`);
console.log(`Applied ${applied} new evidence-backed reconciliations (${totalResolved}/63 total); the unresolved 2FA help destination remains untouched.`);

export {};
