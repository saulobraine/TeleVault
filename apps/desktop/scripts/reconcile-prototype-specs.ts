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

for (const screen of ['arquivos-no-drive', 'unidade-montada']) {
  add(screen, 'a-17',
    'TeleVaultApp._runProfileAction("logout") solicita confirmação antes de invocar IPC sair; cancelar preserva a sessão.',
    (spec) => {
      spec.expectedBehavior = 'Solicita confirmação; se cancelada, mantém a sessão. Se confirmada, invoca IPC sair e o fluxo de encerramento da sessão.';
      spec.confirmation = { required: true, message: 'Sair da conta? A unidade será desmontada. Os arquivos continuam no canal do Telegram.', confirmAction: 'Executar IPC sair', cancelAction: 'Manter sessão ativa' };
    });
}

for (const id of ['button-5', 'button-6', 'button-7']) {
  const labels: Record<string, string> = { 'button-5': 'Minimizar', 'button-6': 'Maximizar/restaurar', 'button-7': 'Fechar' };
  const channels: Record<string, string> = { 'button-5': 'winMinimize', 'button-6': 'winMaximize', 'button-7': 'winClose' };
  add('arquivos-no-drive', id,
    `O controle de janela é vinculado por TeleVaultApp._bindWindowControls e chama o IPC ${channels[id]}.`,
    (spec) => {
      spec.expectedBehavior = `Executa ${channels[id]} pelo bridge IPC do Electron para ${labels[id].toLowerCase()} a janela.`;
      spec.sideEffects = [`Solicita ao processo principal a ação ${channels[id]}.`];
    });
}

add('arquivos-no-drive', 'button-19',
  'FilesView._openInExplorer invoca abrirUnidade e trata a resposta do processo principal.',
  (spec) => {
    spec.expectedBehavior = 'Abre a raiz da unidade no Explorador do Windows pelo IPC abrirUnidade; falhas são apresentadas ao usuário.';
  });

for (const id of ['button-20', 'button-21', 'button-22', 'button-23', 'button-24', 'button-25', 'button-26', 'button-27', 'button-28', 'button-29', 'button-30', 'button-37', 'button-40', 'button-43', 'button-64', 'button-67', 'button-70']) {
  add('arquivos-no-drive', id,
    'A navegação real chama FilesView.load(dir), que solicita listarArquivos ao processo principal e substitui a listagem pelo resultado recebido; o breadcrumb é derivado do caminho retornado.',
    (spec) => {
      spec.expectedBehavior = 'Navega para o diretório selecionado, solicita listarArquivos ao processo principal, substitui a lista de entradas pelo resultado e atualiza caminho, breadcrumb e contagem. Em falha, mantém a navegação atual e apresenta estado de erro.';
      spec.stateChanges = ['currentDir e entries passam a refletir a resposta atual de listarArquivos.', 'Breadcrumb e contagem são re-renderizados com o caminho e as entradas retornados.'];
    });
}

add('arquivos-no-drive', 'btn-start-upload',
  'FilesView._commitQueuedUploads envia a fila validada por uploadArquivos, trata resposta e atualiza a listagem; não cria itens apenas em memória.',
  (spec) => {
    spec.expectedBehavior = 'Valida a fila, invoca uploadArquivos com os arquivos e destinos selecionados, apresenta o resultado, limpa/fecha a fila quando aplicável e atualiza a listagem.';
    spec.sideEffects = ['Envia os arquivos selecionados para o backend de upload cifrado.', 'Atualiza a fila e a listagem conforme o resultado do IPC.'];
  });

for (const screen of ['auditoria', 'sincronizar', 'transferencias']) {
  add(screen, 'button-2',
    'UpdatesView._checkUpdates chama checkForUpdates e apresenta o status retornado; não simula progresso de download local. A instalação é uma ação separada via installUpdate quando o status fica downloaded.',
    (spec) => {
      spec.expectedBehavior = 'Executa checkForUpdates, atualiza a apresentação conforme o status real (checking, downloaded, error ou disabled) e exibe feedback; a instalação só ocorre em ação separada quando o status é downloaded.';
      spec.stateChanges = ['updateStatus recebe o estado retornado pelo processo principal.'];
    });
}

