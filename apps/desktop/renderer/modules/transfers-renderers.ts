// TypeScript (Browser), renderer/modules/transfers-renderers.ts, TeleVault Renderer
namespace TeleVaultUI {
  const { Formatters, Icons } = TeleVaultUI;
  const MTPROTO_CHUNK_BYTES = 512 * 1024;

  export interface TransferRowCallbacks {
    driveLetter: string;
    partSizeMib: number;
    isExpanded: (key: string) => boolean;
    onOpenTarget: (method: 'openDriveFile' | 'openDriveFolder', targetPath: string) => void;
    onTogglePause: (item: TransferActivityItem, pause: boolean) => void;
    onCancel: (item: TransferActivityItem) => void;
    onToggleAccordion: (key: string, btn: HTMLButtonElement) => void;
    onRetryPart: (item: TransferActivityItem, part: ResolvedPartItem) => void;
    canControl?: (item: TransferActivityItem) => boolean;
  }

  export function formatWorkerBadgeLabel(botName?: string | null): string {
    const clean = String(botName || '').trim();
    if (!clean) return '';
    if (clean.toLowerCase() === 'principal') return 'Conta Principal';
    return `Bot: ${clean}`;
  }

  export function transferStableKey(item: TransferActivityItem | TransferHistoryEntry): string {
    if (item.id != null) return String(item.id);
    return `${item.name || ''}:${item.path || ''}:${item.started || ''}`;
  }

