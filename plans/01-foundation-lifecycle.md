# Etapa 01 — Fundação Rust e lifecycle

**Status:** Implementada.
**Objetivo:** estabelecer um núcleo Rust independente de plataforma, com lifecycle determinístico e contratos testáveis, sem alterar o comportamento de produção.

## Escopo técnico

- Workspace Cargo e crate `televault-core`.
- Tipos de domínio e erros explícitos.
- Lifecycle assíncrono com estados `Stopped` e `Running`.
- Eventos de lifecycle com sequência monotônica.
- Concorrência segura em start/stop.
- Separação entre core, bindings Node e sidecars Windows.

## Checklist de implementação

- [x] Criar workspace Rust e crate `crates/core`.
- [x] Definir estado inicial `Stopped`.
- [x] Rejeitar start duplicado sem corromper o estado.
- [x] Rejeitar stop inválido.
- [x] Emitir eventos Started/Stopped com sequência monotônica.
- [x] Cobrir concorrência de chamadas start.
- [x] Manter o core livre de dependência direta de Electron e APIs específicas de Windows.
- [x] Documentar a fronteira entre core, N-API e sidecars.

## Checklist de validação

- [x] Testes unitários do lifecycle incluídos no conjunto de testes de `televault-core`.
- [x] `cargo test -p televault-core --locked` aprovado na verificação registrada.
- [x] `cargo fmt --all -- --check` aprovado na verificação registrada.
- [ ] Adicionar/confirmar gate equivalente no CI para todos os targets suportados.
- [ ] Confirmar política de compatibilidade de versão do crate antes de expor API estável.

## Critérios de aceite

- Transições inválidas falham sem alterar estado.
- Eventos são ordenados e não repetem sequência.
- Chamadas concorrentes não deixam estado intermediário inconsistente.
- Nenhum fluxo de produção muda nesta etapa.

## Evidências e notas

- Implementação em `crates/core`.
- Testes do lifecycle: 6 testes aprovados na execução registrada.
- A etapa é considerada implementada; itens de CI/API estável são hardening, não impedem o uso interno atual.
