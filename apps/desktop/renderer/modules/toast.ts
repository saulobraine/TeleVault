namespace TeleVaultUI {
  export type ToastVariant = 'default' | 'success' | 'error';

  interface ToastRecord {
    readonly id: number;
    readonly element: HTMLDivElement;
    readonly timer: number;
  }

  // Estilos vivem em `renderer/style.css` (a CSP `style-src 'self'` bloqueia
  // <style> injetado em runtime — era o que deixava o SVG do toast gigante).

  const TOAST_ICON_PATH: Record<ToastVariant, string> = {
    default: 'M9 12l2 2 4-4M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
    success: 'M9 12l2 2 4-4M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
    error: 'M12 9v4M12 17h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z',
  };

  /**
   * Toast inspirado no componente `Toaster` (sonner) do shadcn/ui, escrito em
   * TypeScript puro para o renderer vanilla — sem React e sem dependências novas.
   * Mantém a assinatura de `show(message, isError)` usada pelas views.
   */
  export class Toaster {
    private _root: HTMLDivElement | null = null;
    private _records: ToastRecord[] = [];
    private _nextId = 1;

    show(message: string, isError = false): void {
      this.push(message, isError ? 'error' : 'default');
    }

    success(message: string): void {
      this.push(message, 'success');
    }

    error(message: string): void {
      this.push(message, 'error');
    }

    push(message: string, variant: ToastVariant = 'default', duration?: number): void {
      const root = this._ensureRoot();
      if (!root) return;
      const id = this._nextId++;
      const element = this._createToast(message, variant);
      root.appendChild(element);
      const show = (): void => { element.classList.add('tv-toast-in'); };
      if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(show);
      }
      if (typeof window.requestAnimationFrame !== 'function') {
        show();
      }
      const ms = duration ?? (variant === 'error' ? 7000 : 3500);
      const timer = setTimeout(() => this._dismiss(id), ms);
      this._records.push({ id, element, timer });
      this._trim();
    }

    private _ensureRoot(): HTMLDivElement | null {
      if (!this._root) {
        const body = document.body;
        if (!body) return null;
        const root = document.createElement('div');
        root.className = 'tv-toaster';
        root.setAttribute('aria-live', 'polite');
        body.appendChild(root);
        this._root = root;
      }
      return this._root;
    }

    private _createToast(message: string, variant: ToastVariant): HTMLDivElement {
      const el = document.createElement('div');
      el.className = `tv-toast${variant === 'default' ? '' : ` tv-toast--${variant}`}`;
      el.setAttribute('role', variant === 'error' ? 'alert' : 'status');
      el.appendChild(this._icon(variant));
      const msg = document.createElement('span');
      msg.className = 'tv-toast__msg';
      msg.textContent = message;
      el.appendChild(msg);
      return el;
    }

    private _icon(variant: ToastVariant): SVGSVGElement {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('width', '16');
      svg.setAttribute('height', '16');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('class', 'tv-toast__ico');
      svg.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', TOAST_ICON_PATH[variant]);
      svg.appendChild(path);
      return svg;
    }

    private _dismiss(id: number): void {
      const index = this._records.findIndex((record) => record.id === id);
      if (index === -1) return;
      const [record] = this._records.splice(index, 1);
      clearTimeout(record.timer);
      record.element.classList.add('tv-toast-out');
      setTimeout(() => record.element.remove(), 200);
    }

    private _trim(): void {
      while (this._records.length > 4) {
        const oldest = this._records[0];
        if (!oldest) return;
        this._dismiss(oldest.id);
      }
    }
  }
}
