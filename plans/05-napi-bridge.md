# Etapa 05 — Bridge nativa N-API

**Status:** Implementada no código; manter validação de build/smoke nativo como gate de cada ambiente-alvo.
**Objetivo:** expor as capacidades Rust ao Node/Electron por contrato N-API estável, com carregamento explícito e sem bloquear o event loop.

## Escopo técnico

- Crate `crates/node`.
- Adaptador TypeScript em `apps/desktop/src/native/rust-core.ts`.
- Buffers Node para dados binários; JSON validado para envelopes.
- Operações pesadas assíncronas.
- Loader com validação de plataforma, arquitetura, caminho e ABI.
- Empacotamento como recurso do Electron.

## Checklist de implementação

- [x] Expor scrypt e geração de file key.
- [x] Expor keyCheck, wrap/unwrap e encrypt/decrypt de bloco.
- [x] Expor TVLT1 e TVKEY1.
- [x] Transportar binários como Node Buffer.
- [x] Validar JSON/metadados estruturados.
- [x] Executar scrypt, índices e TVKEY1 de forma assíncrona.
- [x] Validar plataforma/arquitetura no loader.
- [x] Resolver caminho de desenvolvimento e recursos empacotados.
- [x] Falhar explicitamente em ausência/incompatibilidade de ABI.
- [x] Incluir build nativo nos fluxos Windows pack/dist.
- [x] Incluir build e smoke no CI configurado.

## Checklist de validação operacional

- [x] Script `npm run rust:build:native` disponível.
- [x] Script `npm run rust:test:native` disponível.
- [x] Configurar explicitamente o ambiente MSVC x64 no workflow de CI (`ilammy/msvc-dev-cmd`).
- [ ] Executar build em Windows x64 com MSVC no runner suportado.
- [ ] Executar smoke real contra o binário recém-compilado.
- [ ] Confirmar resolução do binário no diretório de desenvolvimento.
- [ ] Confirmar resolução do binário dentro do pacote Electron instalado.
- [ ] Confirmar que ausência/ABI incompatível produz erro claro e não fallback silencioso.
- [ ] Registrar artefatos, versão do Node/N-API, target e logs sanitizados do CI.

## Critérios de aceite

- O módulo compila no toolchain oficialmente suportado.
- O smoke chama efetivamente as APIs exportadas, não apenas valida existência do arquivo.
- O pacote Electron contém o binário correto.
- Operações pesadas não bloqueiam o event loop.
- A bridge não é confundida com integração de produção: consumidores só são promovidos em etapas posteriores.

## Riscos

- Divergência de ABI/Node entre desenvolvimento, CI e Electron empacotado.
- Dependências nativas ou runtime MSVC ausentes na máquina-alvo.
- Artefato correto no build, mas caminho incorreto no pacote final.
