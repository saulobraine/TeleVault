# Plano Técnico — Detecção e Remoção de Arquivos Corrompidos / Não Usáveis

> **Objetivo:** impedir o acúmulo de arquivos inutilizáveis no índice (`indice.json`) e de mensagens órfãs no canal do Telegram, sem risco de apagar arquivos válidos por falhas transitórias de rede ou cofre bloqueado.

---

## 1. Critérios de classificação (o que é "não usável")

Um arquivo só é marcado como **elegível para remoção** quando falha de forma determinística (zero falsos positivos):

| Condição detectada | Elegível para remoção? | Motivo |
| :--- | :--- | :--- |
| `fileId` ou `wrappedKey` ausente com `size > 0` | **Sim** | Sem chave/ID não há como decifrar os blocos. |
| `unwrapFileKey()` falha com `masterKey` válida (`keyCheck` OK) | **Sim** | Envelope corrompido ou incompatível com o cofre. |
| `part.encSize !== encryptedSizeForPlain(part.size)` | **Sim** | Tamanho cifrado inconsistente; falha na decifragem. |
| `part.msgId` inválido ou ausente no Telegram (`messagesExist === false`) | **Sim** | Parte removida do canal; arquivo incompleto. |
| Falha de tag AES-256-GCM confirmada na leitura de bloco | **Sim** (após revalidação) | Conteúdo adulterado/corrompido no armazenamento. |
| Erro de rede (`TIMEOUT`, `FLOOD_WAIT`, desconectado) | **Não** | Falha transitória; não indica corrupção. |
| Cofre bloqueado (`masterKey === null`) | **Não** | Impossível validar `wrappedKey` sem a chave. |

---

## 2. Fluxo de operação (2 etapas)

### Etapa A — Diagnóstico e marcação (`IntegrityChecker`)
1. Estender `IntegrityResult` em `apps/desktop/src/engine/integrity-checker.ts` para incluir:
   - `corruptedPaths: string[]` (lista deduplicada de caminhos com falha determinística).
   - `transientErrors: number` (falhas de rede/timeout separadas dos erros reais).
2. Durante `GET` (`src/webdav/download.ts`), se ocorrer erro de autenticação GCM (`Unsupported state or unable to authenticate data`), registrar o caminho em uma lista de suspeitos no `Engine` e notificar a UI para sugerir verificação.

### Etapa B — Remoção segura (`Engine.purgeCorruptedFiles`)
1. **Snapshot pré-remoção:** gravar cópia de segurança `indice.json.bak-pre-purge-<timestamp>` em `dataDir` antes de mutar o índice.
2. **Remoção do índice:** para cada caminho confirmado em `corruptedPaths`, chamar `index.rm(path)` e coletar os `IndexPart[]` que restarem.
3. **Limpeza no Telegram:** chamar `deleteOrphanParts(tg, index, log, collectedParts)` para apagar do canal eventuais partes sobreviventes que não são mais referenciadas por nenhum outro arquivo (respeitando `dono` em pastas compartilhadas).
4. **Persistência e auditoria:**
   - Salvar `indice.json` (`index.saveNow()`).
   - Disparar `backupNow()` para atualizar o índice remoto `TVLT1`.
   - Registrar evento `CORRUPTED_FILES_PURGED` na auditoria (`TVAUDIT1`) com contagem e lista de caminhos removidos.

---

## 3. Interface do usuário (Aba Auditoria / Integridade)

1. Exibir o card de resultado da verificação de integridade com a lista dos arquivos não usáveis e o motivo de cada um.
2. Exibir botão **"Remover arquivos corrompidos (N)"** (habilitado apenas quando `corruptedPaths.length > 0` e cofre desbloqueado).
3. Ao clicar, abrir confirmação listando os arquivos que serão removidos do índice e do canal.
4. *(Opcional em Opções, desligado por padrão)*: toggle **"Limpar automaticamente arquivos corrompidos após verificação completa"**, que só executa o `purgeCorruptedFiles` quando `verificarRemoto === true`, `transientErrors === 0` e o cofre está desbloqueado.

---

## 4. Testes planejados (`QA & Testes - Vektor`)

1. `IntegrityChecker` classifica corretamente falhas determinísticas (`corruptedPaths`) vs erros transitórios de rede (`transientErrors`).
2. `Engine.purgeCorruptedFiles`:
   - Cria backup `indice.json.bak-pre-purge-*`.
   - Remove apenas os nós corrompidos e preserva arquivos saudáveis.
   - Chama `deleteOrphanParts` apenas para partes não compartilhadas por outros nós.
   - Registra evento `CORRUPTED_FILES_PURGED` na auditoria.
3. UI desabilita o botão com cofre bloqueado ou `corruptedPaths` vazio.