add('arquivos-no-drive', 'button-1',
  'O gatilho [data-update-trigger] em UpdatesView._bindPopover alterna o popover de atualização e sincroniza aria-expanded; não instala a atualização.',
  (spec) => {
    spec.expectedBehavior = 'Abre/fecha o popover de atualizações e atualiza aria-expanded; verificação e instalação são ações separadas dentro do popover.';
    spec.accessibility = { ...record(spec.accessibility), ariaExpanded: true, keyboardAccessible: true };
  });

add('arquivos-no-drive', 'button-4',
  'O botão de instalação/reinício invoca installUpdate por IPC; o status downloaded é condição para exibi-lo.',
  (spec) => {
    spec.expectedBehavior = 'Quando updateStatus.state é downloaded, invoca installUpdate para instalar a atualização e reiniciar o aplicativo.';
    spec.preconditions = [...(Array.isArray(spec.preconditions) ? spec.preconditions : []), 'updateStatus.state deve ser downloaded.'];
  });

add('drive-sync-blocked-empty-states', 'button-12',
  'FilesView._clearNvmeCache solicita confirmação e então chama nvmeCacheClear ou limparPrevias; a ação existe em produção.',
  (spec) => {
    spec.expectedBehavior = 'Solicita confirmação e, se aceita, limpa o cache local por nvmeCacheClear (ou limparPrevias como fallback), apresentando o resultado da operação.';
    spec.confirmation = { required: true, message: 'Limpar o cache local NVMe? Arquivos poderão precisar ser baixados novamente.', confirmAction: 'Executar limpeza', cancelAction: 'Manter cache' };
  });

add('drive-sync-pane-errors-pause', 'button-4',
  'O botão de sincronização invoca a ação de produção sincronizar; seu efeito é iniciar o fluxo de sincronização e não uma recuperação genérica de erro.',
  (spec) => {
    spec.expectedBehavior = 'Invoca sincronizar pelo bridge IPC para iniciar a sincronização da pasta/canal conforme o contexto atual.';
  });

add('drive-sync-pane-errors-pause', 'button-8',
  'O botão usa o mesmo handler sincronizar, mas permanece desabilitado enquanto o estado de erro/pausa não permite a ação.',
  (spec) => {
    spec.expectedBehavior = 'Quando habilitado, invoca sincronizar; permanece desabilitado enquanto as condições de erro/pausa do estado impedem a sincronização.';
    spec.preconditions = [...(Array.isArray(spec.preconditions) ? spec.preconditions : []), 'Estado do canal permite iniciar sincronização.'];
  });

add('registro', 'logout',
  'O handler TeleVaultApp._runProfileAction("logout") solicita confirmação antes de chamar IPC sair; a sessão permanece ativa quando o usuário cancela.',
  (spec) => {
    spec.expectedBehavior = 'Solicita confirmação; se cancelada, mantém a sessão. Se confirmada, invoca IPC sair e o fluxo de encerramento da sessão.';
    spec.confirmation = { required: true, message: 'Sair da conta? A unidade será desmontada. Os arquivos continuam no canal do Telegram.', confirmAction: 'Executar IPC sair', cancelAction: 'Manter sessão ativa' };
  });

add('drive-sync-navigation-f1', 'button-6',
  'A ação contextual Manter offline corresponde a fileContextAction(action=pin), implementada em FilesView._executeContextAction e disponível nos controles de linha/contexto da listagem.',
  (spec, control) => {
    spec.expectedBehavior = 'Marca o arquivo selecionado para cache offline por fileContextAction com action=pin; o estado de fixação é atualizado pelo backend.';
    spec.productionMapping = { module: 'renderer/modules/files-view.ts', method: 'FilesView._executeContextAction', ipcChannel: 'fileContextAction', action: 'pin' };
    const evidence = Array.isArray(control.evidence) ? control.evidence as JsonRecord[] : [];
    evidence.push({ source: 'renderer/modules/files-renderers.ts + renderer/modules/files-view.ts', type: 'PRODUCTION', description: 'Ações de linha e menu contextual chamam onExecuteAction(entry, "pin"), que encaminha fileContextAction(action=pin).' });
    control.evidence = evidence;
  });

