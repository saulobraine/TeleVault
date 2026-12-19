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
- [~] Build N-API incluído como gate obrigatório do CI e da release; execução local segue bloqueada porque `cl.exe`/Visual Studio Build Tools não estão instalados.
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
