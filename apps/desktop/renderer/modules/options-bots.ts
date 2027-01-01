// TypeScript (Browser), renderer/modules/options-bots.ts, TeleVault Renderer
namespace TeleVaultUI {
  export interface BotRepeaterRowState {
    id: string;
    name: string;
    token: string;
    tokenMasked: string;
    hasToken: boolean;
    enabled: boolean;
    disabledReason?: string;
    disabledSource?: 'manual' | 'automatic';
    healthStatus?: 'healthy' | 'limited' | 'validating' | 'unavailable' | 'invalid' | 'disabled';
    rateLimitedUntil?: number;
    inFlight?: number;
    floods?: number;
  }

  export function createEmptyBotRow(existingCount: number): BotRepeaterRowState {
    const seq = existingCount + 1;
    return {
      id: `bot-${Date.now().toString(36)}-${seq}`,
      name: `Bot ${seq}`,
      token: '',
      tokenMasked: '',
      hasToken: false,
      enabled: true,
      healthStatus: 'healthy',
      inFlight: 0,
      floods: 0,
    };
  }

  export function hydrateBotRepeaterRows(
    bots: MaskedBotEntry[] | undefined,
    maskedFallback: string[] | undefined,
  ): BotRepeaterRowState[] {
    if (Array.isArray(bots) && bots.length > 0) {
      return bots.map((b, idx) => ({
        id: b.id || `bot-${idx + 1}`,
        name: b.name || `Bot ${idx + 1}`,
        token: '',
        tokenMasked: b.tokenMasked || '',
        hasToken: b.hasToken !== false,
        enabled: b.enabled !== false,
        disabledReason: b.disabledReason,
        disabledSource: b.disabledSource,
        healthStatus: b.healthStatus,
        rateLimitedUntil: b.rateLimitedUntil,
        inFlight: b.inFlight ?? 0,
        floods: b.floods ?? 0,
      }));
    }
    if (Array.isArray(maskedFallback) && maskedFallback.length > 0) {
      return maskedFallback.map((masked, idx) => ({
        id: `bot-${idx + 1}`,
        name: `Bot ${idx + 1}`,
        token: '',
        tokenMasked: masked,
        hasToken: true,
        enabled: true,
        healthStatus: 'healthy',
        inFlight: 0,
        floods: 0,
      }));
    }
    return [];
  }

  export function applyBotRepeaterSummary(
    dom: DomHelper,
    count: number | undefined,
    masked: string[] | undefined,
    bots: MaskedBotEntry[] | undefined,
  ): void {
    const safeCount = Math.max(0, Number(count) || (Array.isArray(bots) ? bots.length : 0));
    const list = Array.isArray(bots) && bots.length > 0
      ? bots.map((b) => {
        const limitedUntil = b.rateLimitedUntil ? ` até ${new Date(b.rateLimitedUntil).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}` : '';
        const state = b.enabled === false
          ? (b.disabledSource === 'automatic' ? 'desativado automaticamente' : 'desativado manualmente')
          : b.healthStatus === 'limited' ? `limitado${limitedUntil}`
            : b.healthStatus === 'validating' ? 'validando'
              : b.healthStatus === 'unavailable' ? 'indisponível'
                : b.healthStatus === 'invalid' ? 'inválido' : 'saudável';
        const activity = (b.inFlight ?? 0) > 0 ? `; ${b.inFlight} transferência(s)` : '';
        const reason = b.disabledReason ? `: ${b.disabledReason}` : '';
        return `${b.name} (${b.tokenMasked}) — ${state}${activity}${reason}`;
      })
      : (Array.isArray(masked) ? masked : []);
    const enabledCount = Array.isArray(bots) ? bots.filter((bot) => bot.enabled !== false).length : safeCount;
    const limitedCount = Array.isArray(bots) ? bots.filter((bot) => bot.healthStatus === 'limited').length : 0;
    const unavailableCount = Array.isArray(bots) ? bots.filter((bot) => bot.healthStatus === 'unavailable' || bot.healthStatus === 'invalid').length : 0;
    const inFlightCount = Array.isArray(bots) ? bots.reduce((sum, bot) => sum + (Number(bot.inFlight) || 0), 0) : 0;
    dom.setText('optBotTokensBadge', safeCount === 1 ? '1 bot' : `${safeCount} bots`);
    dom.setText('optBotTokensStatus', safeCount === 0
      ? 'Nenhum bot configurado'
      : `${safeCount} configurado(s), ${enabledCount} habilitado(s), ${limitedCount} limitado(s), ${unavailableCount} com problema(s), ${inFlightCount} transferência(s) em andamento: ${list.join(', ')}`);
  }

