# syncinfo-folder-error-contract — erro por pasta no syncInfo

Contrato de segurança (Cipher) para o erro efêmero por pasta publicado em
`syncInfo.errosPorPasta`. O Engine mantém o catálogo allowlist e a classificação
`kind`, e as superfícies de UI consomem apenas os campos sanitizados. Esta nota
define o contrato no padrão do `syncInfo` atual
(`src/engine/index-sync-coordinator.ts`, campos `faltantesSync`/`mergeBlocked`
com `null` para vazio).

## Forma exata

Adicionar ao retorno de `syncInfo()`:

```ts
errosPorPasta: Record<string, FolderSyncError> | null; // null quando vazio

interface FolderSyncError {
  code: FolderSyncErrorCode; // união fechada abaixo, estável
  kind: 'conflict' | 'error'; // classificação explícita para a UI, sem inspecionar code
  retryable: boolean; // true somente para falhas seguras de retentativa
  message: string;           // mensagem do catálogo fixo do produtor (ver regra)
  at: number;                // epoch ms da última ocorrência
  count: number;             // ocorrências na rodada atual (≥1, teto 9999)
}

type FolderSyncErrorCode =
  | 'sync-paused'              // job recusado pela pausa global (SyncPausedError)
  | 'merge-conflict-blocked'  // merge contestado travou a publicação (blocked)
  | 'remote-index-locked'     // índice remoto cifrado sem a chave (locked)
  | 'verify-mismatch'         // VERIFY do produtor reprovou o arquivo
  | 'io-failed'               // leitura/escrita falhou (disco, rede, helper)
  | 'job-failed'              // job da pasta falhou sem causa tipada conhecida
  | 'unknown';                // último recurso tipado; nunca erro cru
```

- Chave: a `chave` da pasta (mesma identidade de `pastas[]` e de
  `pausarPasta(chave)`/`reativarPasta(chave)`), nunca título legível.
- Ciclo de vida: nasce na primeira falha tipada da pasta numa rodada; atualiza
  `at`/`count` em repetições do mesmo código; é substituída se o código muda;
  a chave sai no próximo sync bem-sucedido da pasta; o mapa inteiro volta a
  `null` quando esvazia. Estado efêmero de runtime no coordinator (como
  `mergeBlocked`/`faltantesSync`) — não persiste no índice nem no config.

## Regra de sanitização (normativa)

1. `code` sai de uma tabela allowlist no produtor: erros tipados conhecidos
   (`SyncPausedError`, estado de merge bloqueado, resultado locked, tokens
   `fail:<code>` do protocolo do produtor) mapeados explicitamente; qualquer
   outra exceção vira `'unknown'`. União fechada: código novo entra por
   append, nunca renomeia os existentes.
2. `message` vem de um catálogo constante em PT, indexado pelo `code`, num
   único lugar do coordinator. É proibido interpolar: texto de exceção cru
   (`err.message`), caminho absoluto (SyncRoot, TEMP, helper), nome de
   arquivo, conteúdo de stderr/stdout, ou qualquer segredo (token, chave,
   senha, sessão). O renderer exibe `message` como veio do catálogo e não tem
   outra fonte de texto de erro.
3. O renderer não inspeciona `code` para decidir comportamento. `kind` é a
   classificação pública: `conflict` somente para `merge-conflict-blocked`,
   `error` para os demais códigos. `retryable` é `true` apenas para
   `verify-mismatch`, `io-failed` e `job-failed`; pausa, conflito, índice
   bloqueado e erro desconhecido não oferecem retentativa automática. A UI
   abre revisão D1 apenas para `kind: 'conflict'`. Nunca renderiza exceção crua.

## Exemplos

Bloqueado (merge contestado travou a pasta):

```json
"errosPorPasta": {
  "/docs": { "code": "merge-conflict-blocked", "kind": "conflict", "retryable": false,
             "message": "Conflito de merge pendente; sincronização travada até resolver.",
             "at": 1765400000000, "count": 1 }
}
```

Falho (job terminou com itens em erro sem causa tipada):

```json
"errosPorPasta": {
  "/fotos": { "code": "job-failed", "kind": "error", "retryable": true,
              "message": "Falha ao sincronizar a pasta.",
              "at": 1765400005000, "count": 3 }
}
```

Pausado: a pausa global continua só no campo global `pausado` do `syncInfo`.
A entrada por pasta com `code: "sync-paused"` e mensagem "Sincronização
pausada." só aparece quando um job daquela pasta foi de fato recusado pela
pausa — nenhuma pasta ganha entrada só porque o flag global ligou.

```json
"errosPorPasta": {
  "/docs": { "code": "sync-paused", "kind": "error", "retryable": false, "message": "Sincronização pausada.",
             "at": 1765400010000, "count": 1 }
}
```

## Dever do produtor (Engine, na implementação)

Uma única função de mapeamento (`errorCodeFor`) alimenta o campo; teste com
erro sintético contendo caminho absoluto e texto de segredo provando que a
saída do `syncInfo` contém só o code tipado e a mensagem do catálogo.
