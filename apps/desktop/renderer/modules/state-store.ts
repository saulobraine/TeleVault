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
      const s = state as RendererState & { _v?: number; version?: number };
      const v = s._v ?? s.version ?? '';
      // QAV P1: campos de estado exibível entram na assinatura — item que
      // ganha error/status/botName sem progresso NÃO pode ser pulado pelo skip.
      const act = (state.activity || []).map((a) =>
        `${a.id ?? a.name}:${a.done ?? 0}:${a.total ?? 0}:${a.type ?? ''}:${a.phase ?? ''}:${a.status ?? ''}:${a.error ? 1 : 0}:${a.botName ?? ''}:${a.queued ? 1 : 0}:${(a.partsState || []).map((p) => p.status || '').join('')}`,
      ).join(',');
      const hist = (state.transferHistory || []).length;
      const log = (state.log || []).length;
      return `${v}|${state.status || ''}|${act}|h${hist}|l${log}`;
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