add('entrar-no-telegram', 'button-12',
  'AuthView._bindLoginActions conecta #btnSendCode a _sendCode; AuthView.normalizePhone normaliza o número e o bridge IPC invoca enviarCodigo no processo principal, que delega para Engine.sendCode.',
  (spec) => {
    spec.expectedBehavior = 'Normaliza o telefone informado, invoca IPC enviarCodigo e, em sucesso, move o foco para o campo de código; o estado de autenticação recebido controla a exibição da etapa aguardando-codigo.';
    spec.stateChanges = ['O processo principal solicita o código MTProto e publica o estado de autenticação correspondente.'];
    spec.productionMapping = { module: 'renderer/modules/auth-view.ts', method: 'AuthView._sendCode', normalization: 'AuthView.normalizePhone', control: 'btnSendCode', ipcChannel: 'enviarCodigo', mainHandler: 'handleEnviarCodigo' };
    spec.testability = { ...record(spec.testability), recommendedAssertions: ['Telefone é normalizado antes do IPC.', 'enviarCodigo recebe o telefone normalizado.', 'Sucesso move o foco para codeInput.'] };
  });

add('entrar-no-telegram', 'a-10',
  'A ajuda de 2FA abre a FAQ oficial do Telegram por um IPC dedicado e allowlisted; o renderer não aceita URL arbitrária.',
  (spec, control) => {
    spec.purpose = 'Abrir a documentação oficial do Telegram sobre verificação em duas etapas.';
    spec.expectedBehavior = 'Ao clicar em Precisa de ajuda com o 2FA?, AuthView invoca openTelegramTwoStepHelp; o processo principal abre https://telegram.org/faq no navegador padrão.';
    spec.navigation = { type: 'external', url: 'https://telegram.org/faq' };
    spec.stateChanges = [];
    spec.sideEffects = ['Abre a FAQ oficial do Telegram no navegador padrão.'];
    spec.failureScenarios = ['Se o navegador externo não puder ser aberto, o IPC retorna erro sanitizado pelo envelope padrão.'];
    spec.testability = { ...record(spec.testability), automationId: 'btnTwoStepHelp', recommendedAssertions: ['O controle acessível está presente na tela de login.', 'O clique invoca openTelegramTwoStepHelp sem receber URL do renderer.'] };
    control.observacoes = 'Destino definido como FAQ oficial do Telegram; canal IPC fixo, sem URL fornecida pelo renderer.';
    control.productionMapping = { module: 'renderer/modules/auth-view.ts', method: 'AuthView._bindTabs', control: 'btnTwoStepHelp', ipcChannel: 'openTelegramTwoStepHelp', mainHandler: 'ipc-handlers.ts / shell.openExternal' };
    control.ambiguities = [];
    const evidence = Array.isArray(control.evidence) ? control.evidence as JsonRecord[] : [];
    evidence.push({ source: 'apps/desktop/renderer/modules/auth-view.ts', type: 'PRODUCTION', description: 'AuthView._bindTabs conecta btnTwoStepHelp ao IPC openTelegramTwoStepHelp.' });
    evidence.push({ source: 'apps/desktop/src/main/ipc/ipc-handlers.ts', type: 'PRODUCTION', description: 'O handler abre URL fixa https://telegram.org/faq por shell.openExternal.' });
    evidence.push({ source: 'apps/desktop/tests/auth-view-send-code.test.js', type: 'TEST', description: 'Teste valida que o clique invoca openTelegramTwoStepHelp sem aceitar URL arbitrária.' });
    control.evidence = evidence;
    for (const testCase of Array.isArray(control.testCases) ? control.testCases as JsonRecord[] : []) {
      testCase.title = 'Ajuda 2FA abre a FAQ oficial do Telegram';
      testCase.type = 'functional';
      testCase.priority = 'P2';
      testCase.preconditions = ['Tela de login visível.'];
      testCase.steps = ['Localizar Precisa de ajuda com o 2FA?', 'Acionar o controle por clique ou teclado.'];
      testCase.expectedResults = ['O IPC openTelegramTwoStepHelp é invocado.', 'O processo principal abre a FAQ oficial https://telegram.org/faq.'];
      testCase.assertions = ['O renderer não envia uma URL arbitrária.', 'O handler usa somente o destino oficial allowlisted.'];
      testCase.automationStatus = 'ready';
      testCase.evidence = ['apps/desktop/tests/auth-view-send-code.test.js', 'apps/desktop/src/main/ipc/ipc-handlers.ts'];
    }
  });

