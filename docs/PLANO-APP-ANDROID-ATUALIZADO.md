# Plano do App Android — Atualizado

> **Status:** protótipo UI/demo entregue e verificado no emulador (9 telas navegam
> offline, zero `FATAL EXCEPTION`). Esta nota atualiza o plano a partir do código
> atual em `apps/android/app` e do desktop atual (cofre cripto, drive CfApi com
> sync bidirecional preview/job/cancel, transfers com progresso, auditoria/logs,
> settings com transferências simultâneas e tamanho de parte).
>
> **Fonte das specs de tela:** fichário `Android — Design e Telas` (specs 01..09),
> preservado sem alteração. Esta nota não substitui as specs: ela mapeia o conjunto
> funcional já existente para as telas e registra os critérios de aceite.
>
> **Invariante desta onda:** o conjunto funcional **não muda**. Nada foi criado
> como feature nova e nada foi removido. As únicas alterações de código são
> otimizações de apresentação/acessibilidade (seção 3) e os P1 baratos C3/C4.

---

## 1. Matriz de paridade funcional

Legenda de estado — **Demo hoje:** tela navegável com `DemoData`, sem rede e sem
perfil real · **Real (P0):** comportamento quando o `TDLibTelegramPort` voltar
(reescrita contra `org.drinkless.tdlib` Java, ver pendências).

