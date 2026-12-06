// TypeScript (Browser), renderer/modules/dom.ts, TeleVault Renderer
namespace TeleVaultUI {
  export class DomHelper {
    byId<T extends HTMLElement = HTMLElement>(id: string): T | null {
      return document.getElementById(id) as T | null;
    }

    query(selector: string, root: ParentNode = document): HTMLElement | null {
      return root.querySelector(selector) as HTMLElement | null;
    }

    queryAll(selector: string, root: ParentNode = document): HTMLElement[] {
      return Array.from(root.querySelectorAll(selector)) as HTMLElement[];
    }

    setText(id: string, text: string): void {
      const el = this.byId(id);
      if (!el) return;
      el.textContent = text;
    }

    toggleHidden(id: string, hidden: boolean): void {
      const el = this.byId(id);
      if (!el) return;
      el.classList.toggle('hidden', !!hidden);
    }

    clearInputs(...ids: string[]): void {
      for (const id of ids) {
        const el = this.byId<HTMLInputElement>(id);
        if (el) el.value = '';
      }
    }

    showInlineError(card: Element | null, message: string): void {
      const el = card ? card.querySelector('.error-inline') : null;
      if (!el) return;
      el.textContent = message;
      el.classList.remove('hidden');
    }

    clearInlineError(card: Element | null): void {
      const el = card ? card.querySelector('.error-inline') : null;
      if (!el) return;
      el.textContent = '';
      el.classList.add('hidden');
    }
  }

  export class Formatters {
    static bytes(value?: number | null): string {
      if (!value) return '0 B';
      const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
      const idx = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
      return `${(value / 1024 ** idx).toFixed(idx ? 1 : 0).replace('.', ',')} ${units[idx]}`;
    }

    static byteParts(value?: number | null): { num: string; unit: string } {
      if (!value) return { num: '0', unit: 'B' };
      const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
      const idx = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
      return { num: (value / 1024 ** idx).toFixed(idx ? 1 : 0).replace('.', ','), unit: units[idx] };
    }

    static eta(seconds?: number | null): string {
      if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return '—';
      const total = Math.ceil(seconds);
      if (total < 60) return `${total}s`;
      const mins = Math.floor(total / 60);
      return `${mins}m ${total % 60}s`;
    }

    static speed(bps?: number | null): string {
      if (bps == null || !Number.isFinite(bps) || bps <= 0) return '0 MB/s';
      if (bps < 1024) return `${Math.round(bps)} B/s`;
      if (bps < 1024 * 1024) return `${Math.round(bps / 1024)} KB/s`;
      return `${(bps / 1048576).toFixed(1).replace('.', ',')} MB/s`;
    }

    static shortDate(timestamp?: number | null): string {
      if (!timestamp) return '';
      return new Date(timestamp).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
    }
  }

  export class Icons {
    static createSvg(paths: Array<[string, Record<string, string>]>, cls = 'ico-16', viewBox = '0 0 24 24', fill = 'none'): SVGElement {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg') as SVGElement;
      svg.setAttribute('viewBox', viewBox);
      svg.setAttribute('fill', fill);
      if (fill === 'none') Icons._applyStroke(svg);
      if (cls) svg.setAttribute('class', cls);
      svg.setAttribute('aria-hidden', 'true');
      Icons._appendPaths(svg, ns, paths);
      return svg;
    }

    static _applyStroke(svg: Element): void {
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
    }

    static _appendPaths(svg: SVGElement, ns: string, paths: Array<[string, Record<string, string>]>): void {
      for (const [tag, attrs] of paths) {
        const el = document.createElementNS(ns, tag);
        Icons._setAttributes(el, attrs);
        svg.appendChild(el);
      }
    }

    static _setAttributes(el: Element, attrs: Record<string, string>): void {
      for (const [key, val] of Object.entries(attrs)) {
        el.setAttribute(key, val);
      }
    }

