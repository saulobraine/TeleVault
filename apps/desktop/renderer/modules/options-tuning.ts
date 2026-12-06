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
    { id: 'optMaxInterval', key: 'maxIntervalMs', def: 1000 },
    { id: 'optFloodInterval', key: 'floodIntervalMs', def: 250 },
    { id: 'optFloodMargin', key: 'floodMarginMs', def: 2500 },
    { id: 'optJitter', key: 'jitterMs', def: 100 },
    { id: 'optCooldown', key: 'cooldownMs', def: 5000 },
    { id: 'optIncreaseFactor', key: 'increaseFactor', def: 2 },
    { id: 'optDecayFactor', key: 'decayFactor', def: 0.85 },
    { id: 'optDecayEvery', key: 'decayEvery', def: 6 },
    { id: 'optReadParallelism', key: 'readParallelism', def: 4 },
    { id: 'optMsgCacheTtl', key: 'msgCacheTtlMs', def: 30, scale: 60000 },
    { id: 'optPrewarmWorkers', key: 'prewarmWorkers', def: 3 },
    { id: 'optPrewarmMaxFiles', key: 'prewarmMaxFiles', def: 300 },
    { id: 'optPrewarmMaxQueue', key: 'prewarmMaxQueue', def: 600 },
    { id: 'optPrewarmBatch', key: 'prewarmBatch', def: 100 },
  ];

  export const OPTIONS_PROFILES: Record<string, Record<string, number>> = {
    conservador: { uploadLanes: 1, minIntervalMs: 600, prewarmWorkers: 1, prewarmBatch: 25 },
    padrao: {},
    agressivo: { uploadLanes: 4, minIntervalMs: 170, prewarmWorkers: 3, prewarmBatch: 100 },
  };

  export const OPTIONS_TUNING_GROUPS: Record<string, string[]> = {
    envio: ['optLanes', 'optPartSize'],
    cadencia: [
      'optMinInterval', 'optStartInterval', 'optMaxInterval', 'optFloodInterval', 'optFloodMargin',
      'optJitter', 'optCooldown', 'optIncreaseFactor', 'optDecayFactor', 'optDecayEvery',
    ],
    leitura: ['optReadParallelism', 'optMsgCacheTtl'],
    prewarm: ['optPrewarmWorkers', 'optPrewarmMaxFiles', 'optPrewarmMaxQueue', 'optPrewarmBatch'],
  };

  // Mirrors src/tuning.ts: 512 KiB was the ceiling and made files above
  // ~2 GB unuploadable (Telegram caps at 4000 parts per file).
  export const VALID_PART_SIZES_KIB: readonly number[] = [64, 128, 256, 512, 1024, 2048];

  export function formatTuningNumber(value: number): string {
    if (!Number.isFinite(value)) return '';
    return String(Number(value.toFixed(4)));
  }

  export function clampOptionsTransfers(value: number | string | undefined | null): number {
    const parsed = Number(value);
    const base = Number.isFinite(parsed) && parsed !== 0 ? parsed : 4;
    return Math.max(1, Math.min(100, Math.round(base)));
  }

  export function clampOptionsPartSizeMib(value: number | string | undefined | null): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 1) return 20;
    return Math.min(2048, Math.round(parsed));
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
      const value = field.scale ? raw / field.scale : raw;
      el.value = formatTuningNumber(value);
    }
  }

  export function readTuningFromDom(dom: DomHelper): Record<string, number> {
    const out: Record<string, number> = {};
    for (const field of OPTIONS_TUNING_FIELDS) {
      const el = dom.byId<HTMLInputElement>(field.id);
      const raw = el ? Number(el.value) : NaN;
      const value = Number.isFinite(raw) ? raw : field.def;
      out[field.key] = field.scale ? value * field.scale : value;
    }
    return out;
  }

  export function applyTuningProfileToDom(dom: DomHelper, name: string): boolean {
    const overrides = OPTIONS_PROFILES[name];
    if (!overrides) return false;
    for (const field of OPTIONS_TUNING_FIELDS) {
      const el = dom.byId<HTMLInputElement>(field.id);
      if (!el) continue;
      const inputValue = field.key in overrides
        ? (field.scale ? overrides[field.key] / field.scale : overrides[field.key])
        : field.def;
      el.value = formatTuningNumber(inputValue);
    }
    for (const el of dom.queryAll('#optProfile .calib-profile-btn')) {
      const active = (el as HTMLElement).dataset.profile === name;
      el.classList.toggle('active', active);
      el.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    return true;
  }

  export function resetTuningGroupInDom(dom: DomHelper, group: string): boolean {
    const ids = OPTIONS_TUNING_GROUPS[group];
    if (!ids) return false;
    for (const id of ids) {
      const field = OPTIONS_TUNING_FIELDS.find((f) => f.id === id);
      const el = dom.byId<HTMLInputElement>(id);
      if (!el || !field) continue;
      el.value = formatTuningNumber(field.def);
    }
    return true;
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

  export function applyBotTokensStatusToDom(dom: DomHelper, count: number | undefined, masked: string[] | undefined): void {
    const safeCount = Math.max(0, Number(count) || 0);
    const list = Array.isArray(masked) ? masked : [];
    dom.setText('optBotTokensBadge', safeCount === 1 ? '1 bot' : `${safeCount} bots`);
    const statusText = safeCount === 0
      ? 'Nenhum bot configurado'
      : `${safeCount} configurado(s): ${list.join(', ')}`;
    dom.setText('optBotTokensStatus', statusText);
    const input = dom.byId<HTMLTextAreaElement>('optBotTokens');
    if (!input) return;
    input.value = '';
    input.placeholder = safeCount > 0
      ? 'Tokens salvos e protegidos (cole novos para substituir)'
      : '123456789:ABC... (um por linha ou separados por vírgula)';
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
    if (input && typeof syncRootPath === 'string') input.value = syncRootPath;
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