| Funcionalidade atual | Tela Android | Demo hoje | Real (P0) | Critério de aceite |
|---|---|---|---|---|
| Login Telegram por telefone + código (SMS/app) | 01 Login | Campo + botão desabilitado sem número | `setTdlibParameters` + estados `WaitCode`/`WaitPassword` | Código recebido, `me` resolvido, sessão no Keystore |
| Login via QR Code | 01 Login | Botão presente (sem fluxo) | QR `tdlib` (`checkAuthenticationCode` via QR) | Login por QR sem digitar código |
| Entrar no modo demonstração | 01 Login | **Funciona**: navega offline para o Vault | Permanece como acesso sem conta (protótipo) | Navega as 9 telas sem rede |
| Desbloquear cofre (scrypt N=32768) | 02 Vault | Estado "desbloqueado" direto do demo | `VaultRepository.unlock` real (vetores do desktop) | Chave errada rejeitada; certa abre sessão só em memória |
| Exportar/importar chave mestra `TVKEY1` | 02 Vault | Botões presentes | Export/import reais do formato congelado (Anexo A) | Arquivo gerado no Windows importa e vice-versa |
| Bloquear cofre / sessão | 02 Vault, 08 | Botão presente; "Bloquear agora" navega ao Vault | Trava senhas/chaves, volta ao Vault bloqueado | Acesso exige desbloqueio de novo |
| Biometria (toggle + auto-lock) | 02 Vault, 08 | Toggles presentes | `BiometricPrompt` como gate local (nunca substitui a senha) | Desbloqueio rápido com digital/face |
| Zona de risco: remover cofre | 02 Vault | Item presente | Apaga índice local + sessão (com confirmação) | Cofre local removido; remoto intacto até sync |
| Listar pastas/arquivos (grade/lista) | 03 Drive | Grade 2 col demo navegável por pasta | Índice `TVLT1` remoto via `TelegramPort` | Mesma árvore do desktop T: |
| Navegar pasta / breadcrumb "Início" | 03 Drive | `drive?path=` funcional no demo | Idem, com `node`/`node_part` do Room | Abrir pasta troca a listagem; voltar restaura |
| Nova pasta (FAB) | 03 Drive | FAB presente | Cria pasta no índice + canal de pasta se ligado | Pasta aparece no Android e no Windows |
| Buscar no drive | 03 Drive | Campo/ícone presente | Busca no índice local | Termo filtra nome/tipo |
| Ordenar + menu do item ("Mais opções") | 03 Drive | Menu presente; seleção/exclusão no ViewModel | Ações reais (abrir, baixar, excluir) | Ordenação e menu coerentes com o desktop |
| Alternar visualização grade/lista | 03 Drive | Ícone presente (`toggleViewMode`) | Idem | Alterna sem perder pasta atual |
| Sincronizar agora (manual) | 04 Sync | Botão + hero 0% "pronta" | Dispara job de sync (preview → job → cancel) | Progresso sai de 0%; cancel honra o estado |
| Canais monitorados + progresso de mídias | 04 Sync | 5 canais demo com status | `SyncWorker` + `listMissingMedia` reais | Contadores batem com o canal TDLib |
| Última sincronização / espaço remoto | 04 Sync | Valores demo | Persistidos do último job | Atualizam a cada sync concluído |
| Fila de envios/downloads com progresso | 05 Transfers | Abas demo com progresso/velocidade/partes | `TransferWorker` + foreground service | Progresso/ETA reais; parte nunca acima do teto |
| Estados ativo/pausado/falha/concluído | 05 Transfers | Badges demo | Pausar/retomar/cancelar/repetir por item | Falha reenfileira sem duplicar parte |
| Limpar concluídos / filtros | 05 Transfers | Ações presentes | Idem, sobre o histórico real | Lista reflete o filtro aplicado |
| Verificar cadeia (HMAC + Merkle) | 06 Audit | Botão presente | `IntegrityChecker` sobre `TVAUDIT1` | Cadeia válida ou divergência apontada |
| Filtrar eventos (Índice/Arquivos/Cripto/Rede/Erros) | 06 Audit | Chips funcionais no demo | Idem sobre auditoria real | Contagem "N evento(s)" acompanha o filtro |
| Buscar eventos + copiar JSON | 06 Audit | Busca + botão presentes | Idem | JSON exportado confere com a cadeia |
| Logs ao vivo por nível (OK/INFO/WARN/ERRO) | 07 Logs | Stream demo "ao vivo" | Ring buffer real (2000 eventos) | Entradas novas aparecem sem reiniciar |
| Pausar / copiar / limpar / buscar logs | 07 Logs | Ações presentes (todas com `contentDescription`) | Idem | Pausar congela; limpar esvazia a vista |
| Cache local (GB) | 08 Settings | Slider 1–50 presente | `PreviewCache`/Range LRU limitado ao valor | Cache nunca estoura o teto configurado |
| Uploads simultâneos | 08 Settings | Slider 1–10 presente | Concorrência do `PutPipeline` | Valor aplicado aos uploads reais |
| Downloads simultâneos | 08 Settings | Slider 1–10 presente | Concorrência dos downloads | Valor aplicado aos downloads reais |
| Tamanho de parte (settings desktop) | 08 Settings | **Sem controle hoje (lacuna registrada)** | Ligar ao uplink real quando o TDLib voltar | Expor o mesmo seletor do desktop; sem implementação nesta onda |
| Conexão dedicada para mídia | 08 Settings | Toggle presente | Segundo DC para mídia pesada | Downloads de mídia usam a conexão dedicada |
| Miniaturas / pré-carregar previews | 08 Settings | Toggles presentes | `ThumbnailProvider`/`PreviewCache` | Miniatura gerada ao enviar imagem/vídeo |
| Sync automático, intervalo, só Wi-Fi, background | 08 Settings | Toggles/slider presentes | `WorkManager` (mín. 15 min) + isenção de bateria | Job agenda conforme a configuração |
| Canais de pasta automáticos / pastas vinculadas | 08 Settings | Toggles presentes | `FolderCycleWorker`/`FolderChannelManager` | Canal criado ao criar pasta; vinculadas listadas |
| Bloqueio automático + tempo de inatividade | 08 Settings | Toggle + slider presentes | Trava o cofre após inatividade | Volta bloqueado após o tempo configurado |
| Diagnóstico: versão/build/backend/cripto | 08 Settings | `InfoRow`s presentes | Idem (valores reais do runtime) | Versão exibida = `versionName` instalado |
| Abrir logs a partir dos Ajustes | 08 Settings → 07 | Funciona (validado no emulador) | Idem | Navega e volta pelo Voltar |
| Preview imagem/vídeo/PDF/áudio/outro | 09 Preview | Canvas demo por tipo, abre do Drive | `RangeReader` + decrypt por bloco (sem baixar tudo) | Vídeo abre em player externo com seek (Marco M2) |
| Zoom −/+ e % / girar | 09 Preview | Botões presentes com descrição | Idem sobre o canvas real | Zoom/girar atualizam o canvas |
| Páginas anterior/próxima ("Página 1 de 42") | 09 Preview | Controles presentes | Paginação do PDF real | Página exibida = contador |
| Play/pause e seek (mídia) | 09 Preview | Presentes no chrome de mídia | Player real com progresso | Seek muda a posição |
| Compartilhar / baixar | 09 Preview | Botões presentes (sem ação no demo) | `FileProvider`/SAF para fora do app | Arquivo sai decifrado pelo destino escolhido |
| Fechar preview volta ao Drive | 09 Preview | Funciona (`popBackStack`) | Idem | Retorna à pasta anterior |
| Unidade tipo "T:" no Android (SAF) | 03 Drive + provider | `TVDocumentsProvider` declarado no manifest | `queryRoots/Child/Document/openDocument` completos | Arquivo do cofre abre em app externo via SAF |
| Deep links `televault://` | Todas | Parser + intent-filter prontos; **fiação pendente (C6)** | `MainActivity` entrega a rota ao NavController | `televault://preview/123` abre a tela certa |
| Modo demo offline (`DemoData`) | Todas | **Funciona** nas 9 telas | Permanece para testes sem conta | Sem rede/perfil, navegação completa |