  export function formatTransferDrivePath(item: TransferActivityItem | null, driveLetter?: string): string {
    const letter = String(driveLetter || 'T').replace(/:.*$/, '').toUpperCase() || 'T';
    const root = `${letter}:\\`;
    const raw = String((item && item.path) || '').trim().replace(/\//g, '\\');
    if (!raw) return root;
    const prefixed = /^[A-Za-z]:\\?/.test(raw)
      ? raw.replace(/^([A-Za-z]):\\?/, (_, l: string) => `${l.toUpperCase()}:\\`)
      : `${root}${raw.replace(/^\\+/, '')}`;
    const cleaned = stripTransferFilename(prefixed, item && item.name);
    return cleaned.endsWith('\\') ? cleaned : `${cleaned}\\`;
  }

  export function stripTransferFilename(fullPath: string, rawName?: string | null): string {
    const name = String(rawName || '').trim();
    if (!name) return fullPath;
    const suffix = `\\${name}`;
    if (!fullPath.toLowerCase().endsWith(suffix.toLowerCase())) return fullPath;
    return fullPath.slice(0, fullPath.length - name.length);
  }

  function makeSpan(text: string, cls = ''): HTMLSpanElement {
    const span = document.createElement('span');
    if (cls) span.className = cls;
    span.textContent = text;
    return span;
  }

  function dotSep(): HTMLSpanElement {
    const sep = document.createElement('span');
    sep.textContent = '·';
    return sep;
  }

  function buildIconBtn(label: string, iconEl: SVGElement, onClick?: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ico-btn-sm';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.appendChild(iconEl);
    if (onClick) btn.onclick = onClick;
    return btn;
  }

  function buildPathSpan(item: TransferActivityItem | TransferHistoryEntry, driveLetter: string): HTMLSpanElement {
    const pathSpan = document.createElement('span');
    pathSpan.className = 'tr-path';
    const dest = formatTransferDrivePath(item, driveLetter);
    pathSpan.textContent = dest;
    pathSpan.title = dest;
    return pathSpan;
  }

  export function buildCompletedTransferRow(item: TransferHistoryEntry, cb: TransferRowCallbacks): HTMLElement {
    const row = document.createElement('div');
    row.className = 'tr-row transfer-row';
    row.dataset.type = 'completed';
    row.dataset.name = item.name;
    const main = document.createElement('div');
    main.className = 'tr-main';

    const left = document.createElement('div');
    left.className = 'tr-left';
    const icoBox = document.createElement('div');
    icoBox.className = 'tr-ico-box ok';
    icoBox.appendChild(Icons.checkCircle());
    const info = document.createElement('div');
    info.className = 'tr-info';
    const topLine = document.createElement('div');
    topLine.className = 'tr-top-line';
    const sizeBadge = makeSpan(Formatters.bytes(item.total || item.done), 'tr-badge size');
    topLine.append(makeSpan(item.name, 'tr-name'), sizeBadge, buildPathSpan(item, cb.driveLetter));

    const meta = document.createElement('div');
    meta.className = 'tr-meta';
    const whenText = item.ts ? `Concluído às ${new Date(item.ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}` : 'Concluído';
    const verif = document.createElement('span');
    verif.className = 'flex-ico text-green';
    verif.append(Icons.lock('ico-12'), makeSpan('Verificado SHA-256'));
    meta.append(makeSpan(whenText), dotSep(), verif);
    if (item.hash) meta.append(dotSep(), makeSpan(`${String(item.hash).slice(0, 7)}...${String(item.hash).slice(-4)}`));
    info.append(topLine, meta);
    left.append(icoBox, info);

    const right = document.createElement('div');
    right.className = 'tr-right';
    const targetPath = item.path || `/${item.name}`;
    const actions = document.createElement('div');
    actions.className = 'tr-actions';
    actions.append(
      buildIconBtn('Abrir arquivo', Icons.file(), () => cb.onOpenTarget('openDriveFile', targetPath)),
      buildIconBtn('Abrir pasta', Icons.folder(), () => cb.onOpenTarget('openDriveFolder', targetPath)),
    );
    right.append(makeSpan('100%', 'tr-pct-ok'), actions);
    main.append(left, right);
    row.appendChild(main);
    return row;
  }

  // P4: fase 2 já começou (alguma parte done/uploading) — phase/type de
  // preparação stale não pode pintar o envio real de roxo. Defesa do renderer;
  // a causa-raiz (ciclo de phase no backend) é do Marlowe.
  export function hasActivePhase2Parts(item: TransferActivityItem): boolean {
    return Array.isArray(item.partsState)
      && item.partsState.some((part) => part.status === 'done' || part.status === 'uploading');
  }

  // QAV-4: pausado em qualquer forma (manualPaused ou paused) nunca é
  // encrypting — os dois predicados compartilham esta guarda.
  function isPausedItem(item: TransferActivityItem): boolean {
    return !!item.paused || !!item.manualPaused;
  }

  export function isEncryptingItem(item: TransferActivityItem): boolean {
    if (item.status === 'error' || item.error || isPausedItem(item)) return false;
    if (/baix|down/i.test(item.type || '')) return false;
    if (item.type === 'recebendo' || item.phase === 'recebendo' || item.phase === 'aguardando-cripto') {
      return !hasActivePhase2Parts(item);
    }
    return false;
  }

  // QAV-5 (intencional, não divergência): 'aguardando-cripto' espera licença —
  // ainda não cifra (modo upload genérico) nem envia (fora da aba Uploads):
  // espera não é envio. Só 'recebendo' é encrypting no modo.
  // Aba Uploads = somente envio real ativo (enviando/fila fase 2 cifrada):
  // preparação (encrypting/aguardando-cripto sem parte ativa) e erro ficam
  // fora — erro vive nas abas Erros/Todas, sem duplicar entre abas.
  export function isUploadTabItem(item: TransferActivityItem): boolean {
    if (!/envi|up/i.test(item.type || '')) return false;
    if (item.status === 'error' || item.error) return false;
    if (Array.isArray(item.partsState) && item.partsState.some((part) => part.status === 'error')) return false;
    return !isEncryptingItem(item);
  }

  function resolveActiveMode(item: TransferActivityItem): string {
    if (item.status === 'error' || item.error) return 'error';
    if (isPausedItem(item)) return 'paused';
    if (/baix|down/i.test(item.type || '')) return 'download';
    if ((item.type === 'recebendo' || item.phase === 'recebendo') && !hasActivePhase2Parts(item)) return 'encrypting';
    return 'upload';
  }

  function modeIcon(mode: string): SVGElement {
    if (mode === 'download') return Icons.download();
    if (mode === 'encrypting') return Icons.lock('ico-18');
    return Icons.upload();
  }

  function modeStageLabel(mode: string, curChunk: number, totalChunks: number, manualPaused = false): string {
    if (mode === 'download') return 'Decodificando AES-GCM';
    if (mode === 'encrypting') return 'Criptografando AES-256-GCM';
    if (mode === 'paused') return manualPaused ? 'Pausado pelo usuário' : 'Pausado pelo limite de uploads';
    return `Parte ${curChunk}/${totalChunks}`;
  }

  function buildSinglePartRow(item: TransferActivityItem, part: ResolvedPartItem, cb: TransferRowCallbacks): HTMLElement {
    const row = document.createElement('div');
    row.className = 'transfer-part-row';
    const label = makeSpan(`Parte ${String(part.displayNumber).padStart(2, '0')}/${part.totalParts}`, 'part-label mono-val');
    const size = makeSpan(Formatters.bytes(part.plainSize), 'mono-xs text-muted');
    const totalChunks = Math.max(1, Math.ceil(part.plainSize / MTPROTO_CHUNK_BYTES));
    const doneChunks = Math.min(totalChunks, Math.floor(part.doneBytes / MTPROTO_CHUNK_BYTES));
    const pct = part.plainSize > 0 ? Math.min(100, Math.round((part.doneBytes / part.plainSize) * 100)) : 0;
    const chunkText = part.status === 'done' ? '100%' : `${pct}% · ${doneChunks}/${totalChunks} chunks (512 KiB)`;
    const statusMeta = partStatusLabel(part.status);
    row.append(label, size, makeSpan(chunkText, 'mono-xs text-cyan'));
    if (part.msgId != null) row.append(makeSpan(`msg #${part.msgId}`, 'mono-xs text-muted'));
    row.append(makeSpan(statusMeta.text, statusMeta.cls));
    if (part.status === 'error' && (!cb.canControl || cb.canControl(item))) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-retry-part';
      btn.setAttribute('data-retry-part', String(part.partIndex));
      btn.textContent = 'Retentar parte';
      btn.addEventListener('click', () => cb.onRetryPart(item, part));
      row.append(btn);
    }
    return row;
  }

