# Etapa 13 — Windows x64, MSVC e empacotamento nativo

**Status:** Pendente de validação integral no ambiente-alvo.
**Objetivo:** provar que o core e o módulo N-API funcionam no Windows real, com toolchain e pacote Electron suportados.

## Matriz mínima

- Windows x64 suportado pelo produto.
- Rust stable com target MSVC.
- Visual Studio Build Tools / linker MSVC.
- Versão de Node e ABI/N-API usada pelo Electron.
- Runtime Microsoft Visual C++ necessário no ambiente de execução.
- NTFS como filesystem de referência para durabilidade.

## Checklist de build

- [x] Configurar CI e release para ativar explicitamente o ambiente MSVC x64 via `ilammy/msvc-dev-cmd`.
- [ ] Confirmar versão exata de Windows do runner.
- [ ] Confirmar `rustc -Vv`, target e linker MSVC.
- [ ] Instalar/validar Visual Studio Build Tools e Windows SDK.
- [ ] Executar `cargo check --locked` para workspace/targets relevantes.
- [ ] Executar `cargo test -p televault-core --locked`.
- [ ] Executar `cargo fmt --all -- --check`.
- [ ] Executar `cargo clippy -p televault-core --all-targets --locked -- -D warnings`.
- [~] Build N-API incluído como gate obrigatório do CI e da release; execução local segue bloqueada porque `cl.exe`/Visual Studio Build Tools não estão instalados. Rechecagem em 2026-12-23: Windows 11 Pro, `rustc 1.99.1` host `x86_64-pc-windows-gnu`, targets GNU e MSVC instalados, mas `where.exe cl` não encontrou o linker. O host GNU e o target MSVC instalado não constituem evidência de build MSVC.
- [ ] Executar `npm run rust:build:native`.
- [ ] Executar `npm run rust:test:native` contra o artefato recém-compilado.
- [ ] Registrar hashes e metadados do binário gerado.

## Checklist de integração Electron

- [ ] Validar loader em desenvolvimento.
- [ ] Executar build `pack`.
- [ ] Executar build `dist`.
- [ ] Inspecionar conteúdo de `extraResources/vendor`.
- [ ] Instalar pacote em máquina limpa.
- [ ] Confirmar carregamento e chamadas N-API reais no app instalado.
- [ ] Confirmar comportamento quando o binário está ausente ou incompatível.
- [ ] Validar assinatura/antivírus/SmartScreen conforme política de distribuição.

## Checklist de durabilidade Windows

- [ ] Testar substituição atômica no mesmo volume.
- [ ] Testar locks interprocessos e encerramento forçado.
- [ ] Testar journal e store de partes em NTFS.
- [ ] Simular encerramento nos pontos críticos de gravação.
- [ ] Validar recuperação após reboot abrupto no ambiente de teste.
- [ ] Documentar garantias e limites reais de flush/directory metadata.

## Critérios de aceite

- Build e smoke N-API aprovados no Windows x64/MSVC.
- Pacote Electron instalado carrega o binário correto.
- Testes de persistência Windows aprovados.
- Logs e artefatos do CI permitem reproduzir a validação.
- Toolchain GNU local nunca é usado como substituto desta evidência.

## Plano detalhado de execução

### A. Preparar runner
- [ ] Identificar runner Windows x64 e versão/edição do Windows.
- [ ] Registrar versão do Visual Studio Build Tools, Windows SDK e linker.
- [ ] Registrar rustc -Vv, cargo -V, target instalado e where.exe cl.
- [ ] Registrar Node, npm, Electron e versão N-API esperada.
- [ ] Confirmar cache limpo ou invalidar artefato nativo anterior para evitar falso positivo.

### B. Gates Rust e addon
- [ ] cargo fmt --all -- --check.
- [ ] cargo check --workspace --locked.
- [ ] cargo test --workspace --locked.
- [ ] cargo clippy --workspace --all-targets --locked -- -D warnings.
- [ ] npm run rust:build:native com MSVC ativo.
- [ ] Confirmar arquitetura/ABI/hash do addon recém-gerado.
- [ ] npm run rust:test:native apontando explicitamente para o addon recém-gerado.
- [ ] Executar teste de callback Promise, rejeição, backpressure, confirmação de parte, close e reopen.

### C. Electron e distribuição
- [ ] npm run check, npm test e npm run qa.
- [ ] Gerar pacote pack e distribuição dist nos scripts suportados.
- [ ] Inspecionar arquivos nativos incluídos e regras extraResources.
- [ ] Instalar em VM/máquina limpa e executar fluxo de upload opt-in.
- [ ] Testar addon ausente, arquitetura incorreta, ABI incompatível e falha de load.
- [ ] Confirmar fallback seguro e ausência de crash do processo.

### D. NTFS e recuperação
- [ ] Executar matriz de locks, replace, flush e crash em NTFS.
- [ ] Testar dois processos usando mesma identidade e identidades distintas.
- [ ] Simular encerramento forçado em cada janela crítica de journal/checkpoint.
- [ ] Reabrir e validar recuperação sem perda, duplicação ou falsa conclusão.
- [ ] Arquivar logs, hashes, artefatos e relatório do runner.
