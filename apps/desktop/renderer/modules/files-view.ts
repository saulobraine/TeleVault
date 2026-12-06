// TypeScript (Browser), renderer/modules/files-view.ts, TeleVault Renderer
// File browser over the drive index: list a directory, filter, open a file.
namespace TeleVaultUI {
  const { Formatters } = TeleVaultUI;

  interface DriveEntry {
    name: string;
    path: string;
    type: string;
    size: number;
    mtime: number | null;
  }

  interface DriveListing {
    path: string;
    entries: DriveEntry[];
  }

  export class FilesView {
    private _dom: DomHelper;
    private _ipc: IpcClient;
    private _toast: ToastNotifier;
    private _currentDir = '/';
    private _entries: DriveEntry[] = [];
    private _filter = '';

    constructor({ dom, ipc, toast }: Readonly<RendererViewDeps>) {
      this._dom = dom;
      this._ipc = ipc;
      this._toast = toast;
    }

    bind(): void {
      this._dom.byId('btnFilesUp')?.addEventListener('click', () => this._goUp());
      this._dom.byId('filesFilter')?.addEventListener('input', (e) => {
        this._filter = (e.target as HTMLInputElement).value.trim().toLowerCase();
        this._renderList();
      });
      this._dom.byId('btnFilesCopyPath')?.addEventListener('click', () => this._copyPath());
      this._dom.byId('btnFilesOpenExplorer')?.addEventListener('click', () => this._openInExplorer());
    }

    render(state: RendererState): void {
      void state;
      if (this._entries.length === 0) void this.load(this._currentDir);
    }

    /** Re-reads the directory currently shown (used when the screen is opened). */
    refresh(): Promise<void> {
      return this.load(this._currentDir);
    }

    async load(dir: string): Promise<void> {
      const res = await this._ipc.call<DriveListing>(null, 'listarArquivos', dir);
      if (!res) return;
      this._currentDir = res.path || '/';
      this._entries = Array.isArray(res.entries) ? res.entries : [];
      this._dom.setText('filesPathLabel', this._currentDir);
      this._dom.setText('filesCount', `${this._entries.length} ${this._entries.length === 1 ? 'item' : 'itens'}`);
      this._renderBreadcrumb();
      this._renderList();
    }

    /** Rebuilds the clickable path trail: T:\ then each folder segment. */
    private _renderBreadcrumb(): void {
      const trail = this._dom.byId('filesCrumbTrail');
      if (!trail) return;
      trail.replaceChildren();
      const segments = this._currentDir.split('/').filter(Boolean);
      if (segments.length === 0) {
        const here = document.createElement('span');
        here.className = 'crumb-current';
        here.textContent = 'raiz';
        trail.append(here);
        return;
      }
      segments.forEach((name, i) => {
        if (i > 0) {
          const sep = document.createElement('span');
          sep.className = 'crumb-sep';
          sep.textContent = '›';
          trail.append(sep);
        }
        const isLast = i === segments.length - 1;
        const node = document.createElement(isLast ? 'span' : 'button');
        node.textContent = name;
        node.className = isLast ? 'crumb-current' : 'crumb-node';
        if (!isLast) {
          (node as HTMLButtonElement).type = 'button';
          const target = '/' + segments.slice(0, i + 1).join('/');
          node.addEventListener('click', () => void this.load(target));
        }
        trail.append(node);
      });
    }

    /** Copies the current index path to the clipboard. */
    async _copyPath(): Promise<void> {
      try {
        await navigator.clipboard.writeText(this._currentDir);
        this._toast.show('Caminho copiado.');
      } catch {
        this._toast.show('Não foi possível copiar o caminho.', true);
      }
    }

    /** Opens the mounted drive root in Explorer; no-op when unmounted. */
    async _openInExplorer(): Promise<void> {
      const ok = await this._ipc.call<{ ok: boolean }>(null, 'abrirUnidade');
      if (!ok) this._toast.show('A unidade não está montada.', true);
    }

    /** Category counts come from telemetry, which already aggregates them. */
    renderCategories(state: RendererState): void {
      const cats = state.telemetry && state.telemetry.categories;
      if (!cats) return;
      const map: Array<[string, number | undefined]> = [
        ['filesCatPhotos', cats.fotos],
        ['filesCatVideos', cats.videos],
        ['filesCatAudio', cats.audio],
        ['filesCatDocs', cats.docs],
        ['filesCatBinaries', cats.binarios],
        ['filesCatOthers', cats.outros],
      ];
      for (const [id, count] of map) {
        this._dom.setText(id, `${count || 0} itens`);
      }
    }

    private _goUp(): void {
      if (this._currentDir === '/' || !this._currentDir) return;
      const parent = this._currentDir.slice(0, this._currentDir.lastIndexOf('/')) || '/';
      void this.load(parent);
    }

    private _renderList(): void {
      const host = this._dom.byId('filesList');
      if (!host) return;

      const visible = this._filter
        ? this._entries.filter((e) => e.name.toLowerCase().includes(this._filter))
        : this._entries;

      host.replaceChildren();
      if (visible.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'empty-state';
        empty.textContent = this._filter ? 'Nenhum arquivo corresponde ao filtro.' : 'Pasta vazia.';
        host.append(empty);
        return;
      }

      for (const entry of visible) host.append(this._buildRow(entry));
    }

    private _buildRow(entry: DriveEntry): HTMLElement {
      const row = document.createElement('div');
      row.className = 'file-row';
      row.setAttribute('role', 'listitem');

      const isDir = entry.type === 'dir';
      const icon = document.createElement('span');
      icon.className = isDir ? 'file-ico dir' : 'file-ico';
      icon.textContent = isDir ? '📁' : '📄';
      icon.setAttribute('aria-hidden', 'true');

      const name = document.createElement('button');
      name.type = 'button';
      name.className = 'file-name';
      name.textContent = entry.name;
      name.title = entry.path;
      name.addEventListener('click', () => {
        if (isDir) void this.load(entry.path);
        else void this._openFile(entry.path);
      });

      const meta = document.createElement('span');
      meta.className = 'mono-dim';
      meta.textContent = isDir
        ? 'pasta'
        : `${Formatters.bytes(entry.size || 0)}${entry.mtime ? ` · ${new Date(entry.mtime).toLocaleDateString('pt-BR')}` : ''}`;

      row.append(icon, name, meta);
      return row;
    }

    private async _openFile(path: string): Promise<void> {
      const ok = await this._ipc.call<{ ok: boolean }>(null, 'openDriveFile', path);
      if (!ok) this._toast.show('Não foi possível abrir o arquivo.', true);
    }
  }
}
