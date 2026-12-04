# Shared Contracts

Este diretório contém contratos compartilhados entre as implementações desktop (Node.js/Electron) e Android (Kotlin/JVM) do TeleDrive Criptografado.

## `interop-fixture.json`

Fixture de conhecido-resposta (Known-Answer Test) para validar compatibilidade byte-a-byte entre plataformas.

### Especificação Criptográfica

| Componente | Algoritmo | Parâmetros |
|------------|-----------|------------|
| Derivação de chave mestra | scrypt | N=32768, r=8, p=1, salt 32 bytes |
| Chave de arquivo | SHA-256 determinística | — |
| Verificação de chave (key-check) | AES-256-GCM | v=1, IV 12 bytes, tag 16 bytes |
| Envelope de chave de arquivo | AES-256-GCM | v=1, IV 12 bytes, tag 16 bytes |
| Criptografia de índice | AES-256-GCM | IV 12 bytes, tag 16 bytes |
| Criptografia de bloco (1 MiB) | AES-256-GCM | IV 12 bytes, tag 16 bytes, AAD = fileId + partIndex + blockIndex |

### Formatos de Identificador

- **TVLT1** — Cabeçalho de arquivo criptografado (versão 1)
- **TVKEY1** — Envelope de chave de arquivo embrulhada (versão 1)

### Estrutura de Blocos

- Tamanho fixo: **1 MiB** (1.048.576 bytes)
- Cada arquivo é dividido em partes de 1 MiB
- Cada parte = 1 bloco (pode evoluir para multi-bloco no futuro)

### Uso

```bash
# No desktop (Node.js)
npm run test:interop  # valida contra shared/interop-fixture.json

# No Android (Kotlin)
./gradlew :app:test --tests "*InteropFixtureTest*"
```

### Regeneração

Se a especificação criptográfica mudar, regenere com:

```bash
# Desktop
cd apps/desktop && node ../android/tools/gen-interop-fixture.js

# O script escreve em android/app/src/main/assets/interop-fixture.json
# Copie manualmente para shared/interop-fixture.json após validação
```