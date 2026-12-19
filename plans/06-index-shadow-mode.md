# Etapa 06 — Shadow mode de índices

**Status:** Implementado; gate de execução real e soak permanece pendente.
**Objetivo:** comparar resultados Rust e TypeScript em paralelo, sem alterar o resultado retornado ao usuário nem persistir dados Rust.

## Contrato operacional

- Flag: `TELEVAULT_RUST_CORE_INDEX_SHADOW=1`.
- Padrão: desligado.
- TypeScript continua gerando/abrindo e retornando o resultado oficial.
- Rust executa caminho paralelo e resultados são comparados semanticamente.
- Falhas Rust são contidas e nunca interrompem o vault.

## Checklist de implementação

- [x] Implementar ativação explícita por variável de ambiente.
- [x] Manter flag desligada por padrão.
- [x] Comparar cifragem e decifragem em paralelo.
- [x] Fazer validação cruzada dos envelopes entre runtimes.
- [x] Comparar JSON semanticamente.
- [x] Conter falha de carregamento, erro nativo e divergência.
- [x] Limitar avisos para evitar spam.
- [x] Não registrar chave, payload, caminho ou conteúdo do índice.
- [x] Zerar cópias locais da masterKey em `finally`.
- [x] Não alterar IndexStore, backups ou dados remotos.

## Checklist de validação

- [x] Testes de fallback/flag e contenção de falhas aprovados no runner local (caminho sem binário).
- [ ] Build N-API Windows/MSVC aprovado.
- [ ] Executar shadow mode com binário nativo real.
- [ ] Validar casos compactados e não compactados.
- [ ] Validar falha nativa e divergência sem interromper operação TS.
- [ ] Executar soak em ambiente de teste controlado.
- [ ] Medir overhead de CPU, memória e latência.
- [ ] Confirmar ausência de dados sensíveis nos logs.
- [ ] Registrar taxa de divergência (esperada: zero) e erros nativos.

## Critérios de aceite

- Resultado oficial continua 100% TypeScript.
- Zero divergências não explicadas.
- Nenhuma falha do caminho Rust afeta a operação principal.
- Soak e CI aprovados antes de considerar habilitação controlada.