add('drive-sync-pane-errors-pause', 'button-6',
  'O botão Trazer de volta é implementado por buildFolderCard e SyncView._reactivateFolder, que chama IPC reativarPasta com a chave do canal.',
  (spec) => {
    spec.expectedBehavior = 'Para uma pasta fora da unidade e não apagada, chama reativarPasta com a chave do canal e informa que a pasta voltou à unidade.';
    spec.productionMapping = { module: 'renderer/modules/sync-view.ts', method: 'SyncView._reactivateFolder', ipcChannel: 'reativarPasta' };
  });

add('drive-sync-pane-errors-pause', 'button-3',
  'O botão Ver detalhes é renderizado por buildFolderCard para erros por pasta e abre SyncView._showSyncErrorDetails, que exibe apenas caminho relativo, kind, mensagem do catálogo, contagem, data e orientação de recuperação.',
  (spec) => {
    spec.expectedBehavior = 'Abre um diálogo de detalhes da falha da pasta com caminho relativo, classificação, mensagem sanitizada, ocorrências, última ocorrência e orientação de recuperação; o código interno e exceções cruas nunca são exibidos.';
    spec.productionMapping = { module: 'renderer/modules/sync-renderers.ts', method: 'buildFolderCard', delegatedMethod: 'SyncView._showSyncErrorDetails', dialog: 'sync-error-details-dialog', fields: ['path', 'kind', 'message', 'count', 'at', 'retryable'] };
    spec.testability = { ...record(spec.testability), recommendedAssertions: ['Diálogo abre para a pasta afetada.', 'Mensagem vem do catálogo e os metadados são exibidos.', 'Código interno e texto de exceção não aparecem na interface.'] };
  });

add('drive-sync-pane-errors-pause', 'button-5',
  'buildFolderCard oferece Tentar de novo somente quando FolderSyncError.retryable é true; o callback abre FilesView.openDriveSyncForPaths e exige uma prévia nova, sem reenviar cegamente o job anterior.',
  (spec) => {
    spec.expectedBehavior = 'Para falhas classificadas como retryable, reabre o diálogo de sincronização no escopo selected da pasta afetada e recalcula a prévia antes de qualquer alteração; erros não retentáveis não exibem este botão.';
    spec.productionMapping = { module: 'renderer/modules/sync-renderers.ts', method: 'buildFolderCard', guard: 'folderError.retryable', caller: 'SyncView._renderFolders', delegatedMethod: 'FilesView.openDriveSyncForPaths', ipcChannel: 'previewDriveSync' };
    spec.testability = { ...record(spec.testability), recommendedAssertions: ['Tentar de novo aparece apenas quando retryable é true.', 'O callback recebe a pasta afetada.', 'Uma nova prévia é exigida antes de qualquer mutação.'] };
  });

for (const id of ['button-1', 'button-2']) {
  add('drive-sync-pane-errors-pause', id,
    'O frame F1 declara explicitamente que os dois atalhos Tentar de novo reabrem o diálogo de sincronização com escopo selected=[pasta], para revalidar os itens sem repetir cegamente o job. FilesView._onSyncedFolderAction implementa esse caminho para estado error via _openDriveSyncDialog.',
    (spec) => {
      spec.expectedBehavior = 'Reabre o diálogo de sincronização com escopo selected contendo somente o caminho da pasta afetada; a prévia é recalculada antes de qualquer alteração e o job anterior não é repetido cegamente.';
      spec.preconditions = [...(Array.isArray(spec.preconditions) ? spec.preconditions : []), 'A pasta afetada está identificada e possui estado error.'];
      spec.productionMapping = { module: 'renderer/modules/files-view.ts', method: 'FilesView._onSyncedFolderAction', delegatedMethod: 'FilesView._openDriveSyncDialog', scope: 'selected:[pasta.path]' };
      spec.testability = { ...record(spec.testability), recommendedAssertions: ['O diálogo abre com escopo selected contendo apenas a pasta afetada.', 'A prévia deve ser executada antes de iniciar qualquer mutação.', 'Nenhum job anterior é reenviado automaticamente.'] };
    });
}

