# Etapa 02 — Paridade criptográfica com TypeScript

**Status:** Implementada.
**Objetivo:** reproduzir em Rust as primitivas criptográficas já usadas pelo TeleVault, mantendo compatibilidade byte a byte e sem alterar a fonte oficial de produção.

## Escopo técnico

- Scrypt com limites idênticos aos validadores TypeScript.
- AES-256-GCM para key-check e operações de chave/arquivo.
- Wrap/unwrap de file key com AAD estável.
- Criptografia de blocos com layout `IV || ciphertext || tag`.
- Nonces CSPRNG do sistema operacional.
- Higiene de memória para chaves e plaintexts temporários.

## Checklist de implementação

- [x] Implementar derivação de master key via scrypt.
- [x] Implementar criação e verificação de key-check AES-256-GCM.
- [x] Implementar wrap/unwrap de file key.
- [x] Preservar AAD `televault:fk:<fileId>`.
- [x] Implementar encrypt/decrypt de bloco.
- [x] Preservar AAD com fileId, partIndex, blockIndex e plainLen.
- [x] Preservar layout binário `IV || ciphertext || tag`.
- [x] Gerar nonces com CSPRNG do sistema operacional.
- [x] Usar `Zeroizing` para buffers sensíveis temporários.
- [x] Zerar plaintext de key-check e chaves inválidas em caminhos de erro.

## Checklist de testes de paridade

- [x] Consumir fixtures compartilhadas em `shared/interop-fixture.json`.
- [x] Validar derivação e key-check.
- [x] Validar wrap/unwrap.
- [x] Validar decrypt de bloco.
- [x] Validar AAD e rejeição de adulteração.
- [x] Validar parâmetros inválidos e round-trip Rust.
- [x] Testes de interoperabilidade registrados no core.
- [ ] Executar novamente interop no ambiente de release após cada alteração criptográfica.
- [ ] Incluir vetores de regressão versionados para qualquer bug encontrado em produção.

## Critérios de aceite

- Rust abre dados produzidos pelo TypeScript e vice-versa.
- Alterações de AAD, nonce, tag ou layout causam falha explícita.
- Nenhum segredo é incluído em logs, erros ou snapshots.
- Buffers sensíveis são limpos também em retornos antecipados.

## Evidências e notas

- Implementação em `crates/core/src/crypto.rs`.
- Fixture compartilhada: `shared/interop-fixture.json`.
- Não alterar algoritmos ou parâmetros sem plano de migração de dados.