    static upload(): SVGElement {
      return Icons.createSvg([['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }], ['polyline', { points: '17 8 12 3 7 8' }], ['line', { x1: '12', y1: '3', x2: '12', y2: '15' }]], 'ico-20');
    }

    static download(): SVGElement {
      return Icons.createSvg([['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }], ['polyline', { points: '7 10 12 15 17 10' }], ['line', { x1: '12', y1: '15', x2: '12', y2: '3' }]], 'ico-20');
    }

    static checkCircle(cls = 'ico-20'): SVGElement {
      return Icons.createSvg([['circle', { cx: '12', cy: '12', r: '9' }], ['polyline', { points: '9 12 11 14 15 10' }]], cls);
    }

    static lock(cls = 'ico-12'): SVGElement {
      return Icons.createSvg([['rect', { x: '4', y: '11', width: '16', height: '10', rx: '2' }], ['path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }]], cls);
    }

    static folder(cls = 'ico-18'): SVGElement {
      return Icons.createSvg([['path', { d: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z' }]], cls);
    }

    static file(cls = 'ico-18'): SVGElement {
      return Icons.createSvg([['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }], ['polyline', { points: '14 2 14 8 20 8' }]], cls);
    }

    static pause(cls = 'ico-15'): SVGElement {
      return Icons.createSvg([['rect', { x: '6', y: '4', width: '4', height: '16' }], ['rect', { x: '14', y: '4', width: '4', height: '16' }]], cls);
    }

    static play(cls = 'ico-16'): SVGElement {
      return Icons.createSvg([['polygon', { points: '5 3 19 12 5 21 5 3' }]], cls);
    }

    static close(cls = 'ico-15'): SVGElement {
      return Icons.createSvg([['line', { x1: '18', y1: '6', x2: '6', y2: '18' }], ['line', { x1: '6', y1: '6', x2: '18', y2: '18' }]], cls);
    }

    static shieldLock(cls = 'ico-18'): SVGElement {
      return Icons.createSvg([['path', { d: 'M12 2l7 4v6c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6l7-4z' }], ['rect', { x: '9.5', y: '10.5', width: '5', height: '4.5', rx: '1' }]], cls);
    }

    static moreVert(cls = 'ico-15'): SVGElement {
      return Icons.createSvg([['circle', { cx: '12', cy: '5', r: '1.5' }], ['circle', { cx: '12', cy: '12', r: '1.5' }], ['circle', { cx: '12', cy: '19', r: '1.5' }]], cls, '0 0 24 24', 'currentColor');
    }

    static groups(cls = 'ico-16'): SVGElement {
      return Icons.createSvg([['path', { d: 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2' }], ['circle', { cx: '9', cy: '7', r: '4' }], ['path', { d: 'M23 21v-2a4 4 0 0 0-3-3.87' }], ['path', { d: 'M16 3.13a4 4 0 0 1 0 7.75' }]], cls);
    }

    static lan(cls = 'ico-16'): SVGElement {
      return Icons.createSvg([['rect', { x: '9', y: '3', width: '6', height: '5', rx: '1' }], ['rect', { x: '3', y: '16', width: '6', height: '5', rx: '1' }], ['rect', { x: '15', y: '16', width: '6', height: '5', rx: '1' }], ['path', { d: 'M12 8v4M6 16v-4h12v4' }]], cls);
    }

    static eye(off = false): SVGElement {
      if (off) {
        return Icons.createSvg([['path', { d: 'M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94' }], ['path', { d: 'M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19' }], ['line', { x1: '1', y1: '1', x2: '23', y2: '23' }]], 'ico-16');
      }
      return Icons.createSvg([['path', { d: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z' }], ['circle', { cx: '12', cy: '12', r: '3' }]], 'ico-16');
    }

    static chevronRight(cls = 'ico-15'): SVGElement {
      return Icons.createSvg([['polyline', { points: '9 18 15 12 9 6' }]], cls);
    }

    static chevronDown(cls = 'ico-15'): SVGElement {
      return Icons.createSvg([['polyline', { points: '6 9 12 15 18 9' }]], cls);
    }

    static fingerprint(cls = 'ico-15'): SVGElement {
      return Icons.createSvg([
        ['path', { d: 'M12 10a2 2 0 0 0-2 2c0 1.02-.1 2.51-.26 4' }],
        ['path', { d: 'M14 13.12c0 2.38 0 6.38-1 8.88' }],
        ['path', { d: 'M17.29 21.02c.12-.6.43-2.3.5-3.02' }],
        ['path', { d: 'M2 12a10 10 0 0 1 18-6' }],
        ['path', { d: 'M5 19.5C5.5 18 6 15 6 12a6 6 0 0 1 .34-2' }],
        ['path', { d: 'M9 6.8a6 6 0 0 1 9 5.2v2' }],
      ], cls);
    }

    static copy(cls = 'ico-15'): SVGElement {
      return Icons.createSvg([['rect', { x: '9', y: '9', width: '13', height: '13', rx: '2' }], ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }]], cls);
    }

    static externalLink(cls = 'ico-15'): SVGElement {
      return Icons.createSvg([['path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' }], ['polyline', { points: '15 3 21 3 21 9' }], ['line', { x1: '10', y1: '14', x2: '21', y2: '3' }]], cls);
    }

    static refresh(cls = 'ico-15'): SVGElement {
      return Icons.createSvg([['polyline', { points: '23 4 23 10 17 10' }], ['path', { d: 'M20.49 15a9 9 0 1 1-2.12-9.36L23 10' }]], cls);
    }

    static trash(cls = 'ico-15'): SVGElement {
      return Icons.createSvg([['polyline', { points: '3 6 5 6 21 6' }], ['path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }], ['path', { d: 'M10 11v6M14 11v6' }]], cls);
    }

    static hardDrive(cls = 'ico-16'): SVGElement {
      return Icons.createSvg([['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2.5' }], ['path', { d: 'M3 14h18' }], ['circle', { cx: '17', cy: '17', r: '1' }]], cls);
    }

    static image(cls = 'ico-18'): SVGElement {
      return Icons.createSvg([['rect', { x: '3', y: '3', width: '18', height: '18', rx: '2' }], ['circle', { cx: '8.5', cy: '8.5', r: '1.5' }], ['polyline', { points: '21 15 16 10 5 21' }]], cls);
    }

    static video(cls = 'ico-18'): SVGElement {
      return Icons.createSvg([['rect', { x: '2', y: '5', width: '15', height: '14', rx: '2' }], ['polygon', { points: '23 7 17 12 23 17 23 7' }]], cls);
    }

    static archive(cls = 'ico-18'): SVGElement {
      return Icons.createSvg([['polyline', { points: '21 8 21 21 3 21 3 8' }], ['rect', { x: '1', y: '3', width: '22', height: '5' }], ['line', { x1: '10', y1: '12', x2: '14', y2: '12' }]], cls);
    }

    static bookmark(cls = 'ico-16'): SVGElement {
      return Icons.createSvg([['path', { d: 'M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z' }]], cls);
    }
  }

  /**
   * Toast no estilo shadcn/ui — delega para `Toaster` (`toast.ts`).
   * Composição (não herança) para que `dom.ts` possa ser carregado/testado
   * sozinho, sem exigir `toast.ts` já carregado.
   * ponytail: wrapper fino; consolidar em `Toaster` quando as views forem renomeadas.
   */
  export class ToastNotifier {
    private _toaster: Toaster | null = null;

    show(message: string, isError = false): void {
      this._toaster ??= new Toaster();
      this._toaster.show(message, isError);
    }
  }

  export class IpcClient {
    private _api: TeleVaultRendererApi;
    private _dom: DomHelper;
    private _notifier: ToastNotifier;

    constructor(api: TeleVaultRendererApi, dom: DomHelper, notifier: ToastNotifier) {
      this._api = api;
      this._dom = dom;
      this._notifier = notifier;
    }

    get raw(): TeleVaultRendererApi {
      return this._api;
    }

    async call<T = unknown>(button: HTMLElement | null, method: string, ...args: unknown[]): Promise<T | null> {
      const btn = button as (HTMLElement & { disabled?: boolean }) | null;
      if (btn) btn.disabled = true;
      const card = button ? button.closest('.card') : null;
      this._dom.clearInlineError(card);
      try {
        return (await this._invoke(card, method, args)) as T | null;
      } catch (err) {
        this._reportError(card, err instanceof Error ? err.message : 'Erro de comunicação.');
        return null;
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    private async _invoke(card: Element | null, method: string, args: unknown[]): Promise<unknown> {
      const fn = Reflect.get(this._api, method) as ((...a: unknown[]) => unknown) | undefined;
      if (typeof fn !== 'function') {
        this._reportError(card, `Método IPC inválido: ${method}`);
        return null;
      }
      const res = (await fn.apply(this._api, args)) as ApiEnvelope<unknown> | null | undefined;
      if (!res || !res.ok) {
        this._reportError(card, (res && res.error) || 'Operação falhou.');
        return null;
      }
      return res.data === undefined ? true : res.data;
    }

    private _reportError(card: Element | null, message: string): void {
      this._notifier.show(message, true);
      this._dom.showInlineError(card, message);
    }
  }
}

// The vm-based renderer tests read `window.TeleVaultUI` (speed-format.test.js),
// so mirror the namespace onto `window` explicitly (the tsc `var` only lands on
// the sandbox global in that harness).
(window as Window & { TeleVaultUI?: unknown }).TeleVaultUI = TeleVaultUI;
