// TypeScript (Browser), renderer/modules/state-store.ts, TeleVault Renderer
namespace TeleVaultUI {
  export class StateStore {
    private _dom: DomHelper;
    private _state: RendererState | null;
    private _screen: string;
    private _listeners: Array<(state: RendererState) => void>;

    constructor(dom: DomHelper) {
      this._dom = dom;
      this._state = null;
      this._screen = 'unidade';
      this._listeners = [];
    }

    get state(): RendererState | null {
      return this._state;
    }

    get screen(): string {
      return this._screen;
    }

    subscribe(listener: (state: RendererState) => void): void {
      this._listeners.push(listener);
    }

    // Freeze fix: o main emite estado a cada tick de 1s durante atividade;
    // payload idêntico não redesenha nada. Assinatura = referência do objeto
    // + versão monotônica quando o main a fornece; fallback estrutural barato
    // (contagens + atividade) evita deep-equal a cada tick.
    private _lastSignature = '';

    static signatureOf(state: RendererState): string {
      // P2 robustez: estado malformado (item/parte nula, activity não-array)
      // nunca lança — assinatura vazia força render em vez de derrubar o store.
      if (!state || typeof state !== 'object') return '|malformed';
      const s = state as RendererState & { _v?: number; version?: number };
      const v = s._v ?? s.version ?? '';
      const activity = Array.isArray(state.activity) ? state.activity : [];
      const act = activity.map((a) => {
        if (!a || typeof a !== 'object') return 'null';
        const parts = Array.isArray(a.partsState) ? a.partsState : [];
        return `${a.id ?? a.name}:${a.done ?? 0}:${a.total ?? 0}:${a.type ?? ''}:${a.phase ?? ''}:${a.status ?? ''}:${a.error ? 1 : 0}:${a.botName ?? ''}:${a.queued ? 1 : 0}:${a.paused ? 1 : 0}${a.manualPaused ? 1 : 0}:${parts.map((p) => (p && typeof p === 'object' ? p.status || '' : '')).join('')}`;
      }).join(',');
      const hist = Array.isArray(state.transferHistory) ? state.transferHistory.length : 0;
      const log = Array.isArray(state.log) ? state.log.length : 0;
      const vaultStatus = state.vault && typeof state.vault === 'object' ? (state.vault.status ?? '') : '';
      const mountedKey = state.mounted && typeof state.mounted === 'object' ? `${state.mounted.mode ?? ''}:${state.mounted.letter ?? ''}` : (state.mounted ? '1' : '0');
      const tel = state.telemetry && typeof state.telemetry === 'object'
        ? `${state.telemetry.pingMs ?? ''}:${state.telemetry.ramBytes ?? ''}:${state.telemetry.transferSpeedBps ?? ''}`
        : '';
      const syncKey = state.sync && typeof state.sync === 'object' ? `${state.sync.rodando ? 1 : 0}:${state.sync.marcadas ?? 0}` : '';
      return `${v}|${state.status || ''}|${vaultStatus}|m${mountedKey}|g${state.mounting ? 1 : 0}|w${state.winMaximized ? 1 : 0}|t${tel}|s${syncKey}|${act}|h${hist}|l${log}`;
    }

    setState(nextState: RendererState): void {
      const sig = StateStore.signatureOf(nextState);
      const changed = sig !== this._lastSignature || this._state === null;
      this._state = nextState;
      this._lastSignature = sig;
      if (!changed) return;
      for (const listener of this._listeners) {
        listener(nextState);
      }
    }

    setScreen(screen: string): void {
      this._screen = screen;
    }

    showScreen(screenId: string): void {
      for (const el of this._dom.queryAll('.screen')) {
        el.classList.toggle('hidden', el.id !== screenId);
      }
    }

    isLoggedIn(state: RendererState | null = this._state): boolean {
      if (!state) return false;
      return state.status === 'conectado' || state.status === 'montado';
    }
  }
}
