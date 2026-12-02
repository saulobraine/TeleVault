// JavaScript (Browser), renderer/modules/logs-view.js, TeleVault Renderer
(function initLogsViewModule(global) {
  'use strict';

  const UI = (global.TeleVaultUI = global.TeleVaultUI || {});
  const { Formatters, Icons } = UI;

  const MAX_RING_BYTES = 16 * 1024 * 1024;

  const LEVEL_CLASS = {
    ok: ' ok',
    warn: ' warn',
    erro: ' err',
  };

  const LEVEL_LABEL = {
    ok: 'OK',
    warn: 'WARN',
    erro: 'ERR',
    info: 'INFO',
  };

  class LogsView {
    constructor({ dom, ipc, toast }) {
      this._dom = dom;
      this._ipc = ipc;
      this._toast = toast;
      this._paused = false;
      this._levelFilter = 'todos';
      this._relativeTime = false;
      this._clearOffset = 0;
      this._rawLines = [];
    }

    bind() {
      this._bindFilterButtons();
      this._bindTimeToggles();
      this._bindControls();
    }

    render(lines) {
      this._rawLines = lines || [];
      if (this._paused) return;
      const visible = this._rawLines.slice(this._clearOffset);
      const counts = this._countLevels(visible);
      this._renderSummaryMetrics(visible, counts);
      this._renderBufferBar(visible);
      this._renderEntries(visible);
    }

    _bindFilterButtons() {
      for (const btn of this._dom.queryAll('#logFilters .filter-btn')) {
        btn.addEventListener('click', () => this._selectLevelFilter(btn));
      }
      this._dom.byId('logFilter').addEventListener('input', () => this.render(this._rawLines));
    }

    _selectLevelFilter(activeBtn) {
      for (const btn of this._dom.queryAll('#logFilters .filter-btn')) {
        btn.classList.toggle('active', btn === activeBtn);
      }
      this._levelFilter = activeBtn.dataset.nivel || 'todos';
      this.render(this._rawLines);
    }

    _bindTimeToggles() {
      this._dom.byId('btnToggleTimeLog').onclick = () => this._setTimeMode(false);
      this._dom.byId('btnToggleTimeRel').onclick = () => this._setTimeMode(true);
    }

    _setTimeMode(relative) {
      this._relativeTime = relative;
      this._dom.byId('btnToggleTimeLog').classList.toggle('active', !relative);
      this._dom.byId('btnToggleTimeRel').classList.toggle('active', relative);
      this.render(this._rawLines);
    }

    _bindControls() {
      this._dom.byId('chkAutoScroll').addEventListener('change', () => this._syncAutoScrollLabel());
      this._dom.byId('btnPauseLogs').onclick = () => this._togglePause();
      this._dom.byId('btnCopyLogs').onclick = () => this._copyLogs();
      this._dom.byId('btnExportLogs').onclick = () => this._exportLogs();
      this._dom.byId('btnClearLogs').onclick = () => this._clearLogs();
      this._dom.byId('btnLogEnd').onclick = () => this._scrollToBottom();
    }

    _syncAutoScrollLabel() {
      const enabled = this._dom.byId('chkAutoScroll').checked;
      const lbl = this._dom.byId('logAutoScrollLbl');
      lbl.textContent = enabled ? 'Ativado' : 'Pausado';
      lbl.className = enabled ? 'text-green' : 'text-muted';
      if (enabled) this._scrollToBottom();
    }

    _togglePause() {
      this._paused = !this._paused;
      this._dom.setText('txtPauseLogs', this._paused ? 'Retomar fluxo' : 'Pausar fluxo');
      const oldIcon = this._dom.byId('icoPauseLogs');
      const nextIcon = this._paused
        ? Icons.play('ico-16 texto-ciano-bright')
        : Icons.pause('ico-16 texto-verde');
      nextIcon.id = 'icoPauseLogs';
      if (oldIcon) oldIcon.replaceWith(nextIcon);
      if (!this._paused) this.render(this._rawLines);
    }

    async _copyLogs() {
      try {
        await navigator.clipboard.writeText(this._rawLines.slice(this._clearOffset).join('\n'));
        this._toast.show('Logs copiados para a área de transferência.');
      } catch {
        this._toast.show('Não foi possível copiar os logs.', true);
      }
    }

    async _exportLogs() {
      const content = this._rawLines.slice(this._clearOffset).join('\n');
      const res = await this._ipc.call(this._dom.byId('btnExportLogs'), 'exportarLogs', {
        conteudo: content,
        formato: 'txt',
      });
      if (res && !res.cancelled) this._toast.show(`Logs exportados em ${res.fileName}.`);
    }

    _clearLogs() {
      this._clearOffset = this._rawLines.length;
      this.render(this._rawLines);
    }

    _scrollToBottom() {
      const logEl = this._dom.byId('log');
      if (logEl) logEl.scrollTop = logEl.scrollHeight;
    }

    _countLevels(lines) {
      const counts = { info: 0, ok: 0, warn: 0, erro: 0 };
      for (const line of lines) {
        counts[LogsView.classifyLine(line)] += 1;
      }
      return counts;
    }

    _renderSummaryMetrics(visible, counts) {
      const health = counts.erro > 0 ? `${Math.max(0, 100 - counts.erro * 5)}%` : '100%';
      this._dom.setText('logTotal', String(visible.length));
      this._dom.setText('logInfo', health);
      this._dom.setText('logWarn', String(counts.warn));
      this._dom.setText('logErr', String(counts.erro));
      this._dom.setText('logLastFailure', counts.erro > 0 ? `${counts.erro} erro(s)` : 'Nenhum crítico');
      this._dom.setText('logRetransCount', this._formatWarnSuffix(counts.warn));
      this._dom.setText('cntLogAll', String(visible.length));
      this._dom.setText('cntLogInfo', String(counts.info));
      this._dom.setText('cntLogOk', String(counts.ok));
      this._dom.setText('cntLogWarn', String(counts.warn));
      this._dom.setText('cntLogErr', String(counts.erro));
    }

    _formatWarnSuffix(warnCount) {
      if (warnCount <= 0) return '';
      return `(${warnCount} aviso${warnCount === 1 ? '' : 's'})`;
    }

    _renderBufferBar(visible) {
      const approxBytes = visible.reduce((acc, s) => acc + s.length * 2, 0);
      const rawPct = Math.round((approxBytes / MAX_RING_BYTES) * 100);
      const pct = Math.min(100, Math.max(visible.length ? 4 : 0, rawPct));
      this._dom.setText('regBufferInfo', `${visible.length} linhas (${Formatters.bytes(approxBytes)})`);
      this._dom.setText('regPipelineRing', `Ring: ${Formatters.bytes(approxBytes)} / 16 MB`);
      this._dom.byId('regBufferBar').style.width = `${pct}%`;
      this._dom.setText('regBufferPct', `${pct}% Utilizado`);
      this._dom.setText('logMemBuf', Formatters.bytes(approxBytes));
    }

    _renderEntries(visible) {
      const query = (this._dom.byId('logFilter').value || '').trim().toLowerCase();
      const filtered = this._filterLines(visible, query);
      this._dom.setText('logFooterSummary', `Linhas exibidas: ${filtered.length} de ${visible.length}`);
      this._dom.setText('logActiveFilter', this._activeFilterLabel(query));

      const logEl = this._dom.byId('log');
      if (!filtered.length) {
        logEl.replaceChildren(this._buildEmptyHint());
        return;
      }
      const frag = document.createDocumentFragment();
      for (const item of filtered) {
        frag.appendChild(this._buildLogRow(item.line, item.idx, visible.length));
      }
      logEl.replaceChildren(frag);
      if (this._dom.byId('chkAutoScroll').checked) this._scrollToBottom();
    }

    _filterLines(visible, query) {
      const result = [];
      for (let i = 0; i < visible.length; i++) {
        const line = visible[i];
        if (!this._matchesFilter(line, query)) continue;
        result.push({ line, idx: i });
      }
      return result;
    }

    _matchesFilter(line, query) {
      const lvl = LogsView.classifyLine(line);
      if (this._levelFilter !== 'todos' && lvl !== this._levelFilter) return false;
      if (query && !line.toLowerCase().includes(query)) return false;
      return true;
    }

    _activeFilterLabel(query) {
      if (this._levelFilter !== 'todos') return this._levelFilter.toUpperCase();
      return query ? `"${query}"` : 'Nenhum';
    }

    _buildEmptyHint() {
      const empty = document.createElement('div');
      empty.className = 'hint';
      empty.textContent = 'Nenhum evento nesta visualização.';
      return empty;
    }

    _buildLogRow(line, index, total) {
      const parsed = this._parseParts(line, index, total);
      const row = document.createElement('div');
      row.className = 'log-entry';
      row.append(
        this._makeSpan('log-time', parsed.timeTxt),
        this._makeSpan(`log-lvl${LEVEL_CLASS[parsed.lvl] || ''}`, LEVEL_LABEL[parsed.lvl] || 'INFO'),
        this._makeSpan('log-tag', parsed.tag),
        this._makeSpan('log-msg', parsed.msg)
      );
      return row;
    }

    _makeSpan(className, text) {
      const el = document.createElement('span');
      el.className = className;
      el.textContent = text;
      return el;
    }

    _parseParts(line, index, total) {
      const match = String(line).match(/^\[([^\]]+)\]\s*(.*)$/);
      const rawTime = match ? match[1] : '';
      const body = match ? match[2] : String(line);
      const tagMatch = body.match(/^\[([A-Z0-9_-]+)\]\s*(.*)$/i);
      const tag = tagMatch ? tagMatch[1].toUpperCase() : LogsView.inferTag(body);
      const msg = tagMatch ? tagMatch[2] : body;
      return {
        timeTxt: this._formatTimestamp(rawTime, index, total),
        lvl: LogsView.classifyLine(line),
        tag,
        msg: msg || line,
      };
    }

    _formatTimestamp(rawTime, index, total) {
      if (this._relativeTime) {
        const relSec = Math.min(59, Math.max(0, total - 1 - index));
        return `[-00:${String(relSec).padStart(2, '0')}s]`;
      }
      if (rawTime) return `[${rawTime}]`;
      return `[${new Date().toLocaleTimeString('pt-BR')}]`;
    }

    static inferTag(text) {
      if (/winfsp|rclone|vfs/i.test(text)) return 'VFS';
      if (/mtproto|telegram|dc/i.test(text)) return 'MTPROTO';
      if (/dpapi|vault|cofre|aes|scrypt|chave/i.test(text)) return 'CRYPTO';
      return 'SYSTEM';
    }

    static classifyLine(line) {
      if (/\[ERRO\]|\[ERR\]|erro|fail/i.test(line)) return 'erro';
      if (/\[WARN\]|aviso|warn/i.test(line)) return 'warn';
      if (/\[OK\]|montad|sucesso|verificad|conclu[ií]d|desbloquead/i.test(line)) return 'ok';
      return 'info';
    }
  }

  UI.LogsView = LogsView;
})(window);