## 2. Decisões registradas

- **C3 aplicado:** `TeleVaultSpacing.ScreenPadding` 24dp → **16dp** (`Space4`),
  alinhando o token semântico à spec do fichário. A grade bruta de 4dp (tokens
  `Space1..Space12`) não mudou.
- **C4 já alinhado no código:** a rota é `preview/{msgId}?name=&mime=` (argumento
  `msgId`, não `path` como dizia a nota antiga). A spec do fichário previa
  `preview/{msgId}?part&name`; o parâmetro `mime` (em vez de `part`) foi
  **mantido** porque é dele que o Preview escolhe o canvas (PDF/vídeo/imagem).
  Trocar `mime` por `part` quebraria a navegação validada — divergência
  registrada, sem mudança de comportamento.
- **C6 não implementado (reporte):** `TeleVaultDeepLinks.parse` e o
  intent-filter `televault://` (9 hosts) já existem; falta a `MainActivity`
  entregar o intent ao `NavController`. Fora do escopo desta onda.
- **P0 não implementado (reporte):** `TDLibTelegramPort.kt.disabled` continua
  desligado. Reescrevê-lo contra `org.drinkless.tdlib` (Java) é a pendência P0.

## 3. Otimizações de ecossistema aplicadas (baixo risco)

| Otimização | O que mudou | Arquivos |
|---|---|---|
| Layout adaptativo por largura | Novo `TeleVaultAdaptiveScaffold`: **< 600dp = Navigation Bar** inferior; **≥ 600dp = Navigation Rail** lateral (médio/expandido). Limiar = token `BreakpointCompact` (600dp) já existente. Lógica pura `navTypeForWidth` com teste unitário (TDD vermelho→verde) | `ui/components/AdaptiveScaffold.kt` (novo), `AdaptiveNavigationTest.kt` (novo), 5 telas top-level migradas (Drive, Sync, Transfers, Audit, Settings) |
| Edge-to-edge + insets | Já existia (`enableEdgeToEdge` + `TopAppBar`/`Scaffold`/`systemBarsPadding` no Preview). Verificado tela a tela nos prints: nada corta sob status/gesture bar. Nenhuma mudança de código necessária | — (verificação) |
| Predictive back | `android:enableOnBackInvokedCallback="true"` na `MainActivity` (Android 13+; ignorado nas versões antigas) | `AndroidManifest.xml` |
| Alvos de toque ≥ 48dp | `TeleVaultButton`: Small 32→**40dp**, Medium 40→**48dp** (Large já era 48dp). Ícones-só já usam `IconButton`/`NavigationBarItem` do Material 3 (≥48dp). Chips compactos mantêm a altura de chip do M3 (exceção consciente) | `ui/components/TeleVaultComponents.kt` |
| TalkBack / fonte ampliada | Auditoria 01..09 nos dumps do emulador: **toda ação só-ícone já tem `contentDescription`** (Buscar, Ordenar, Fechar, Compartilhar, Baixar, zoom, girar, Copiar, Limpar, Pausar…). Os `contentDescription = null` restantes são ícones decorativos ao lado de texto — padrão correto, sem mudança. Escala de fonte respeitada (texto em `sp` do tema) | — (auditoria) |
| Previews Compose | 3 previews do chrome adaptativo: compacto 412dp (bar), médio 800dp (rail), expandido 1280dp (rail) | `ui/components/TeleVaultChromePreviews.kt` (novo) |
| C3 espaçamento | `ScreenPadding` 24→16dp | `ui/theme/Spacing.kt` |

