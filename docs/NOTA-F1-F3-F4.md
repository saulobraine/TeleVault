# Nota de desenho — F1, F3, F4 (decisão do usuário; nada implementado)

Achados da auditoria forense F1 que ficaram fora dos ciclos F2 e residuais por
serem decisão de produto/cripto, não correção mecânica. Cada item traz opções
com custo/risco e recomendação. Aguardando decisão; nenhum código foi alterado
por causa desta nota.

## F1 — Senhas posicionais no log IPC (risco alto)

Evidência: `registerEnveloped` loga os argumentos antes de chamar o handler, e
`redactArgs` (src/main/ipc/ipc-handlers.ts) só mascara campos de objeto. Três
canais passam o segredo como primitivo solto — `vaultExportarChave`,
`entrar` (código 2FA) e `senha` (senha 2FA) — então esses valores entram em
texto claro no arquivo de log, que é exportável pelo recurso de exportar logs.

- **A. Máscara posicional por canal no `registerEnveloped`** (recomendada):
  opção `sensitiveArgs` por canal; índices marcados viram `[redacted]` na
  linha de log. Custo baixo (meio dia com testes); risco baixo; contrato do
  renderer intocado. Residual: canal novo com segredo posicional esquecido —
  mitigar com teste sobre os canais sensíveis conhecidos.
- **B. Argumento-objeto nos três canais**, igual aos demais handlers de cofre.
  Custo médio (preload + pontos de chamada no renderer); risco de churn de
  contrato; resultado mais consistente no longo prazo.
- **C. Denylist por nome de canal** no envelope. Custo mínimo; frágil — canal
  novo com segredo escapa.

Decisão necessária: aprovar A, ou B se preferir consistência total de contrato.

## F3 — Índice local em texto claro em disco (decisão de produto/cripto)

Evidência: `saveNow`/`load` do IndexStore gravam e leem JSON puro
(src/index-store/index-store.ts), enquanto a cópia remota é TVLT1 cifrada. Em
repouso local ficam legíveis nomes, caminhos, estrutura, `wrappedKey`s (estes
seguros) e `meta`; a chave-mestra nunca está no arquivo.

- **A. Cifrar o arquivo local quando houver cofre** (recomendada se metadado
  em repouso estiver no modelo de ameaças): reusar `IndexPayloadCipher`, com a
  chave derivada a partir da cópia do vault já presente no config, e leitura
  por magic no `load` (migra o arquivo claro existente). Custo médio — a
  ordem de abertura muda: listar o drive passa a exigir desbloqueio prévio,
  mudança de UX a validar. Risco médio de regressão de abertura.
- **B. Manter texto claro e aceitar formalmente**: custo zero; proteção real
  fica por conta das ACLs do perfil do usuário. Risco: a premissa de
  "metadados cifrados" deixa de valer para o disco local (exposição em furto
  de disco/perfil).
- **C. Cache sem nomes** (caminhos com hash): rejeitada — quebra a listagem
  pré-desbloqueio e adiciona complexidade alta sem fechar o modelo de ameaças.

Decisão necessária: A (com validação de UX da abertura pós-desbloqueio) ou B
explicitamente aceito e documentado. Não tratar como correção silenciosa.

## F4 — Aceite de índice claro como downgrade (risco médio)

Evidência: `findLatestIndex` (src/telegram/index-backup.ts) aceita a mensagem
de índice em texto claro por maior `msgId`, mesmo com `masterKey` disponível,
sem autenticação alguma; o emissor já se recusa a publicar claro com cofre
configurado. Quem escreve no canal vence a corrida com um índice forjado novo.

- **A. Rejeitar claro quando há `masterKey`** (devolver locked/ambíguo), com
  migração one-time para o índice claro pré-cofre sem `meta.vault` (aceitar
  uma vez e republicar cifrado). Custo baixo-médio; fecha o vetor; o risco é
  a transição legada, mitigado pela migração.
- **B. Preferência estrutural**: o cifrado sempre vence o claro, independente
  de `msgId` (claro só vale pré-cofre e sem irmão cifrado). Custo baixo;
  fecha a corrida quando já existe índice cifrado; residual igual ao legado
  antes do primeiro cifrado.
- **C. Status quo**: custo zero; mantém a injeção por escritor do canal.

Recomendação: B imediato e barato; A com migração na mesma entrega, se o
orçamento permitir. Decisão necessária entre A, B isolado, ou A+B.

---

**Resumo da decisão pedida:** F1 (A/B/C), F3 (A/B), F4 (A, B ou A+B). Até a
decisão, os três achados permanecem abertos exatamente como no relatório F1.