add('sincronizar', 'button-27',
  'SyncView._createFolderChannel vincula o botão de criação ao IPC criarCanalPasta. O campo #inpNewFolderChannel é uma entrada complementar presente em produção, mas ausente no protótipo; a reconciliação confirma somente o comportamento do botão e registra a divergência de inventário sem afirmar paridade visual do campo.',
  (spec) => {
    spec.expectedBehavior = 'Valida o nome informado no campo de produção #inpNewFolderChannel e invoca criarCanalPasta pelo bridge IPC; em sucesso limpa o campo e informa o nome do canal criado.';
    spec.productionMapping = { module: 'renderer/modules/sync-view.ts', method: 'SyncView._createFolderChannel', ipcChannel: 'criarCanalPasta' };
    spec.sideEffects = ['Cria um canal privado no Telegram e o registra como pasta sincronizada.'];
    spec.preconditions = [...(Array.isArray(spec.preconditions) ? spec.preconditions : []), 'Nome do canal informado no campo de produção #inpNewFolderChannel.'];
  });

add('opcoes', 'button-24',
  'OptionsView vincula o botão de limpeza do cache de carregamento a limparPrevias e só confirma sucesso quando o IPC retorna sucesso.',
  (spec) => {
    spec.expectedBehavior = 'Invoca limparPrevias para limpar o cache de previews/carregamento e exibe confirmação somente quando a operação retorna sucesso.';
    spec.productionMapping = { module: 'renderer/modules/options-view.ts', method: 'OptionsView._clearCache', ipcChannel: 'limparPrevias' };
  });

add('opcoes', 'button-22',
  'O primeiro stepper do protótipo está associado ao limite de cache em GB. OptionsView._bindCacheControls vincula btnCacheUp a _stepCache(1), atualiza optCache e persiste por saveCurrent.',
  (spec) => {
    spec.expectedBehavior = 'Aumenta em 1 GB o limite de cache local, atualiza a representação visual e persiste as opções por salvarOpcoes; o valor respeita a faixa suportada de 1 a 500 GB.';
    spec.productionMapping = { module: 'renderer/modules/options-view.ts', method: 'OptionsView._stepCache', control: 'btnCacheUp', delta: 1, ipcChannel: 'salvarOpcoes' };
    spec.sideEffects = ['Persiste cacheSizeGB por salvarOpcoes.'];
  });