  export function renderBotRepeaterList(
    dom: DomHelper,
    rows: BotRepeaterRowState[],
    onRemove: (index: number) => void,
  ): void {
    const host = dom.byId('optBotRepeaterList');
    if (!host) return;
    if (rows.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'hint bot-repeater-empty';
      empty.textContent = 'Nenhum bot adicionado. Clique em "+ Adicionar Bot" para acelerar envios.';
      host.replaceChildren(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    rows.forEach((row, index) => {
      const wrap = document.createElement('div');
      wrap.className = 'bot-repeater-row';
      wrap.dataset.botId = row.id;

      const nameInp = document.createElement('input');
      nameInp.type = 'text';
      nameInp.className = 'bot-name-input';
      nameInp.value = row.name;
      nameInp.placeholder = `Bot ${index + 1}`;
      nameInp.setAttribute('aria-label', `Nome do bot ${index + 1}`);
      nameInp.addEventListener('input', () => { row.name = nameInp.value; });

      const tokenInp = document.createElement('input');
      tokenInp.type = 'password';
      tokenInp.className = 'bot-token-input mono-val';
      tokenInp.value = row.token;
      tokenInp.placeholder = row.hasToken
        ? `Salvo (${row.tokenMasked || '****'}) — deixe vazio para manter`
        : '123456789:ABC...';
      tokenInp.setAttribute('aria-label', `Token do bot ${index + 1}`);
      tokenInp.addEventListener('input', () => { row.token = tokenInp.value; });

      const enabledLabel = document.createElement('label');
      enabledLabel.className = 'bot-enabled-control';
      const enabledInp = document.createElement('input');
      enabledInp.type = 'checkbox';
      enabledInp.checked = row.enabled;
      enabledInp.setAttribute('aria-label', `${row.enabled ? 'Desativar' : 'Ativar'} ${row.name || `bot ${index + 1}`}`);
      const enabledText = document.createElement('span');
      enabledText.textContent = row.enabled ? 'Conta ativa' : 'Conta desativada';
      const healthText = document.createElement('span');
      healthText.className = 'bot-health-status';
      healthText.textContent = row.enabled
        ? (row.healthStatus === 'limited' ? 'Limitada' : row.healthStatus === 'validating' ? 'Validando' : row.healthStatus === 'unavailable' ? 'Indisponível' : row.healthStatus === 'invalid' ? 'Inválida' : 'Saudável')
        : ((row.inFlight ?? 0) > 0 ? `Migrando ${row.inFlight} transferência(s)` : row.disabledSource === 'automatic' ? 'Inválida' : 'Desativada');
      healthText.title = (row.inFlight ?? 0) > 0 && !row.enabled
        ? 'As operações em andamento serão migradas para outra conta saudável.'
        : (row.disabledReason || '');
      enabledInp.addEventListener('change', () => {
        row.enabled = enabledInp.checked;
        row.healthStatus = row.enabled ? 'validating' : 'disabled';
        row.disabledSource = row.enabled ? undefined : 'manual';
        row.disabledReason = row.enabled ? undefined : 'Desativada manualmente';
        enabledInp.setAttribute('aria-label', `${row.enabled ? 'Desativar' : 'Ativar'} ${row.name || `bot ${index + 1}`}`);
        enabledText.textContent = row.enabled ? 'Conta ativa' : 'Conta desativada';
        healthText.textContent = row.enabled
          ? 'Aguardando validação'
          : ((row.inFlight ?? 0) > 0 ? `Migrando ${row.inFlight} transferência(s)` : 'Desativada');
        healthText.title = !row.enabled && (row.inFlight ?? 0) > 0
          ? 'As operações em andamento serão migradas para outra conta saudável.'
          : (row.disabledReason || '');
      });
      enabledLabel.append(enabledInp, enabledText, healthText);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'sec bot-remove-btn';
      removeBtn.textContent = 'Remover';
      removeBtn.setAttribute('aria-label', `Remover bot ${row.name || index + 1}`);
      removeBtn.addEventListener('click', () => onRemove(index));

      wrap.append(nameInp, tokenInp, enabledLabel, removeBtn);
      frag.appendChild(wrap);
    });
    host.replaceChildren(frag);
  }
}
