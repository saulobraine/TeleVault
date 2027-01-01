// TypeScript (Browser), renderer/modules/options-tuning.ts, TeleVault Renderer
namespace TeleVaultUI {
  export interface TuningFieldSpec {
    id: string;
    key: string;
    def: number;
    scale?: number;
  }

  export const OPTIONS_TUNING_FIELDS: TuningFieldSpec[] = [
    { id: 'optLanes', key: 'uploadLanes', def: 2 },
    { id: 'optPartSize', key: 'partSizeKib', def: 512 },
    { id: 'optMinInterval', key: 'minIntervalMs', def: 170 },
    { id: 'optStartInterval', key: 'startIntervalMs', def: 250 },
    { id: 'optMaxInterval', key: 'maxIntervalMs', def: 8000 },
    { id: 'optFloodInterval', key: 'floodIntervalMs', def: 500 },
    { id: 'optFloodMargin', key: 'floodMarginMs', def: 2500 },
    { id: 'optJitter', key: 'jitterMs', def: 100 },
    { id: 'optCooldown', key: 'cooldownMs', def: 5000 },
    { id: 'optIncreaseFactor', key: 'increaseFactor', def: 1.5 },
    { id: 'optDecayFactor', key: 'decayFactor', def: 0.9 },
    { id: 'optDecayEvery', key: 'decayEvery', def: 24 },
    { id: 'optPartSendTimeout', key: 'partSendTimeoutMs', def: 45, scale: 1000 },
    { id: 'optReadParallelism', key: 'readParallelism', def: 4 },
    { id: 'optDownloadChunksPerBot', key: 'downloadChunksPerBot', def: 2 },
    { id: 'optWriteParallelism', key: 'writeParallelism', def: 4 },
    { id: 'optMsgCacheTtl', key: 'msgCacheTtlMs', def: 30, scale: 60000 },
    // Espelham derivePrewarm(4) de src/tuning.ts: 2x transfers simultâneas (8 workers, 200/400).
    { id: 'optPrewarmWorkers', key: 'prewarmWorkers', def: 8 },
    { id: 'optPrewarmMaxFiles', key: 'prewarmMaxFiles', def: 200 },
    { id: 'optPrewarmMaxQueue', key: 'prewarmMaxQueue', def: 400 },
    { id: 'optPrewarmBatch', key: 'prewarmBatch', def: 100 },
    { id: 'optUploadLimitKib', key: 'uploadLimitKibPerSec', def: 0 },
    { id: 'optDownloadLimitKib', key: 'downloadLimitKibPerSec', def: 0 },
  ];

  export const OPTIONS_PROFILES: Record<string, Record<string, number>> = {
    conservador: { uploadLanes: 1, minIntervalMs: 600, prewarmWorkers: 2, prewarmBatch: 25 },
    padrao: {},
    agressivo: { uploadLanes: 4, minIntervalMs: 170, prewarmWorkers: 8, prewarmBatch: 100 },
  };

  export const OPTIONS_TUNING_GROUPS: Record<string, string[]> = {
    envio: ['optLanes', 'optPartSize'],
    cadencia: [
      'optMinInterval', 'optStartInterval', 'optMaxInterval', 'optFloodInterval', 'optFloodMargin',
      'optJitter', 'optCooldown', 'optIncreaseFactor', 'optDecayFactor', 'optDecayEvery', 'optPartSendTimeout',
    ],
    leitura: ['optReadParallelism', 'optDownloadChunksPerBot', 'optWriteParallelism', 'optMsgCacheTtl'],
    prewarm: ['optPrewarmWorkers', 'optPrewarmMaxFiles', 'optPrewarmMaxQueue', 'optPrewarmBatch'],
    limites: ['optUploadLimitKib', 'optDownloadLimitKib'],
  };

  // Mirrors src/tuning.ts: Telegram limits each MTProto sub-part to 512 KiB.
  export const VALID_PART_SIZES_KIB: readonly number[] = [64, 128, 256, 512];

