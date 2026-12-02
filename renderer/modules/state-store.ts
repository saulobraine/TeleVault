// JavaScript (Browser), renderer/modules/state-store.js, TeleVault Renderer
(function initStateStoreModule(global) {
  'use strict';

  const UI = (global.TeleVaultUI = global.TeleVaultUI || {});

  class StateStore {
    constructor(dom) {
      this._dom = dom;
      this._state = null;
      this._screen = 'unidade';
      this._listeners = [];
    }

    get state() {
      return this._state;
    }

    get screen() {
      return this._screen;
    }

    subscribe(listener) {
      this._listeners.push(listener);
    }

    setState(nextState) {
      this._state = nextState;
      for (const listener of this._listeners) {
        listener(nextState);
      }
    }

    setScreen(screen) {
      this._screen = screen;
    }

    showScreen(screenId) {
      for (const el of this._dom.queryAll('.screen')) {
        el.classList.toggle('hidden', el.id !== screenId);
      }
    }

    isLoggedIn(state = this._state) {
      if (!state) return false;
      return state.status === 'conectado' || state.status === 'montado';
    }
  }

  UI.StateStore = StateStore;
})(window);
