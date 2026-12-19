# Etapa 07 — Leitura candidata (dual-read) de índices

**Status:** Implementado; gate de binário real e soak pendente.
**Objetivo:** permitir que Rust seja candidato a leitor somente quando o resultado for validado independentemente pelo TypeScript.

## Contrato operacional

- Flag: `TELEVAULT_RUST_CORE_INDEX_READ=1`.
- Padrão: desligado.
- Escopo: `decryptIndexPayloadAsync`.
- TypeScript abre o payload independentemente.
- Rust só pode fornecer o resultado se a comparação semântica confirmar igualdade.
- Em qualquer falha, retornar resultado TypeScript.

## Checklist de implementação

- [x] Implementar flag independente e desligada por padrão.
- [x] Restringir efeito ao caminho assíncrono documentado.
- [x] Manter APIs síncronas em TypeScript.
- [x] Manter todos os caminhos de escrita em TypeScript.
- [x] Fazer Rust e TypeScript abrirem o mesmo payload.
- [x] Comparar resultados semanticamente.
- [x] Usar fallback TypeScript em erro nativo, JSON inválido ou divergência.
- [x] Limitar aviso genérico por processo.
- [x] Zerar cópias locais de chave, payload e plaintext Rust.

## Checklist de validação

- [x] Testes de fallback, comparação semântica e falha de loader aprovados sem binário nativo.
- [ ] Build e smoke N-API Windows/MSVC.
- [ ] Testar índices legados, TVLT1 compactado e não compactado.
- [ ] Injetar falha de loader e erro nativo.
- [ ] Injetar JSON inválido e divergência semântica.
- [ ] Confirmar fallback TypeScript em todos os cenários negativos.
- [ ] Soak controlado com flag ativada.
- [ ] Medir latência e memória sem remover validação TypeScript.
- [ ] Validar logs sanitizados.

## Critérios de aceite

- Nenhum payload Rust é retornado sem igualdade validada.
- Falha Rust não impede leitura do vault.
- Flag permanece desligada em produção até aprovação formal.
- Não remover validação TypeScript nesta etapa.
