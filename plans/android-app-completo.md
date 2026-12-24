# Plano — App Android completo (paridade funcional com o desktop)

> **Objetivo:** o app Android deve funcionar de verdade e ter as mesmas
> funcionalidades do app desktop, com **sincronização real** como requisito
> crucial (cofre cripto + TDLib + índice + transfers + SAF).
>
> **Escopo:** somente `apps/android` (este andar é Android; o flake de
> `apps/desktop` está no issue #231 e não é tratado aqui).
>
> **Status:** em execução. Marcar `[x]` a cada item concluído e validado, e
> commitar as etapas importantes (Conventional Commits via GitOps).

---

## 0. Baseline já entregue (referência)

- [x] UI pixel-perfect das 9 telas (matriz Stitch) — PR #228 mergeado
- [x] Deep links `televault://` fiados (C6) + rotas `drive/folder/{path}` e
      `preview/{msgId}?part&name`
- [x] Hardening do review (SafeName/path traversal, drawer, move/undo, a11y)
- [x] Android CI (`.github/workflows/android.yml`) — PR #232 mergeado
- [x] 121 testes unitários verdes, `assembleDebug` OK
- [x] **Fase 1 (fluxo real TDLib + credenciais)** — itens 1.1–1.7 concluídos; 1.8 (aparelho com credenciais reais) depende do usuário. **PR #234 mergeado em `develop` (merge commit `1e230dc`, HEAD `676934b`)** com gate de QA completo: Vektor PASS (155 testes, 0 falhas, 35 classes), Sentinel E2E PASS no emulador, Watchtower OK após o M1, Verdict **APROVADO COM RESSALVAS** (0 P0/P1; ressalva 1.8 = credenciais do usuário; P2 = `.kotlin` no gitignore e `Channel BUFFERED`)

Fontes de verdade:
`docs/PLANO-APP-ANDROID-ATUALIZADO.md`, `docs/implementacao-ui-android.md`,
`docs/android-telegram-credentials.md`, `apps/desktop/src` (comportamento de
referência), `apps/android/app/src/main/java` (código atual).

---

## Fase 1 — Login/Sessão Telegram real (TDLib)

**Depende de:** credenciais `TELEGRAM_API_ID/HASH` do usuário.
**Critério de saída:** login real por telefone/código/2FA (e QR) no aparelho,
sessão persistida, logout funcional, modo demo intacto sem credenciais.

- [x] 1.1 Injeção de credenciais no Gradle: `local.properties` → fallback
      env/`-P` → `BuildConfig` (sem credenciais = 0/"" e modo demo)
- [x] 1.2 `local.properties.example` + `docs/android-telegram-credentials.md`
      documentando como configurar (sem commitar segredos)
- [x] 1.3 `TDLibTelegramPort` real: init do client, `setTdlibParameters`,
      carga do `.so` nativo, tratamento de erros
- [x] 1.4 Fluxo `sendCode` → `signIn` (código) → 2FA (`checkPassword`)
      → `me` resolvido; estados TDLib mapeados na UI
- [x] 1.5 Login por QR real (TDLib `requestQrCodeAuthentication`)
- [x] 1.6 Sessão persistida entre aberturas + logout + troca de conta
- [x] 1.7 Testes unitários: seleção real/demo, escape de credenciais,
      mapeamento de estados de auth
- [ ] 1.8 Validação em aparelho com credenciais reais (passo do usuário)

## Fase 2 — Vault real (cofre cripto)

**Critério de saída:** cofre local real com os mesmos vetores do desktop;
chave mestra só em memória; export/import TVKEY1 compatível.

> **Gate de QA fechado no head `0452185`:** Vektor PASS (248 testes / 52
> classes / 0 falhas), Sentinel E2E PASS no emulador-5554 (prints em
> `apps/android/prints/fase2/`, os 2 P1 de biometria e import TVKEY1
> corrigidos), Watchtower aprovado e Verdict **APROVADO COM RESSALVAS**
> (0 P0/P1). Mergeado em `develop` via PR #240.

- [x] 2.1 Unlock real (scrypt N=32768 + AES-GCM) contra índice `TVLT1`
      (chave errada rejeita; certa abre sessão só em memória) — `Vault.unlock`
      confere keyCheck; `VaultSession` mantém a master key só em RAM;
      `VaultViewModel.initialState()` = Locked quando há vault no disco.
      Evidência: `VaultPhase2Test` (2.1×2), `VaultViewModelRealTest` (2.1).
- [x] 2.2 Exportar/importar chave mestra `TVKEY1` compatível com o desktop
      (arquivo gerado no Windows importa no Android e vice-versa) —
      `VaultKeyExporter` (port de `src/crypto/key-exporter.ts`: envelope
      plain/cifrado, AAD `televault:keyexport:v1`, kdf scrypt); sessão
      exporta/importa e adota o vault. Evidência: `VaultKeyExporterTest` (6),
      `VaultPhase2Test` (2.2), `VaultViewModelRealTest` (2.2).
- [x] 2.3 Trocar senha real (atual/nova/confirmar + força) —
      `VaultSession.changePassword`: confere senha atual, deriva nova chave
      com salt novo, re-embrulha todas as fileKeys, grava novo vaultMeta com
      rollback; VM valida força/confirmação. Evidência: `VaultPhase2Test` (2.3×2),
      `VaultViewModelRealTest` (2.3), `VaultChangePasswordTest` (demo intacto).
- [x] 2.4 Bloquear cofre / sessão (trava chaves; acesso exige desbloqueio) —
      `VaultViewModel.lock()` → `VaultSessionRegistry.lockAndClear()` (zera
      chave em RAM + solta SyncLocks); estado inicial volta a Locked e exige
      senha. Evidência: `VaultViewModelRealTest` (2.4).
- [x] 2.5 Biometria (`BiometricPrompt`) como gate local, nunca substituindo
      a senha; auto-lock por inatividade (tempo configurável) — prompt na
      `VaultScreen` (MainActivity → FragmentActivity) desbloqueia via chave
      lembrada validada contra keyCheck; `AutoLockPolicy` + timer na tela
      usando `autoLock/autoLockMinutes` dos Ajustes; `onUserActivity()` no
      toque. Evidência: `AutoLockPolicyTest`, `VaultPhase2Test` (2.5),
      `VaultReview2Test` (auto-lock entre telas e revalidação do desbloqueio)
      e Sentinel E2E PASS no emulador (chave lembrada gravada no unlock por
      senha, em chave não ancorada em auth, e falha visível na UI).
- [x] 2.6 Remover cofre: apaga índice local + sessão com confirmação
      (remoto intacto até sync) — `VaultSession.removeLocalVault()` apaga
      `indice.json` + `parts/` e zera a chave; VM volta a NoVault.
      Evidência: `VaultPhase2Test` (2.6), `VaultViewModelRealTest` (2.6).
- [x] 2.7 Segredos sensíveis em Android Keystore (sem plaintext em disco) —
      `AndroidKeystoreSecretStore` (AES-256-GCM, chave não exportável no
      AndroidKeyStore, blob cifrado iv||ct||tag); índice e export nunca
      contêm a master key. Evidência: `VaultPhase2Test` (2.7).
- [x] 2.8 Testes de regressão de cripto/índice (vetores do desktop) —
      `InteropTest` (vetores desktop: scrypt, blocos, envelopes) +
      `VaultKeyExporterTest` (envelope TVKEY1 no shape do desktop) +
      `VaultPhase2Test`; suíte completa `:app:testDebugUnitTest` 248 testes /
      52 classes / 0 falhas; `:app:assembleDebug` OK; `VaultReview2Test`
      cobre auto-lock entre telas, revalidação biométrica e import por seletor.

## Fase 3 — Sincronização real (REQUISITO CRUCIAL)

**Critério de saída:** "Sincronizar agora" percorre canais reais, detecta
mídias faltantes, baixa/decifra e atualiza o índice; progresso real 0–100%;
agendamento automático via WorkManager conforme Ajustes.

- [x] 3.1 Sync engine real: canais monitorados, listagem remota via
      `TelegramPort` (`scanMedia` no TDLib via `getChatHistory`), detecção de
      mídias faltantes pelo `partTag`, gravação no índice TVLT1 com rollback em
      falha. Evidência: `com.televault.sync.SyncEngineTest` (4 testes).
- [x] 3.2 Progresso real do job (anel 0–100%, eventos/erros), pausar/retomar/cancelar
      — `SyncEngine` emite 0..100 monotônico; `SyncRunControl` +
      `SyncViewModel.pauseOrResume/cancelSync`; UI com botão Cancelar.
      Evidência: `SyncRunControlTest`, `SyncViewModelRealTest`.
- [x] 3.3 `FolderChannelManager` + `FolderCycleWorker`: canal automático ao
      criar pasta, pastas vinculadas listadas (`FolderChannelManager.ensureChannel`
      chamado pelo `DriveViewModel.createFolder`; ciclo de faltantes por pasta).
      Evidência: `FolderChannelManagerTest`, `DriveFolderChannelTest`.
- [x] 3.4 `WorkManager`: sync automático, intervalo (mín. 15 min), só Wi-Fi,
      segundo plano com foreground service/notificação e config refletida dos
      Ajustes (`SyncScheduler`/`SyncWorker`/`FolderCycleWorker`, `SyncPrefs`
      clamp 15 min, `UNMETERED` quando só Wi-Fi, `ForegroundInfo`).
      Evidência: `SyncWorkSpecTest`. (isenção de bateria: passo do usuário)
- [x] 3.5 Persistir última sincronização / espaço remoto e refletir na UI
      — `SyncStateStore` (`sync-state.json`) + `SyncViewModel.refreshFromIndex`.
      Evidência: `SyncStateStoreTest`, `SyncViewModelRealTest`.
- [x] 3.6 Índice real como fonte única (Drive/SAF/Preview/Transfers/Audit)
      — `DemoData` fora do caminho real: Drive (árvore/mover leem `rootFolders`
      do índice), Preview (nó real do índice; `DemoData` só sem sessão),
      Transfers (fila real começa vazia), Audit já lia do índice.
      Evidência: suíte 186 testes + `assembleDebug`.
- [x] 3.7 Conflitos de sync (download sob demanda, cache LRU, reconexão)
      — `PartCache` LRU com teto em bytes, `MediaFetcher` (cache→port),
      reconexão `port.connect()` antes de escanear. Evidência: `PartCacheTest`.
- [x] 3.8 Testes unitários (engine com fakes + TDD) e validação em aparelho
      — Vektor PASS: `:app:testDebugUnitTest` 215 testes / 47 classes / 0 falhas
      e `:app:assembleDebug` OK no head `34e12da`; Sentinel E2E PASS no
      emulador-5554 em modo demo (sync na UI, pausar/retomar/cancelar,
      agendamento refletido nos Ajustes, canais de pasta, persistência da
      última sync, Drive lendo o índice — sem crash). Gate completo: Watchtower
      aprovado e Verdict **APROVADO COM RESSALVAS** (0 P0/P1). Ressalva: os
      casos S5/S7 dependem de conta real do Telegram (credenciais do usuário).
      Mergeado em `develop` via PR #239.

## Fase 4 — Transferências reais (upload/download)

**Critério de saída:** envio/download reais com progresso/velocidade/ETA,
partes dentro do teto, pausar/retomar/cancelar/repetir, sem perda de dados.

- [ ] 4.1 Upload pipeline real: streaming em partes, teto de partes,
      retomada de upload parcial, concorrência configurável
- [ ] 4.2 Download pipeline real: `RangeReader` por blocos + decrypt,
      concorrência configurável
- [ ] 4.3 Fila persistente + foreground service; sobrevive a reinício
- [ ] 4.4 Ações da fila: pausar/retomar/cancelar/repetir + swipe com undo
- [ ] 4.5 Métricas reais (velocidade/ETA/%) no anel 48dp e linha mono
- [ ] 4.6 Limpar concluídos / histórico
- [ ] 4.7 Testes com fakes (`TransferExecutor`/`TransferQueue`) + device

## Fase 5 — Drive real + Drive virtual SAF (DocumentsProvider)

**Critério de saída:** "TeleVault" aparece no app Arquivos (SAF), abre
arquivos do cofre em apps externos e permite escrita (criar/renomear/mover/
apagar/enviar), espelhando o T: do desktop.

- [ ] 5.1 Drive real ligado ao índice: nova pasta, renomear, mover (anti-ciclo),
      apagar, baixar, compartilhar, copiar link
- [ ] 5.2 SAF write: `createDocument`, `deleteDocument`, `renameDocument`,
      `moveDocument`; abrir/salvar de apps externos
- [ ] 5.3 Cache de leitura SAF com teto (LRU) e invalidação
- [ ] 5.4 Miniaturas no provider (FLAG_SUPPORTS_THUMBNAIL real)
- [ ] 5.5 Validação no emulador/app Arquivos: listar, abrir, salvar de volta
- [ ] 5.6 Testes do provider (documentId, permissões, cofre bloqueado)

## Fase 6 — Preview real (streaming)

**Critério de saída:** imagem/vídeo/PDF/áudio reais com seek/paginação sem
baixar o arquivo inteiro; cache dentro do teto configurado.

- [ ] 6.1 `RangeReader` + decrypt por bloco (sem download completo)
- [ ] 6.2 ExoPlayer com DataSource custom (range/seek)
- [ ] 6.3 `PdfRenderer` paginado real (contador = páginas reais)
- [ ] 6.4 `ThumbnailProvider`/`PreviewCache` limitado ao teto de GB dos Ajustes
- [ ] 6.5 Pinch/pan/duplo-toque + prova gestual documentada
- [ ] 6.6 Share/download reais fora do app (`FileProvider`/SAF)
- [ ] 6.7 Teardown/release de players/bitmaps; limites de memória

## Fase 7 — Ajustes, Auditoria e Logs reais

**Critério de saída:** todas as opções dos Ajustes persistidas e aplicadas;
auditoria/ logs reais equivalentes ao desktop.

- [ ] 7.1 Persistência de todos os Ajustes (DataStore/SharedPreferences)
- [ ] 7.2 Tamanho de parte (seletor desktop) ligado ao uplink real
- [ ] 7.3 Conexão dedicada para mídia + miniaturas/pré-carregar previews
- [ ] 7.4 Auto-sync/intervalo/só Wi-Fi/background refletidos no WorkManager
- [ ] 7.5 Auditoria real: cadeia `TVAUDIT1` HMAC + Merkle, verificar cadeia,
      filtros por categoria/período, copiar JSON
- [ ] 7.6 Logs reais: ring buffer 2000, níveis, pausar/copiar/limpar/buscar/exportar
- [ ] 7.7 Diagnóstico: versão/build/backend/cripto reais; limpar cache
- [ ] 7.8 Sobre: licenças/privacidade/reportar bug/ver logs

## Fase 8 — Qualidade, CI e entrega contínua

**Critério de saída:** paridade validada em aparelho, CI gerando APK e
testes, release assinado opcional, documentação atualizada.

- [ ] 8.1 Suíte unitária cobrindo os fluxos novos (meta: manter 0 falhas)
- [ ] 8.2 Instrumentation/E2E no emulador (smoke das 9 telas + fluxos reais)
- [ ] 8.3 CI: build + testes + artifact (feito) → release assinado via secrets
      `KEYSTORE_*` em dispatch manual / tag
- [ ] 8.4 Matriz de paridade Desktop × Android atualizada com evidências
      (`apps/android/prints/`, relatórios)
- [ ] 8.5 Documentação atualizada (README Android, credenciais, plano, docs)
- [ ] 8.6 Commits/PRs por etapa (Conventional Commits com o porquê)

---

## Matriz de paridade Desktop × Android (resumo)

| Funcionalidade desktop | Fase Android | Estado |
|---|---|---|
| Cofre cripto (scrypt/AES-GCM, TVKEY1) | 2 | demo → real |
| Login Telegram (telefone/código/2FA/QR) | 1 | em andamento |
| Drive com índice TVLT1 remoto | 3/5 | demo → real |
| Unidade virtual (T: / SAF) | 5 | read-only → read/write |
| Sync bidirecional + canais de pasta | 3 | ausente → real |
| Transfers com progresso e retomada | 4 | demo → real |
| Preview com streaming/range | 6 | asset demo → real |
| Auditoria HMAC + Merkle | 7 | demo → real |
| Logs ao vivo (ring buffer) | 7 | demo → real |
| Ajustes (cache, concorrência, parte, auto-sync, etc.) | 7 | parcial → persistido |
| Deep links `televault://` | — | [x] feito |
| CI gerando APK | 8 | [x] feito |

## Regras do plano

1. Uma fase por vez na frente de implementação; itens independentes podem
   rodar em paralelo entre terminais.
2. Cada item concluído exige evidência (teste, print ou build) registrada no
   relatório do terminal.
3. Etapas importantes (fases/itens relevantes) são commitadas via GitOps com
   Conventional Commits explicando o porquê.
4. Sem credenciais reais do Telegram, os itens que dependem de conta ficam
   marcados como bloqueados por passo do usuário — o restante segue em modo
   demo/fakes.
5. Este plano é atualizado (checkbox) a cada ciclo do loop de 2 min.

## Regra de qualidade — aprovação obrigatória de QA

Nenhuma mudança é mergeada sem **aprovação explícita de QA** registrada no ciclo:

1. **QA & Testes (Vektor):** valida build + suíte unitária (contagem, 0 falhas, lacunas).
2. **QA E2E (Sentinel):** valida no emulador/aparelho quando houver UI, navegação,
   permissões, SAF, sync ou qualquer comportamento observável (com prints/evidência).
3. **QA Homologação (Verdict):** confere critérios de aceite (DoD) da fase/item e emite
   o veredito final de homologação.

Só depois do parecer favorável dos QAs aplicáveis o **GitHub Manager (GitOps)** faz
merge. Falha de QA ou pendência bloqueante volta para o Android-Builder e repassa pelo
mesmo gate. O loop de 2 min deve verificar se existe aprovação de QA antes de autorizar
qualquer merge.
