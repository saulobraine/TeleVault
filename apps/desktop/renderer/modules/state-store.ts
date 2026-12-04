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

    setState(nextState: RendererState): void {
      this._state = nextState;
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
