# Plano — Espelho / Backup NAS (`MirrorManager`)

Plano de implementação em 3 fases para espelhamento e restauração entre o cofre TeleVault (Telegram) e um diretório local ou compartilhamento NAS montado no Windows.

---

## Visão Geral da Arquitetura

- **Novo módulo:** `src/mirror.js` contendo a classe `MirrorManager`.
- **Modos de operação:**
  - `espelho-aditivo`: copia arquivos novos ou modificados da origem para o destino sem remover arquivos extras no destino.
  - `espelho-exato`: mantém o destino idêntico à origem, removendo do destino itens que não existem mais na origem.
  - `restaurar-local`: restaura arquivos do cofre TeleVault (decifrados em streaming) para uma pasta local ou NAS, validando integridade bloco a bloco.

---

## Fase 1 — Núcleo `src/mirror.js` (`MirrorManager`)

1. **Modelo de configuração e estado:**
   - Persistência da configuração do espelho em `config.mirror` (`enabled`, `targetDir`, `mode`, `intervalMinutes`, `lastRunAt`, `lastStatus`).
   - Controle de execução serializada (evitar ciclos concorrentes) e cancelamento seguro quando o cofre for bloqueado (`_vaultEpoch`) ou desmontado.
2. **Varredura e planejamento (`plan`):**
   - Comparação determinística entre a árvore do `IndexStore` e o sistema de arquivos local/NAS (`size`, `mtime` e presença de `fileId`).
   - Geração de lista de ações (`copy-to-remote`, `copy-to-local`, `mkdir`, `delete-local`, `delete-remote`) conforme o modo selecionado (`espelho-aditivo`, `espelho-exato`, `restaurar-local`).
3. **Execução com criptografia em streaming:**
   - Upload NAS → TeleVault reutilizando `ChunkEncryptor` / `createBlockEncryptStream` e `wrapFileKey` com a `masterKey` ativa.
   - Download TeleVault → NAS (`restaurar-local`) reutilizando `TelegramStorage.readRange` com `cryptoCtx` e escrita atômica via arquivo temporário + `rename`.

---

## Fase 2 — Integração com `Engine`, `IndexStore` e `TelegramStorage`

1. **`Engine` (`src/engine.js`):**
   - Instanciar `this.mirror = new MirrorManager(this)` no construtor.
   - Integrar agendamento periódico em `_iniciarTimers()` / `_pararTimers()` (somente com cofre desbloqueado e `status === 'conectado' | 'montado'`).
   - Interromper imediatamente execuções ativas em `vaultBloquear()`, `shutdown()` e `logout()`.
   - Expor resumo de status do espelho em `engine.state().mirror`.
2. **`IndexStore` (`src/index-store.js`):**
   - Registrar metadados auxiliares de sincronização em `index.meta.mirror` (sem armazenar segredos ou chaves em texto claro) e disparar `changed()` após lotes concluídos.
3. **`TelegramStorage` (`src/telegram.js`):**
   - Reaproveitar `uploadFile`, `deleteMessages` e `readRange` respeitando controle de concorrência para não saturar o canal nem degradar operações interativas do WebDAV.

---

## Fase 3 — IPC (`main.js` / `preload.js`) e Interface (`renderer/`)

1. **IPC em `main.js` e `preload.js`:**
   - Canais `mirrorConfigurar`, `mirrorSelecionarPasta` (via `dialog.showOpenDialog({ properties: ['openDirectory'] })`), `mirrorExecutarAgora`, `mirrorCancelar` e `mirrorStatus`.
   - Validação de origem IPC via `wrap(...)` e bloqueio de execução caso o cofre não esteja desbloqueado.
2. **Interface em `renderer/`:**
   - Seção dedicada na aba de opções/sincronização para seleção de pasta NAS/local, escolha do modo (`espelho-aditivo`, `espelho-exato`, `restaurar-local`), intervalo automático, progresso em tempo real e botão de execução/cancelamento manual.
3. **Testes:**
   - Cobertura em `tests/` validando os três modos, preservação de envelopes cifrados e abortamento seguro ao bloquear o cofre durante o espelhamento.
