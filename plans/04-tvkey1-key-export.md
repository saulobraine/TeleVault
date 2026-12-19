# Etapa 04 — Exportação e importação TVKEY1

**Status:** Implementada.
**Objetivo:** garantir compatibilidade segura dos formatos de exportação/importação de chaves, incluindo formato direto e protegido por senha.

## Contrato e segurança

- Exportação direta com masterKey Base64 e metadados sanitizados.
- Exportação protegida: scrypt + AES-256-GCM.
- AAD: `televault:keyexport:v1`.
- Limite de entrada: 1 MiB.
- Validar versão, parâmetros scrypt, IV, tag e key-check do vault.
- Não deixar cópias temporárias de masterKey em strings/JSON comuns.

## Checklist de implementação

- [x] Implementar exportação direta.
- [x] Implementar exportação protegida por senha.
- [x] Implementar importação dos dois formatos.
- [x] Validar limite de 1 MiB.
- [x] Validar versão e parâmetros scrypt.
- [x] Validar tamanho de IV/tag e integridade GCM.
- [x] Validar masterKey contra keyCheck antes de retornar.
- [x] Proteger chaves e plaintexts temporários com `Zeroizing`.
- [x] Desserializar masterKey em `SecretString(Zeroizing<String>)`.
- [x] Evitar `serde_json::Value` intermediário contendo chaves.
- [x] Limpar buffers nos caminhos de erro e retornos antecipados.

## Checklist de interoperabilidade

- [x] Criar script `npm run rust:interop:key`.
- [x] Validar exportação/importação direta Rust ↔ TypeScript.
- [x] Validar exportação/importação protegida Rust ↔ TypeScript.
- [ ] Executar interop em CI para cada release candidate.
- [ ] Adicionar vetores de regressão para formatos inválidos/adulterados.

## Critérios de aceite

- Arquivos exportados por qualquer runtime são importados pelo outro.
- Senha incorreta, tag inválida, versão desconhecida e keyCheck divergente são rejeitados.
- Nenhuma chave aparece em logs ou buffers não protegidos além do tempo estritamente necessário.

## Evidências e notas

- Implementação em `crates/core/src/key_export.rs`.
- Interop: `scripts/test-rust-key-interop.cjs`.
