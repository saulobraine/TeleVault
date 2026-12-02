// JavaScript (Browser), renderer/modules/dom.js, TeleVault Renderer
(function initDomModule(global) {
  'use strict';

  const UI = (global.TeleVaultUI = global.TeleVaultUI || {});

  class DomHelper {
    byId(id) {
      return document.getElementById(id);
    }

    query(selector, root = document) {
      return root.querySelector(selector);
    }

    queryAll(selector, root = document) {
      return [...root.querySelectorAll(selector)];
    }

    setText(id, text) {
      const el = this.byId(id);
      if (!el) return;
      el.textContent = text;
    }

    toggleHidden(id, hidden) {
      const el = this.byId(id);
      if (!el) return;
      el.classList.toggle('hidden', !!hidden);
    }

    clearInputs(...ids) {
      for (const id of ids) {
        const el = this.byId(id);
        if (el) el.value = '';
      }
    }

    showInlineError(card, message) {
      const el = card ? card.querySelector('.error-inline') : null;
      if (!el) return;
      el.textContent = message;
      el.classList.remove('hidden');
    }

    clearInlineError(card) {
      const el = card ? card.querySelector('.error-inline') : null;
      if (!el) return;
      el.textContent = '';
      el.classList.add('hidden');
    }
  }

  class Formatters {
    static bytes(value) {
      if (!value) return '0 B';
      const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
      const idx = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
      return `${(value / 1024 ** idx).toFixed(idx ? 1 : 0).replace('.', ',')} ${units[idx]}`;
    }

    static byteParts(value) {
      if (!value) return { num: '0', unit: 'B' };
      const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
      const idx = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
      return { num: (value / 1024 ** idx).toFixed(idx ? 1 : 0).replace('.', ','), unit: units[idx] };
    }

    static eta(seconds) {
      if (!Number.isFinite(seconds) || seconds <= 0) return '—';
      const total = Math.ceil(seconds);
      if (total < 60) return `${total}s`;
      const mins = Math.floor(total / 60);
      return `${mins}m ${total % 60}s`;
    }

    static speed(bps) {
      if (!Number.isFinite(bps) || bps <= 0) return '0 MB/s';
      if (bps < 1024) return `${Math.round(bps)} B/s`;
      if (bps < 1024 * 1024) return `${Math.round(bps / 1024)} KB/s`;
      return `${(bps / 1048576).toFixed(1).replace('.', ',')} MB/s`;
    }

    static shortDate(timestamp) {
      if (!timestamp) return '';
      return new Date(timestamp).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
    }
  }

  class Icons {
    static createSvg(paths, cls = 'ico-16', viewBox = '0 0 24 24', fill = 'none') {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('viewBox', viewBox);
      svg.setAttribute('fill', fill);
      if (fill === 'none') Icons._applyStroke(svg);
      if (cls) svg.setAttribute('class', cls);
      svg.setAttribute('aria-hidden', 'true');
      Icons._appendPaths(svg, ns, paths);
      return svg;
    }

    static _applyStroke(svg) {
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
    }

    static _appendPaths(svg, ns, paths) {
      for (const [tag, attrs] of paths) {
        const el = document.createElementNS(ns, tag);
        Icons._setAttributes(el, attrs);
        svg.appendChild(el);
      }
    }

    static _setAttributes(el, attrs) {
      for (const [key, val] of Object.entries(attrs)) {
        el.setAttribute(key, val);
      }
    }

    static upload() {
      return Icons.createSvg([['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }], ['polyline', { points: '17 8 12 3 7 8' }], ['line', { x1: '12', y1: '3', x2: '12', y2: '15' }]], 'ico-20');
    }

    static download() {
      return Icons.createSvg([['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }], ['polyline', { points: '7 10 12 15 17 10' }], ['line', { x1: '12', y1: '15', x2: '12', y2: '3' }]], 'ico-20');
    }

    static checkCircle(cls = 'ico-20') {
      return Icons.createSvg([['circle', { cx: '12', cy: '12', r: '9' }], ['polyline', { points: '9 12 11 14 15 10' }]], cls);
    }

    static lock(cls = 'ico-12') {
      return Icons.createSvg([['rect', { x: '4', y: '11', width: '16', height: '10', rx: '2' }], ['path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }]], cls);
    }

    static folder(cls = 'ico-18') {
      return Icons.createSvg([['path', { d: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z' }]], cls);
    }

    static file(cls = 'ico-18') {
      return Icons.createSvg([['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }], ['polyline', { points: '14 2 14 8 20 8' }]], cls);
    }

    static pause(cls = 'ico-15') {
      return Icons.createSvg([['rect', { x: '6', y: '4', width: '4', height: '16' }], ['rect', { x: '14', y: '4', width: '4', height: '16' }]], cls);
    }

    static play(cls = 'ico-16') {
      return Icons.createSvg([['polygon', { points: '5 3 19 12 5 21 5 3' }]], cls);
    }

    static close(cls = 'ico-15') {
      return Icons.createSvg([['line', { x1: '18', y1: '6', x2: '6', y2: '18' }], ['line', { x1: '6', y1: '6', x2: '18', y2: '18' }]], cls);
    }

    static shieldLock(cls = 'ico-18') {
      return Icons.createSvg([['path', { d: 'M12 2l7 4v6c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6l7-4z' }], ['rect', { x: '9.5', y: '10.5', width: '5', height: '4.5', rx: '1' }]], cls);
    }

    static moreVert(cls = 'ico-15') {
      return Icons.createSvg([['circle', { cx: '12', cy: '5', r: '1.5' }], ['circle', { cx: '12', cy: '12', r: '1.5' }], ['circle', { cx: '12', cy: '19', r: '1.5' }]], cls, '0 0 24 24', 'currentColor');
    }

    static groups(cls = 'ico-16') {
      return Icons.createSvg([['path', { d: 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2' }], ['circle', { cx: '9', cy: '7', r: '4' }], ['path', { d: 'M23 21v-2a4 4 0 0 0-3-3.87' }], ['path', { d: 'M16 3.13a4 4 0 0 1 0 7.75' }]], cls);
    }

    static lan(cls = 'ico-16') {
      return Icons.createSvg([['rect', { x: '9', y: '3', width: '6', height: '5', rx: '1' }], ['rect', { x: '3', y: '16', width: '6', height: '5', rx: '1' }], ['rect', { x: '15', y: '16', width: '6', height: '5', rx: '1' }], ['path', { d: 'M12 8v4M6 16v-4h12v4' }]], cls);
    }

    static eye(off = false) {
      if (off) {
        return Icons.createSvg([['path', { d: 'M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94' }], ['path', { d: 'M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19' }], ['line', { x1: '1', y1: '1', x2: '23', y2: '23' }]], 'ico-16');
      }
      return Icons.createSvg([['path', { d: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z' }], ['circle', { cx: '12', cy: '12', r: '3' }]], 'ico-16');
    }
  }

  class ToastNotifier {
    constructor(dom) {
      this._dom = dom;
      this._timer = null;
    }

    show(message, isError = false) {
      const el = this._dom.byId('toast');
      if (!el) return;
      el.textContent = message;
      el.className = isError ? 'toast error' : 'toast';
      clearTimeout(this._timer);
      this._timer = setTimeout(() => el.classList.add('hidden'), isError ? 7000 : 3500);
    }
  }

  class IpcClient {
    constructor(api, dom, notifier) {
      this._api = api;
      this._dom = dom;
      this._notifier = notifier;
    }

    get raw() {
      return this._api;
    }

    async call(button, method, ...args) {
      if (button) button.disabled = true;
      const card = button ? button.closest('.card') : null;
      this._dom.clearInlineError(card);
      try {
        return await this._invoke(card, method, args);
      } catch (err) {
        this._reportError(card, err && err.message ? err.message : 'Erro de comunicação.');
        return null;
      } finally {
        if (button) button.disabled = false;
      }
    }

    async _invoke(card, method, args) {
      const res = await this._api[method](...args);
      if (!res || !res.ok) {
        this._reportError(card, (res && res.error) || 'Operação falhou.');
        return null;
      }
      return res.data === undefined ? true : res.data;
    }

    _reportError(card, message) {
      this._notifier.show(message, true);
      this._dom.showInlineError(card, message);
    }
  }

  UI.DomHelper = DomHelper;
  UI.Formatters = Formatters;
  UI.Icons = Icons;
  UI.ToastNotifier = ToastNotifier;
  UI.IpcClient = IpcClient;
})(window);