Identidade preservada: tema dark, fundo `#0A0E15`, acento ciano `#22E1FF` e
JetBrains Mono **não mudaram** (nenhum token de cor/fonte foi tocado).

Observação (sem mudança nesta onda): o Drive tem um segundo breakpoint interno
(árvore de pastas a ≥600dp de **conteúdo**). Como o conteúdo agora desconta a
rail de 80dp, a árvore passa a aparecer só em janelas ≳680dp. Comportamento
aceitável e registrado; unificar os limiares é trabalho futuro.

## 4. Verificação (evidência)

| Passo | Comando | Resultado |
|---|---|---|
| Build baseline (antes das otimizações) | `gradle --offline :app:assembleDebug` | `BUILD SUCCESSFUL`, exit **0** (tasks UP-TO-DATE) |
| TDD vermelho | `:app:testDebugUnitTest --tests AdaptiveNavigationTest` (stub `Bar`) | 2 testes Rail falharam, exit **1** (motivo certo) |
| TDD verde + suíte completa | `:app:testDebugUnitTest :app:assembleDebug --offline` | `BUILD SUCCESSFUL`, exit **0** — 24 testes verdes (21 preexistentes Interop/Index/Vault + 3 novos) |
| Instalar APK | `adb install -r app-debug.apk` | `Success`, exit **0** (baseline e otimizado) |

Ambiente: `JAVA_HOME=<JDK17_HOME>`,
`ANDROID_HOME=<ANDROID_SDK_ROOT>`, Gradle 8.11.1,
emulador AVD `televault` (Android 15, 1080×2400, SM-A156E), modo demo, sem rede.
Nenhum `FATAL EXCEPTION` em nenhuma tela (checagem de logcat por PID a cada tela).

Prints atualizados (pasta `apps/android/prints/`):

- `tv-01-login.png` · `tv-02-vault.png` · `tv-03-drive.png` · `tv-04-sync.png`
- `tv-05-transfers.png` · `tv-06-audit.png` · `tv-07-logs.png` · `tv-08-settings.png`
- `tv-09-preview.png` · `tv-03-drive-expandido.png` (1600px de largura: prova a rail)

Navegação validada por toques reais: Login → demo → Vault → Abrir o Drive →
arquivo → Preview → Voltar → abas Sync/Envios/Auditoria/Ajustes → Abrir logs.
APK: `apps/android/app/build/outputs/apk/debug/app-debug.apk` (33,5 MB).

## 5. Pendências restantes

1. **P0 — TDLib real:** reescrever `TDLibTelegramPort.kt.disabled` contra
   `org.drinkless.tdlib` (Java) e reabilitar login real. Exige
   `TELEGRAM_API_ID`/`TELEGRAM_API_HASH` (hoje comentados em `local.properties`)
   e código SMS do dono da conta — passo humano, fora desta onda.
2. **C6 — fiação de deep links:** plugar `TeleVaultDeepLinks.parse` na
   `MainActivity` (parser e intent-filter já prontos).
3. **Lacuna de paridade:** controle de **tamanho de parte** nos Ajustes do
   Android (existe no desktop) — ligar junto com o uplink real do P0.
4. **Observações:** breakpoint interno do Drive (árvore ≥600dp de conteúdo),
   chips compactos <48dp, warnings pré-existentes de ícones `Icons.Filled.*`
   deprecated — nenhum bloqueia o protótipo.

Sem commit/push/PR nesta onda (restrição da tarefa).

---

## 6. Onda da matriz android-prototype-matrix (auditoria Loom) — resultado por tela

