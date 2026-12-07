'use strict';

interface DiagnosticViewState {
  sourceProfile: 'not-selected' | 'blocked-cloud-files' | 'blocked-unknown' | 'safe-no-config' | 'safe-config';
  configSizeBytes?: number;
  localIndexPresent?: boolean;
  localIndexSizeBytes?: number;
}

interface DiagnosticWindow extends Window {
  setDiagnosticStatus?: (status: DiagnosticViewState) => void;
}

const READY_MARKER = 'TELEVAULT_DIAGNOSTIC_RENDERER_READY';

(window as DiagnosticWindow).setDiagnosticStatus = (status: DiagnosticViewState): void => {
  const title = document.getElementById('diagnosticSourceStatus');
  const detail = document.getElementById('diagnosticDetails');
  if (!title || !detail) return;
  const labels: Record<DiagnosticViewState['sourceProfile'], [string, string]> = {
    'not-selected': ['Fonte não selecionada', 'Nenhum perfil foi lido.'],
    'blocked-cloud-files': ['Leitura bloqueada: Cloud Files', 'A origem pode conter placeholders. Nenhum config foi aberto nem SyncRoot enumerado.'],
    'blocked-unknown': ['Leitura bloqueada: estado desconhecido', 'O probe não comprovou segurança. Nenhum config foi aberto nem SyncRoot enumerado.'],
    'safe-no-config': ['Perfil local confirmado; config indisponível', 'Nenhum valor de configuração foi exibido.'],
    'safe-config': ['Perfil local confirmado; nenhum conteúdo lido', 'Somente estado de probe, existência e tamanho de arquivos locais permitidos são exibidos.'],
  };
  const [heading, description] = labels[status.sourceProfile] || labels['blocked-unknown'];
  title.textContent = heading;
  const hints: string[] = [];
  if (typeof status.configSizeBytes === 'number') hints.push(`config: ${status.configSizeBytes} bytes`);
  if (status.localIndexPresent) hints.push(`índice local presente${typeof status.localIndexSizeBytes === 'number' ? ` (${status.localIndexSizeBytes} bytes)` : ''}`);
  detail.textContent = `${description}${hints.length ? ` Indicadores: ${hints.join(', ')}.` : ''}`;
};
console.log(READY_MARKER);