add('opcoes', 'button-23',
  'O segundo stepper do protótipo está associado ao limite de cache em GB. OptionsView._bindCacheControls vincula btnCacheDown a _stepCache(-1), atualiza optCache e persiste por saveCurrent.',
  (spec) => {
    spec.expectedBehavior = 'Diminui em 1 GB o limite de cache local, atualiza a representação visual e persiste as opções por salvarOpcoes; o valor respeita a faixa suportada de 1 a 500 GB.';
    spec.productionMapping = { module: 'renderer/modules/options-view.ts', method: 'OptionsView._stepCache', control: 'btnCacheDown', delta: -1, ipcChannel: 'salvarOpcoes' };
    spec.sideEffects = ['Persiste cacheSizeGB por salvarOpcoes.'];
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

add('drive-sync-blocked-empty-states', 'button-11',
  'O CTA de publicação do preview é desabilitado por FilesView._renderDriveSyncPreview quando blockedByConflicts está ativo; SyncJobService.start também rejeita o plano conflitante antes de criar job ou executar item.',
  (spec) => {
    spec.expectedBehavior = 'Quando qualquer item do escopo está em conflito, mostra a contagem e mantém o CTA desabilitado; a camada de serviço rejeita start com scope-blocked-by-conflicts sem criar job nem publicar itens elegíveis.';
    spec.stateChanges = [];
    spec.sideEffects = [];
    spec.productionMapping = { module: 'renderer/modules/files-view.ts', method: 'FilesView._renderDriveSyncPreview', control: 'btn-start-drive-sync', guard: 'preview.blockedByConflicts', serviceGuard: 'SyncJobService.start', rejection: 'scope-blocked-by-conflicts' };
    spec.testability = { ...record(spec.testability), recommendedAssertions: ['CTA permanece disabled quando existe qualquer conflito no escopo.', 'startDriveSyncJob não é chamado pelo renderer bloqueado.', 'SyncJobService.start retorna scope-blocked-by-conflicts e não despacha uploads.'] };
  });

add('drive-sync-blocked-empty-states', 'button-13',
  'SyncView._reviewFirstConflict encontra a primeira pasta com kind=conflict e encaminha para FilesView.openDriveSyncForPaths; o app navega para Arquivos e gera uma prévia nova.',
  (spec) => {
    spec.expectedBehavior = 'Localiza a primeira pasta bloqueada, navega para Arquivos, abre o diálogo de sincronização no escopo selected dessa pasta e solicita uma nova prévia; não repete um job anterior.';
    spec.navigation = { targetScreen: 'arquivos' };
    spec.stateChanges = ['Abre a prévia de sincronização para a pasta afetada.'];
    spec.productionMapping = { module: 'renderer/modules/sync-view.ts', method: 'SyncView._reviewFirstConflict', delegatedMethod: 'FilesView.openDriveSyncForPaths', ipcChannel: 'previewDriveSync' };
    spec.testability = { ...record(spec.testability), recommendedAssertions: ['CTA seleciona somente pasta com kind=conflict.', 'Abre o diálogo com escopo selected da pasta.', 'Gera uma nova prévia antes de qualquer mutação.'] };
  });

add('drive-sync-blocked-empty-states', 'button-15',
  'SyncView._renderSyncStatus desabilita btnSyncNow quando errosPorPasta contém kind=conflict; SyncView._syncNow repete a guarda para impedir IPC mesmo em acionamento programático.',
  (spec) => {
    spec.expectedBehavior = 'Enquanto existir conflito de merge em qualquer pasta, Sincronizar agora permanece desabilitado, anuncia o estado bloqueado e o handler não invoca IPC sincronizar. O controle volta ao normal quando o conflito é removido.';
    spec.stateChanges = ['O estado disabled e o rótulo do CTA acompanham a presença de kind=conflict em errosPorPasta.'];
    spec.productionMapping = { module: 'renderer/modules/sync-view.ts', method: 'SyncView._renderSyncStatus', control: 'btnSyncNow', guard: 'SyncView._hasMergeConflict', handlerGuard: 'SyncView._syncNow' };
    spec.testability = { ...record(spec.testability), recommendedAssertions: ['btnSyncNow.disabled é true com kind=conflict.', 'Acionamento programático não invoca IPC sincronizar.', 'O CTA é reabilitado após a remoção do conflito.'] };
  });

add('drive-sync-blocked-empty-states', 'button-16',
  'buildFolderCard apresenta a pasta como Bloqueado para kind=conflict e chama o callback de revisão fornecido por SyncView._renderFolders; o app abre a prévia no escopo da pasta.',
  (spec) => {
    spec.expectedBehavior = 'Na pasta afetada, exibe Bloqueado e a mensagem segura do catálogo; Revisar abre Arquivos e solicita uma prévia nova somente para essa pasta.';
    spec.navigation = { targetScreen: 'arquivos' };
    spec.stateChanges = ['Abre a prévia de sincronização no escopo da pasta afetada.'];
    spec.productionMapping = { module: 'renderer/modules/sync-renderers.ts', method: 'buildFolderCard', caller: 'SyncView._renderFolders', delegatedMethod: 'FilesView.openDriveSyncForPaths', ipcChannel: 'previewDriveSync' };
    spec.testability = { ...record(spec.testability), recommendedAssertions: ['Pasta com kind=conflict mostra pill Bloqueado.', 'Botão Revisar entrega a pasta correta ao callback.', 'Falha genérica kind=error não é apresentada como conflito.'] };
  });

for (const id of ['button-18', 'button-20']) {
  add('drive-sync-blocked-empty-states', id,
    'O botão de retry é criado por FilesView._buildListingRetryButton e refaz FilesView.load com _listingErrorDir; a listagem, árvore e grade compartilham o mesmo caminho de recuperação.',
    (spec) => {
      spec.expectedBehavior = 'Refaz listarArquivos para o diretório que falhou, substitui o estado de erro pelo resultado atualizado e mantém a navegação atual se a nova tentativa falhar.';
      spec.stateChanges = ['A listagem, a árvore e a grade são atualizadas após a nova chamada de listarArquivos.'];
      spec.productionMapping = { module: 'renderer/modules/files-view.ts', method: 'FilesView._buildListingRetryButton', delegatedMethod: 'FilesView.load', ipcChannel: 'listarArquivos', scope: '_listingErrorDir' };
      spec.testability = { ...record(spec.testability), recommendedAssertions: ['Retry chama listarArquivos novamente com o mesmo diretório.', 'Sucesso remove o estado de erro nas superfícies correspondentes.', 'Falha mantém mensagem e retry disponíveis.'] };
    });
}

const f1InputMappings = [
  { id: 'input-9', label: 'Selecionar pasta Dev', type: 'table-selection', production: 'renderFileTableRows', control: 'data-select-path', role: 'checkbox' },
  { id: 'input-10', label: 'Selecionar Contratos_Criptografados_Q1.pdf', type: 'table-selection', production: 'renderFileTableRows', control: 'data-select-path', role: 'checkbox' },
  { id: 'input-11', label: 'Selecionar Demo_Arquitetura_ZeroCopy.mp4', type: 'table-selection', production: 'renderFileTableRows', control: 'data-select-path', role: 'checkbox' },
  { id: 'input-12', label: 'Selecionar nota-fiscal-dez.pdf', type: 'table-selection', production: 'renderFileTableRows', control: 'data-select-path', role: 'checkbox' },
  { id: 'input-13', label: 'Selecionar pasta Dev na grade', type: 'grid-selection', production: 'renderFileGridCards', control: 'data-select-path', role: 'checkbox' },
  { id: 'input-14', label: 'Selecionar print-tela.png', type: 'grid-selection', production: 'renderFileGridCards', control: 'data-select-path', role: 'checkbox' },
  { id: 'input-15', label: 'Selecionar demo-cfapi.mp4', type: 'grid-selection', production: 'renderFileGridCards', control: 'data-select-path', role: 'checkbox' },
  { id: 'input-16', label: 'Selecionar nota-fiscal-dez.pdf na grade', type: 'grid-selection', production: 'renderFileGridCards', control: 'data-select-path', role: 'checkbox' },
  { id: 'input-18', label: 'Criar novo canal', type: 'wizard-radio', production: 'FilesView._bindToolbar', control: 'wizard-channel-new-radio', role: 'radio' },
  { id: 'input-19', label: 'Usar canal existente', type: 'wizard-radio', production: 'FilesView._bindToolbar', control: 'wizard-channel-existing-radio', role: 'radio' },
  { id: 'input-20', label: 'Online-only (placeholders)', type: 'wizard-radio', production: 'FilesView._bindToolbar', control: 'wizard-mode-placeholders-radio', role: 'radio' },
  { id: 'input-21', label: 'Materializar tudo', type: 'wizard-radio', production: 'FilesView._bindToolbar', control: 'wizard-mode-materialize-radio', role: 'radio' },
];

for (const item of f1InputMappings) {
  add('drive-sync-navigation-f1', item.id,
    `O controle semântico "${item.label}" está identificado no protótipo e corresponde ao controle dinâmico de produção ${item.control}; seleção é tratada por FilesView e os radios recalculam o assistente.`,
    (spec, control) => {
      spec.purpose = item.role === 'checkbox'
        ? `Selecionar o item "${item.label.replace(/^Selecionar /, '')}" para operações em lote.`
        : `Escolher a opção "${item.label}" no assistente de pasta sincronizada.`;
      spec.expectedBehavior = item.role === 'checkbox'
        ? 'Atualiza a seleção múltipla do item, sincroniza o estado entre lista/grade e atualiza a barra de ações em lote.'
        : 'Atualiza a opção do grupo correspondente e recalcula imediatamente a prévia/validação do assistente.';
      spec.stateChanges = item.role === 'checkbox'
        ? ['FilesView._selectedPaths atualizado para o caminho do item.']
        : ['A seleção do assistente é atualizada e _refreshFolderWizard recalcula o estado.'];
      spec.accessibility = { ...record(spec.accessibility), role: item.role, accessibleName: item.label, keyboardAccessible: true };
      spec.productionMapping = item.role === 'checkbox'
        ? { module: 'renderer/modules/files-renderers.ts', method: item.production, helper: 'buildSelectCheckbox', dataAttribute: 'data-select-path', callback: 'FilesView._toggleSelection' }
        : { module: 'renderer/modules/files-view.ts', method: 'FilesView._bindToolbar', control: item.control, event: 'change', delegatedMethod: 'FilesView._refreshFolderWizard' };
      spec.testability = { ...record(spec.testability), automationId: item.role === 'checkbox' ? 'data-select-path' : item.control, recommendedAssertions: item.role === 'checkbox'
        ? ['Checkbox tem aria-label derivado do nome do item.', 'Change atualiza _selectedPaths e a barra de seleção.', 'O mesmo helper é usado pela lista e pela grade.']
        : ['Radio registra listener change.', 'Alterar a opção chama _refreshFolderWizard.', 'A prévia reflete a escolha do grupo.'] };
      control.label = item.label;
      control.acao = item.role === 'checkbox' ? `Selecionar ${item.label.replace(/^Selecionar /, '')}` : `Escolher ${item.label}`;
      control.ambiguities = [];
      const evidence = Array.isArray(control.evidence) ? control.evidence as JsonRecord[] : [];
      evidence.push({ source: 'renderer/modules/files-renderers.ts + renderer/modules/files-view.ts', type: 'PRODUCTION', description: item.role === 'checkbox'
        ? `buildSelectCheckbox em ${item.production} define data-select-path, aria-label e encaminha change para FilesView._toggleSelection.`
        : `FilesView._bindToolbar registra change em #${item.control} e chama _refreshFolderWizard.` });
      control.evidence = evidence;
    });
}

add('opcoes', 'input-27',
  'O campo de senha mestra atual é editável e semanticamente identificado por #inpVaultCurrentPassword, com label associado; VaultView._changePassword lê o valor e o envia junto com a nova senha pelo IPC vaultTrocarSenha.',
  (spec) => {
    spec.expectedBehavior = 'Permite digitar a senha mestra atual, mantém o valor como password/autocomplete=current-password e fornece o valor a VaultView._changePassword para validação antes da troca de senha.';
    spec.accessibility = { ...record(spec.accessibility), role: 'textbox', accessibleName: 'Senha mestra atual', keyboardAccessible: true };
    spec.productionMapping = { module: 'renderer/modules/vault-view.ts', method: 'VaultView._changePassword', control: 'inpVaultCurrentPassword', ipcChannel: 'vaultTrocarSenha' };
    spec.testability = { ...record(spec.testability), automationId: 'inpVaultCurrentPassword', recommendedAssertions: ['Campo editável com type=password.', 'Label associado ao id inpVaultCurrentPassword.', 'VaultView._changePassword envia o valor atual pelo IPC vaultTrocarSenha.'] };
  });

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
    if (!['conflict', 'inferred', 'partial', 'unknown'].includes(String(control.specificationStatus))) {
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
if (totalResolved !== 127) throw new Error(`Expected 127 evidence-backed reconciliations, found ${totalResolved}.`);
console.log(`Applied ${applied} new evidence-backed reconciliations (${totalResolved}/127 total); the 2FA help destination is resolved to the official Telegram FAQ.`);

export {};
