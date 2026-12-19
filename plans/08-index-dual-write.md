# Etapa 08 — Escrita candidata (dual-write) de índices

**Status:** Implementado; gate de binário real e soak pendente.
**Objetivo:** testar envelopes gerados por Rust sem arriscar a persistência: o payload TypeScript é produzido primeiro e permanece como fallback obrigatório.

## Contrato operacional

- Flag: `TELEVAULT_RUST_CORE_INDEX_WRITE=1`.
- Padrão: desligado.
- Aplicável somente aos envelopes TVLT1 assíncronos usados por backup/índice.
- Não altera escrita do IndexStore.
- Rust só é selecionado após duas verificações cruzadas bem-sucedidas.

## Checklist de implementação

- [x] Implementar flag independente e desligada por padrão.
- [x] Gerar payload TypeScript primeiro.
- [x] Preservar payload TypeScript como fallback imutável.
- [x] Gerar envelope candidato Rust.
- [x] Abrir envelope Rust no TypeScript e comparar com entrada.
- [x] Abrir envelope TypeScript no Rust e comparar com entrada.
- [x] Selecionar Rust somente após ambas as verificações.
- [x] Fallback TypeScript em qualquer erro ou divergência.
- [x] Limpar buffers/chaves/plaintext temporários.
- [x] Evitar duplicar shadow validation quando dual-write está ativo.

## Checklist de validação

- [x] Testes de fallback, validação bidirecional simulada e falha de loader aprovados sem binário nativo.
- [ ] Build e smoke N-API Windows/MSVC.
- [ ] Testar caminho compactado e não compactado.
- [ ] Injetar falha em cada uma das duas validações.
- [ ] Confirmar payload TS preservado em todas as falhas.
- [ ] Confirmar que IndexStore e dados locais não são alterados.
- [ ] Executar soak controlado.
- [ ] Comparar latência, tamanho e consumo de memória.
- [ ] Auditar logs e limpeza de buffers.

## Critérios de aceite

- Escrita Rust nunca é selecionada sem duas verificações positivas.
- Falha Rust não causa perda ou alteração do payload TypeScript.
- Flag continua desligada por padrão.
- Nenhum cutover é autorizado nesta etapa.