  export function buildActiveTransferRow(item: TransferActivityItem, cb: TransferRowCallbacks): HTMLElement {
    const mode = resolveActiveMode(item);
    const meta = ACTIVE_MODE_META[mode] || ACTIVE_MODE_META.upload;
    const pct = item.total ? Math.min(100, Math.round(((item.done || 0) / item.total) * 100)) : 0;
    const parts = resolveTransferParts(item, cb.partSizeMib);
    const key = transferStableKey(item);

    const row = document.createElement('div');
    row.className = `tr-row transfer-row${meta.rowClass}`;
    row.dataset.type = mode;
    row.dataset.name = item.name || '';

    const left = document.createElement('div');
    left.className = 'tr-left';
    const icoBox = document.createElement('div');
    icoBox.className = `tr-ico-box${meta.icoClass}`;
    const dot = document.createElement('span');
    dot.className = 'tr-dot pulse';
    icoBox.append(modeIcon(mode), dot);
    const info = document.createElement('div');
    info.className = 'tr-info';
    const topLine = document.createElement('div');
    topLine.className = 'tr-top-line';
    topLine.append(makeSpan(item.name || '', 'tr-name'), makeSpan(meta.badgeText, `tr-badge${meta.badgeClass}`));
    const workerLabel = formatWorkerBadgeLabel(item.botName);
    if (workerLabel) topLine.append(makeSpan(workerLabel, 'tr-badge bot'));
    topLine.append(buildPathSpan(item, cb.driveLetter));

    const speedBps = item.speedBps || 0;
    const totalBytes = Number(item.total) || 0;
    const partSizeBytes = cb.partSizeMib * 1024 * 1024;
    const totalChunks = Math.max(1, Math.ceil(totalBytes / partSizeBytes));
    const curChunk = Math.min(totalChunks, Math.max(1, Math.ceil((item.done || 1) / partSizeBytes)));
    const eta = (totalBytes && speedBps > 0 && totalBytes > (item.done || 0)) ? Formatters.eta((totalBytes - (item.done || 0)) / speedBps) : '—';
    const trMeta = document.createElement('div');
    trMeta.className = 'tr-meta';
    trMeta.append(
      makeSpan(item.total ? `${Formatters.bytes(item.done)} de ${Formatters.bytes(item.total)}` : Formatters.bytes(item.done), 'text-white'),
      dotSep(),
      makeSpan(Formatters.speed(speedBps), meta.speedClass),
      dotSep(),
      makeSpan(`ETA: ${eta}`),
      dotSep(),
      makeSpan(modeStageLabel(mode, curChunk, totalChunks, !!item.manualPaused), mode === 'encrypting' ? 'text-encrypting' : 'text-green'),
    );
    info.append(topLine, trMeta);
    left.append(icoBox, info);

    const right = document.createElement('div');
    right.className = 'tr-right';
    const act = document.createElement('div');
    act.className = 'tr-actions';
    if (!cb.canControl || cb.canControl(item)) act.append(
      item.manualPaused
        ? buildIconBtn('Retomar transferência', Icons.play('ico-15'), () => cb.onTogglePause(item, false))
        : buildIconBtn('Pausar transferência', Icons.pause(), () => cb.onTogglePause(item, true)),
      buildIconBtn('Cancelar transferência', Icons.close(), () => cb.onCancel(item)),
    );
    if (parts.length > 0) {
      const expanded = cb.isExpanded(key);
      const accBtn = document.createElement('button');
      accBtn.type = 'button';
      accBtn.className = 'ico-btn-sm transfer-accordion-btn';
      accBtn.title = 'Detalhes das partes lógicas';
      accBtn.setAttribute('aria-label', expanded ? 'Recolher partes do arquivo' : 'Expandir partes do arquivo');
      accBtn.setAttribute('aria-expanded', String(expanded));
      accBtn.append(expanded ? Icons.chevronDown('ico-15') : Icons.chevronRight('ico-15'));
      accBtn.addEventListener('click', (event) => { event.stopPropagation(); cb.onToggleAccordion(key, accBtn); });
      act.append(accBtn);
    }
    right.append(makeSpan(`${pct}%`, `tr-pct${meta.pctClass}`), act);

    const main = document.createElement('div');
    main.className = 'tr-main';
    main.append(left, right);
    const bar = document.createElement('div');
    bar.className = `tr-bar${meta.barClass}`;
    const fill = document.createElement('i');
    fill.style.width = `${pct}%`;
    bar.appendChild(fill);
    row.append(main, bar);

    if (parts.length > 0) {
      const panel = document.createElement('div');
      panel.className = `transfer-parts-panel${cb.isExpanded(key) ? '' : ' hidden'}`;
      for (const part of parts) panel.append(buildSinglePartRow(item, part, cb));
      row.appendChild(panel);
    }
    return row;
  }
}
