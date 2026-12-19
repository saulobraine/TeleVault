# Etapa 03 — Índice criptografado TVLT1

**Status:** Implementada.
**Objetivo:** implementar em Rust a leitura e escrita do envelope TVLT1 e da compressão opcional, preservando compatibilidade com os payloads existentes.

## Contrato de dados

- Derivação de chave via HKDF-SHA256.
- Salt de 32 bytes.
- Info: `televault:index:v1`.
- Envelope: `TVLT1 || salt || iv || ciphertext || tag`.
- AAD: `TVLT1 || salt`.
- Compressão Zstandard nível 5 com cabeçalho `TVLZ1 || version(1)`, somente quando reduz tamanho.
- Limite de 64 MiB para saída descompactada.

## Checklist de implementação

- [x] Implementar HKDF-SHA256 com salt de 32 bytes.
- [x] Preservar info string do contrato.
- [x] Implementar envelope TVLT1 e AAD.
- [x] Implementar compressão Zstandard nível 5.
- [x] Comprimir somente quando houver redução efetiva.
- [x] Ler payloads legados em JSON cru.
- [x] Ler e escrever formato compactado.
- [x] Aplicar limite de descompressão de 64 MiB.
- [x] Limitar leitura para evitar expansão descontrolada.

## Checklist de interoperabilidade

- [x] Script `npm run rust:interop:index`.
- [x] Validar Rust → TypeScript.
- [x] Validar TypeScript → Rust.
- [x] Cobrir payload compactado.
- [x] Cobrir payload não compactado.
- [ ] Adicionar execução obrigatória do script no pipeline de release.
- [ ] Revalidar fixtures após qualquer mudança de dependência criptográfica/compressão.

## Critérios de aceite

- Envelope e AAD são compatíveis com a implementação TypeScript.
- Dados legados continuam legíveis.
- Payload malformado, adulterado ou acima do limite falha com erro controlado.
- Nenhum arquivo ou índice de produção é reescrito nesta etapa.

## Evidências e notas

- Implementação em `crates/core/src/index_crypto.rs`.
- Interop: `scripts/test-rust-index-interop.cjs`.
- Escrita Rust em produção permanece desativada até cutover aprovado.
