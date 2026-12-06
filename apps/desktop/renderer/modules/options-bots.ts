// TypeScript (Browser), renderer/modules/options-bots.ts, TeleVault Renderer
namespace TeleVaultUI {
  export interface BotRepeaterRowState {
    id: string;
    name: string;
    token: string;
    tokenMasked: string;
    hasToken: boolean;
  }

  export function createEmptyBotRow(existingCount: number): BotRepeaterRowState {
    const seq = existingCount + 1;
    return {
      id: `bot-${Date.now().toString(36)}-${seq}`,
      name: `Bot ${seq}`,
      token: '',
      tokenMasked: '',
      hasToken: false,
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
      }));
    }
    if (Array.isArray(maskedFallback) && maskedFallback.length > 0) {
      return maskedFallback.map((masked, idx) => ({
        id: `bot-${idx + 1}`,
        name: `Bot ${idx + 1}`,
        token: '',
        tokenMasked: masked,
        hasToken: true,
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
      ? bots.map((b) => `${b.name} (${b.tokenMasked})`)
      : (Array.isArray(masked) ? masked : []);
    dom.setText('optBotTokensBadge', safeCount === 1 ? '1 bot' : `${safeCount} bots`);
    dom.setText('optBotTokensStatus', safeCount === 0 ? 'Nenhum bot configurado' : `${safeCount} configurado(s): ${list.join(', ')}`);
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

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'sec bot-remove-btn';
      removeBtn.textContent = 'Remover';
      removeBtn.setAttribute('aria-label', `Remover bot ${row.name || index + 1}`);
      removeBtn.addEventListener('click', () => onRemove(index));

      wrap.append(nameInp, tokenInp, removeBtn);
      frag.appendChild(wrap);
    });
    host.replaceChildren(frag);
  }
}