  export function normalizeOptionsPartSizeKib(value: number | string | undefined | null): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return 512;
    let best = 64;
    for (const candidate of VALID_PART_SIZES_KIB) {
      if (candidate > parsed) break;
      best = candidate;
    }
    return best;
  }

  export function formatTuningNumber(value: number): string {
    if (!Number.isFinite(value)) return '';
    return String(Number(value.toFixed(4)));
  }

  export function clampOptionsTransfers(value: number | string | undefined | null): number {
    // Espelha clampTransfers de src/tuning.ts: trunca, vazio/NaN viram 4, faixa 1..100.
    if (value === undefined || value === null || value === '') return 4;
    const parsed = Math.trunc(Number(value));
    if (!Number.isFinite(parsed)) return 4;
    return Math.max(1, Math.min(100, parsed));
  }

  // Espelha derivePrewarm de src/tuning.ts: workers = 2x transfers (teto 32),
  // arquivos = 25 por worker (teto 800), fila = 2x arquivos (teto 1600).
  export function derivePrewarmFields(transfers: number): { prewarmWorkers: number; prewarmMaxFiles: number; prewarmMaxQueue: number } {
    const workers = Math.min(32, clampOptionsTransfers(transfers) * 2);
    const maxFiles = Math.min(2000, Math.max(25, workers * 25));
    const maxQueue = Math.min(4000, maxFiles * 2);
    return { prewarmWorkers: workers, prewarmMaxFiles: maxFiles, prewarmMaxQueue: maxQueue };
  }

  export function clampOptionsPartSizeMib(value: number | string | undefined | null): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 1) return 20;
    return Math.min(1999, Math.round(parsed));
  }

  export function formatOptionsPartSizeMib(mib: number): string {
    if (mib < 1024) return `${mib} MB`;
    const decimals = mib % 1024 === 0 ? 1 : 2;
    return `${mib} MB (${(mib / 1024).toFixed(decimals)} GB)`;
  }

  export function parseOptionsBotTokens(raw: string | undefined | null): string[] {
    if (typeof raw !== 'string') return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const part of raw.split(/[\r\n,]+/)) {
      const token = part.trim();
      if (!token || seen.has(token)) continue;
      seen.add(token);
      out.push(token);
    }
    return out;
  }

  export function stepPartSizeKibValue(base: number, step: number): number {
    let idx = VALID_PART_SIZES_KIB.findIndex((s) => s >= base);
    if (idx === -1) idx = VALID_PART_SIZES_KIB.length - 1;
    if (VALID_PART_SIZES_KIB[idx] > base && step < 0) idx = Math.max(0, idx - 1);
    const targetIdx = Math.max(0, Math.min(VALID_PART_SIZES_KIB.length - 1, idx + (step > 0 ? 1 : -1)));
    return VALID_PART_SIZES_KIB[targetIdx];
  }

  export function stepClampedNumericValue(inp: HTMLInputElement, base: number, step: number): number {
    const min = Number(inp.min);
    const max = Number(inp.max);
    let next = base + step;
    if (Number.isFinite(min)) next = Math.max(min, next);
    if (Number.isFinite(max)) next = Math.min(max, next);
    return next;
  }

  export function applyTuningToDom(dom: DomHelper, tuning: Record<string, unknown> | undefined): void {
    if (!tuning || typeof tuning !== 'object') return;
    for (const field of OPTIONS_TUNING_FIELDS) {
      const el = dom.byId<HTMLInputElement>(field.id);
      if (!el) continue;
      const rawValue = tuning[field.key];
      if (rawValue === undefined || rawValue === null || rawValue === '') continue;
      const raw = Number(rawValue);
      if (!Number.isFinite(raw)) continue;
      const value = field.key === 'partSizeKib' ? normalizeOptionsPartSizeKib(raw) : field.scale ? raw / field.scale : raw;
      el.value = formatTuningNumber(value);
    }
    updateRateLimitFeedbackInDom(dom);
  }

  export function readTuningFromDom(dom: DomHelper): Record<string, number> {
    const out: Record<string, number> = {};
    for (const field of OPTIONS_TUNING_FIELDS) {
      const el = dom.byId<HTMLInputElement>(field.id);
      const raw = el && el.value.trim() !== '' ? Number(el.value) : NaN;
      const value = Number.isFinite(raw) ? raw : field.def;
      const min = el && el.min !== '' ? Number(el.min) : NaN;
      const max = el && el.max !== '' ? Number(el.max) : NaN;
      const clamped = Math.min(Number.isFinite(max) ? max : value, Math.max(Number.isFinite(min) ? min : value, value));
      const normalized = field.key === 'partSizeKib' ? normalizeOptionsPartSizeKib(clamped) : clamped;
      out[field.key] = field.scale ? normalized * field.scale : normalized;
    }
    return out;
  }

  export function applyTuningProfileToDom(dom: DomHelper, name: string, transfers?: number): boolean {
    const overrides = OPTIONS_PROFILES[name];
    if (!overrides) return false;
    const derivedRecord: Record<string, number> = derivePrewarmFields(transfers ?? 4);
    for (const field of OPTIONS_TUNING_FIELDS) {
      if (field.id === 'optPartSize') continue;
      const el = dom.byId<HTMLInputElement>(field.id);
      if (!el) continue;
      const derivedValue = derivedRecord[field.key];
      const inputValue = field.key in overrides
        ? (field.scale ? overrides[field.key] / field.scale : overrides[field.key])
        : (derivedValue !== undefined ? derivedValue : field.def);
      el.value = formatTuningNumber(inputValue);
    }
    for (const el of dom.queryAll('#optProfile .calib-profile-btn')) {
      const active = (el as HTMLElement).dataset.profile === name;
      el.classList.toggle('active', active);
      el.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    updateRateLimitFeedbackInDom(dom);
    return true;
  }

  export function resetTuningGroupInDom(dom: DomHelper, group: string, transfers?: number): boolean {
    const ids = OPTIONS_TUNING_GROUPS[group];
    if (!ids) return false;
    const derivedRecord: Record<string, number> = derivePrewarmFields(transfers ?? 4);
    for (const id of ids) {
      const field = OPTIONS_TUNING_FIELDS.find((f) => f.id === id);
      const el = dom.byId<HTMLInputElement>(id);
      if (!el || !field) continue;
      const derivedValue = derivedRecord[field.key];
      el.value = formatTuningNumber(derivedValue !== undefined ? derivedValue : field.def);
    }
    updateRateLimitFeedbackInDom(dom);
    return true;
  }

  export function clampRateLimitKib(value: number | string | undefined | null): number {
    if (value === undefined || value === null || value === '') return 0;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return 0;
    return Math.min(1048576, Math.round(parsed));
  }

  export function formatRateLimitBadgeText(kibPerSec: number): string {
    const value = clampRateLimitKib(kibPerSec);
    if (value <= 0) return 'Ilimitado';
    if (value >= 1024 && value % 1024 === 0) return `Ativo: ${value} KiB/s (${value / 1024} MiB/s)`;
    return `Ativo: ${value} KiB/s`;
  }

  export function updateRateLimitFeedbackInDom(dom: DomHelper): void {
    const uploadEl = dom.byId<HTMLInputElement>('optUploadLimitKib');
    const downloadEl = dom.byId<HTMLInputElement>('optDownloadLimitKib');
    const uploadKib = clampRateLimitKib(uploadEl?.value);
    const downloadKib = clampRateLimitKib(downloadEl?.value);

    const applyBadge = (id: string, text: string, active: boolean): void => {
      const badge = dom.byId(id);
      if (!badge) return;
      badge.textContent = text;
      badge.classList.toggle('active', active);
    };

    applyBadge('optUploadLimitBadge', formatRateLimitBadgeText(uploadKib), uploadKib > 0);
    applyBadge('optDownloadLimitBadge', formatRateLimitBadgeText(downloadKib), downloadKib > 0);

    const anyActive = uploadKib > 0 || downloadKib > 0;
    const summaryParts: string[] = [];
    if (uploadKib > 0) summaryParts.push(`↑ ${uploadKib} KiB/s`);
    if (downloadKib > 0) summaryParts.push(`↓ ${downloadKib} KiB/s`);
    applyBadge('optRateLimitStatus', anyActive ? `Ativo: ${summaryParts.join(' · ')}` : 'Ilimitado', anyActive);
  }

  export function formatThumbnailStatusText(mi: ThumbnailsInfo | undefined, mounted: MountedInfo | null | undefined): string {
    if (!mi || !mi.ligado) return 'Pré-carregamento desligado.';
    if (!mounted) return 'Começa quando a unidade estiver montada.';
    if (!mi.total) {
      return mi.ativo
        ? 'Começando...'
        : 'Gera cache rápido de previews para imagens e vídeos dentro do Windows Explorer';
    }
    const suffix = mi.rodando ? ' — preparando...' : (mi.feitos >= mi.total ? ' ✓' : '');
    return `${mi.feitos.toLocaleString('pt-BR')} de ${mi.total.toLocaleString('pt-BR')} prontos${suffix}`;
  }

  export function applyPartSizeToDom(dom: DomHelper, mib: number | undefined): number {
    const value = clampOptionsPartSizeMib(mib);
    const slider = dom.byId<HTMLInputElement>('optPartMib');
    if (slider) slider.value = String(value);
    dom.setText('optPartMibValue', formatOptionsPartSizeMib(value));
    dom.byId('optPartMibSeg')?.querySelectorAll<HTMLButtonElement>('[data-part-mib]').forEach((btn) => {
      const active = Number(btn.dataset.partMib) === value;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    return value;
  }

  export function applyMountModeToDom(dom: DomHelper, mode: string | undefined, syncRootPath: string | undefined): string {
    const normalized = mode === 'cfapi' ? 'cfapi' : 'rclone';
    const seg = dom.byId('optMountModeSeg');
    seg?.querySelectorAll<HTMLButtonElement>('[data-mount-mode]').forEach((btn) => {
      const active = btn.dataset.mountMode === normalized;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    const input = dom.byId<HTMLInputElement>('optSyncRootPath');
    if (input && typeof syncRootPath === 'string') input.value = syncRootPath ? 'TeleVault' : '';
    dom.byId('optSyncRootRow')?.classList.toggle('hidden', normalized !== 'cfapi');
    return normalized;
  }

  export function updateCacheVisualInDom(dom: DomHelper, gb: number | undefined): void {
    const value = Math.max(1, Math.min(500, Number(gb) || 10));
    const pct = Math.min(100, Math.max(2, Math.round((value / 50) * 100)));
    dom.byId<HTMLInputElement>('optCache')!.value = String(value);
    dom.setText('optCacheAllocated', `${value.toFixed(1)} GB`);
    dom.setText('optCachePct', `${pct}%`);
    const bar = dom.byId('optCacheBar');
    if (bar) bar.style.width = `${pct}%`;
  }
}