Implementada sobre o protótipo da seção 4, sem mudar o conjunto funcional.
Validação: suíte unitária completa **37 testes verdes** (8 suítes; exit 0),
`:app:assembleDebug` exit **0**, instalação no emulador e recaptura de
`tv-01..09` com navegação real, **zero FATAL EXCEPTION** em todas as telas.

| Tela / item | Resultado | Evidência |
|---|---|---|
| Tema | **PASS** | Mint exato `#8FFFB5` (era `#8FFFBE`); 'surfaceContainerHighest' = Tonal4 `#31353D` (era Tonal3) |
| 01 Login — country picker | **PASS** | Diálogo "País do número" (12 países); seleção compõe o DDI no envio (`+351912345678` no emulador) |
| 01 Login — QR real | **PASS com ressalva** | Encoder byte-mode próprio V4-M (RS/BCH/finders/timing verificados por 7 testes estruturais; finders visíveis no print). Sem ZXing no cache offline: leitura por celular **não provada** — troca por ZXing registrada como upgrade |
| 01 Login — 2FA em diálogo | **PASS** | Fluxo telefone → código → diálogo 2FA → Vault exercido no emulador (`tv-01-2fa.png`) |
| 02 Vault | **PASS** | Glifo 64dp em círculo 88dp; "Trocar senha" com diálogo (atual/nova/confirmar + força) |
| 03 Drive | **PASS** | Pull-to-refresh ("Pasta atualizada"); menu completo Abrir/Baixar/Compartilhar/Renomear/Informações/Apagar (Baixar/Compartilhar só em arquivos) |
| 04 Sync — logs recentes | **PASS** | Seção "LOGS RECENTES" com últimas 3 entradas e atalho para a tela 07 |
| 05 Transfers | **PASS** | Anel 48dp com seta de direção; velocidade/ETA na linha principal; swipe → pausa/retoma, repetir ou remover (provado: Ativo → Pausado) |
| 06 Audit — período | **PASS** | Chips Tudo/Hoje/7 dias/30 dias após as categorias; filtro puro testado (3 testes) |
| 07 Logs | **PASS** | Switch "Auto" (rolagem) separado do Pausar/retomar do stream; toque expande a entrada (id/tag/thread/pilha) |
| 08 Settings | **PASS** | Steppers de uploads/downloads simultâneos; dropdowns de presets (cache GB, intervalo de sync, timeout de bloqueio); 7 seções (Armazenamento, Transferências, Mídia, Sincronização, Segurança, Diagnóstico, Sobre) |
| 09 Preview — superfícies | **PASS com ressalvas** | PdfRenderer real (PDF demo de 3 páginas gerado para a onda; contador exibe o metadado demo de 42 — divergência de conteúdo demo registrada, renderização por página provada). ExoPlayer 2.19 com superfície real e play/pause/seek (mídia demo: clipe preto de 4s e áudio de 4s em 'assets/'). Pinch zoom/pan e toque p/ chrome implementados (sem prova gestual automatizada no emulador). Card Info com nome/tipo/tamanho/dimensões/páginas/duração/parte/canal/data |
| 09 Preview — share/download | **PASS** | Arquivo demo materializado (bytes reais do asset), share via FileProvider (chooser do sistema) e download para 'files/Download' provados no emulador |
| C6 Deep links | **PASS** | `MainActivity` fia `TeleVaultDeepLinks.parse` (cold + `onNewIntent`); rota `preview/{msgId}?name=&mime=&part=` ponta a ponta (Info exibiu "Parte 2" via 'televault://preview/42?part=2...'). Bug pré-existente corrigido: `pathPattern` no filtro impedia URIs sem caminho (`televault://settings`) de resolver |

Pendências honestas após esta onda: **P0 TDLib** (inalterado; exige credenciais
e código SMS do usuário); upgrade do QR para ZXing quando o artefato estiver
em cache; PDF demo (3 páginas) vs. metadado de 42 páginas do item demo; áudio
demo sem captura visual dedicada (mesma fiação do vídeo); pinch sem teste
gestual automatizado. Sem commit/push/PR nesta onda (restrição da tarefa).
