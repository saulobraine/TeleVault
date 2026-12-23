# Plano — Auditoria somente leitura de journals de publicação órfãos

**Worktree:** `worktrees/network-connectivity-resilience`  
**Branch esperada:** `feat/network-connectivity-resilience`  
**Escopo:** primeira etapa de encerramento — investigação operacional dos journals Telegram confirmados sem checkpoint WebDAV nem evidência no índice canônico.  
**Modo:** somente leitura.  
**Data:** 2026-12-21

## 1. Objetivo

Identificar e classificar, em um perfil real do TeleVault, journals de publicação Telegram que estejam no estado `confirmed`, mas não tenham checkpoint WebDAV nem correspondência inequívoca no índice canônico.

A auditoria deve responder, com evidências verificáveis:

1. Quantos journals confirmados existem no perfil examinado?
2. Quantos têm checkpoint correspondente, índice correspondente, ambos ou nenhuma evidência?
3. Para os sem evidência, há sinais suficientes para classificá-los como operações abandonadas, operações ainda não indexadas ou casos inconclusivos?
4. Há divergências de `publicationId`, `fileId`, `partIndex`, `msgId`, owner, fingerprint de conta ou peer?
5. Qual ação segura deve ser tomada depois — se alguma — sem apagar evidências prematuramente?

**Resultado esperado:** relatório operacional rastreável, com classificação por journal e recomendação. Esta etapa não corrige, confirma manualmente, remove, reconcilia nem reenvia publicações.

## 2. Contexto técnico e invariantes

O fluxo de idempotência persiste a identidade da publicação e seu `randomId` antes de chamar `messages.SendMedia`. A confirmação do journal deve permanecer até que o consumidor registre checkpoint durável; a reconciliação automática só pode reconhecer evidência única e exata.

Invariantes obrigatórios durante a auditoria:

- Journal confirmado sem prova durável correspondente **não é lixo**.
- Ausência de checkpoint/índice não prova que a publicação foi abandonada.
- Divergência de `msgId`, `fileId`, `partIndex`, conta ou peer é inconclusiva e deve preservar o journal.
- Evidência duplicada ou ambígua nunca autoriza limpeza.
- Não gerar novo `randomId`, não chamar Telegram e não tentar recuperar/publicar operações.
- Não executar rotina de startup que reconcilie ou limpe journals.
- Não alterar timestamps, permissões, nomes, conteúdo ou metadados dos arquivos examinados.

## 3. Limites e proibições

### Permitido

- Localizar o diretório de perfil e os diretórios de persistência por inspeção de configuração/código.
- Listar arquivos e metadados do filesystem.
- Abrir e analisar cópias em memória ou cópias forenses explicitamente identificadas, desde que a cópia não substitua nem altere a origem.
- Validar JSON/schema e calcular fingerprints/hash localmente, sem transmitir dados.
- Cruzar journals com checkpoints e índice canônico em modo estritamente leitura.
- Registrar resultados agregados e identificadores técnicos redigidos.

### Proibido

- Iniciar o aplicativo, DriveServer, workers ou qualquer rotina de startup.
- Executar `npm start`, `electron .`, scripts de recuperação, reconciliação, cleanup ou comandos que abram o perfil em modo escrita.
- Executar qualquer upload, download, chamada Telegram/MTProto, WebDAV ou teste de integração real.
- Invocar `ack`, `remove`, `cleanup`, `reconcile`, `prune`, `rename`, `writeFile` ou equivalente sobre os dados examinados.
- Apagar journals, checkpoints, temporários ou logs, mesmo que pareçam antigos.
- Copiar tokens, credenciais, auth keys, conteúdo de arquivos do usuário ou dados pessoais para o relatório.
- Alterar qualquer outro worktree, stash ou branch.

Se não for possível garantir modo somente leitura, interromper a auditoria e registrar o bloqueio.

## 4. Pré-condições e preparação

1. Confirmar worktree e branch autorizados.
2. Confirmar que o worktree está limpo; não misturar a auditoria com alterações de código.
3. Ler a documentação de conectividade e o plano atual.
4. Identificar no código:
   - resolução do diretório persistente do perfil;
   - schema e versão do publication journal;
   - padrão de nomes dos arquivos;
   - campos usados para identidade e estado;
   - formato e resolução dos checkpoints WebDAV;
   - formato do índice canônico;
   - regra exata usada pela reconciliação no startup.
5. Identificar o perfil real explicitamente autorizado para inspeção. Não presumir que o perfil ativo é seguro para ler enquanto o aplicativo está aberto.
6. Confirmar que nenhum processo do TeleVault está usando o perfil. Se houver processo ativo, não contornar locks nem ler arquivos potencialmente em mutação; interromper e solicitar janela segura.
7. Registrar data/hora, versão do aplicativo, branch/commit e identificação não sensível do perfil.

**Gate G0:** só prosseguir se o perfil e o escopo estiverem identificados, o aplicativo estiver fechado e houver garantia razoável de estabilidade dos arquivos.

## 5. Procedimento de auditoria

### Fase A — Inventário sem abrir conteúdo

- Enumerar somente os diretórios esperados de journals, checkpoints, índice e logs relevantes.
- Registrar caminho relativo, tamanho, data de modificação e tipo de arquivo.
- Separar journals confirmados, pendentes, inválidos e temporários.
- Identificar temporários de escrita atômica sem removê-los.
- Registrar falhas de acesso, arquivos em uso, symlinks/reparse points e entradas inesperadas.

**Saída A:** inventário bruto redigido e contagens por categoria.

### Fase B — Validação estrutural dos journals

Para cada journal:

- Fazer parse sem regravar o arquivo.
- Validar schema/versão e campos obrigatórios.
- Extrair apenas os campos necessários à correlação:
  - `publicationId`;
  - estado;
  - `randomId` em representação segura (hash/últimos caracteres, nunca despejo integral se não necessário);
  - owner lógico;
  - fingerprint da identidade da conta;
  - fingerprint do peer;
  - `msgId`, quando confirmado;
  - vínculo com `fileId` e `partIndex`, quando aplicável;
  - timestamps e versão do schema.
- Marcar journal inválido, incompleto, duplicado ou com campo inesperado.
- Não tentar corrigir JSON ou inferir campos ausentes.

**Saída B:** tabela de journals estruturalmente válidos e inválidos, com IDs pseudonimizados.

### Fase C — Correlação com checkpoints

- Enumerar checkpoints sem acionar código de startup.
- Validar cada checkpoint pelo schema já existente.
- Correlacionar por identidade completa da operação, incluindo `fileId` + `partIndex` + `msgId` e `publicationId`, conforme o contrato real.
- Distinguir correspondência exata, divergência, duplicidade e ausência.
- Não considerar apenas nome de arquivo, tamanho ou timestamp como prova de correspondência.

**Saída C:** matriz journal → checkpoint, com resultado e campos que sustentam a decisão.

### Fase D — Correlação com índice canônico

- Ler o índice em modo read-only e validar sua estrutura/autenticidade pelo mecanismo já previsto, sem reconstruir ou salvar.
- Identificar referências à publicação usando os campos canônicos reais.
- Exigir correspondência inequívoca de `fileId`, `partIndex` e `msgId`, além dos demais vínculos disponíveis no contrato.
- Registrar se o índice está íntegro, incompleto, em versão antiga ou indisponível.
- Se houver mais de uma correspondência plausível, classificar como ambígua.

**Saída D:** matriz journal → índice, com evidência exata ou motivo da ausência/divergência.

### Fase E — Classificação conservadora

Classificar cada journal em exatamente uma categoria:

| Categoria | Critério | Ação nesta etapa |
|---|---|---|
| `CHECKPOINT_MATCH` | checkpoint válido prova a mesma operação e `msgId` | Registrar; nenhuma mutação |
| `INDEX_MATCH` | índice canônico válido prova a mesma operação e `msgId` | Registrar; nenhuma mutação |
| `BOTH_MATCH` | checkpoint e índice provam a mesma operação | Registrar; nenhuma mutação |
| `NO_EVIDENCE` | nenhum dos dois contém evidência correspondente | Preservar; investigar contexto |
| `MISMATCH` | há evidência, mas algum identificador diverge | Preservar; inconclusivo |
| `AMBIGUOUS` | múltiplas correspondências ou fontes conflitantes | Preservar; inconclusivo |
| `INVALID_JOURNAL` | journal não passa validação estrutural | Preservar; investigar formato/corrupção |
| `SOURCE_UNAVAILABLE` | checkpoint/índice não pode ser lido ou validado | Preservar; auditoria incompleta |

Para `NO_EVIDENCE`, procurar apenas evidência local não destrutiva: logs de operação, checkpoints históricos preservados, snapshots/backup do índice e registros de execução já existentes. Não usar rede nem consultar Telegram nesta etapa.

Não classificar como abandonado somente por idade, ausência de arquivo temporário ou ausência no índice atual. A classificação “abandonado” exige evidência independente e documentada de que a operação foi encerrada sem publicação pendente. Na falta dela, manter como inconclusivo.

**Saída E:** classificação individual e justificativa auditável.

### Fase F — Revisão cruzada e relatório

- Recontar journals por estado e categoria.
- Verificar se cada journal inventariado recebeu exatamente uma classificação.
- Verificar se nenhuma fonte foi alterada: comparar metadados e hashes antes/depois quando viável.
- Separar fatos observados, inferências e hipóteses.
- Listar bloqueios e limitações da amostra.
- Produzir recomendações para uma etapa futura, sem executá-las.

## 6. Formato do relatório

Salvar relatório em documentação de auditoria, sem dados sensíveis, contendo:

1. Identificação do ambiente e commit analisado.
2. Escopo, horário e método de acesso.
3. Confirmação explícita de somente leitura.
4. Totais de journals por estado/schema.
5. Totais por categoria de classificação.
6. Uma linha por journal com identificador pseudonimizado, categoria, evidência e justificativa.
7. Divergências e fontes indisponíveis.
8. Verificação de integridade antes/depois.
9. Riscos residuais e questões não respondidas.
10. Recomendação por categoria: preservar, investigar mais, ou avaliar reconciliação em plano separado.

Não incluir tokens, auth keys, conteúdo de mensagens, nomes de arquivos pessoais, caminhos absolutos do perfil ou conteúdo de arquivos do usuário. Usar caminhos relativos e fingerprints pseudonimizados.

## 7. Critérios de aceite

A etapa só pode ser marcada como concluída quando:

- [ ] Perfil real e janela de inspeção foram identificados.
- [ ] Aplicativo/processos que poderiam modificar o perfil estavam encerrados.
- [ ] Diretórios e schemas foram identificados a partir do código/documentação.
- [ ] Todos os journals encontrados foram inventariados.
- [ ] Todos os journals foram validados estruturalmente ou explicitamente marcados como inválidos.
- [ ] Checkpoints e índice foram correlacionados por identificadores exatos, não por heurísticas frágeis.
- [ ] Cada journal recebeu exatamente uma categoria.
- [ ] Nenhum journal/checkpoint/índice foi alterado ou removido.
- [ ] Hashes/metadados de integridade não indicam alteração pela auditoria.
- [ ] Relatório não contém segredos nem dados pessoais.
- [ ] Casos sem prova permanecem preservados e são explicitamente inconclusivos.
- [ ] Revisão final confirma que nenhuma ação de reconciliação ou publicação foi executada.

## 8. Entregáveis

- `docs/audits/publication-journal-orphans-<data>.md`: relatório final redigido.
- Inventário agregado de arquivos por categoria, sem conteúdo sensível.
- Matriz de correlação journal/checkpoint/índice.
- Lista de casos inconclusivos que precisam de decisão posterior.
- Atualização deste plano e do plano principal, sem marcar pendências seguintes como concluídas.

## 9. Riscos e respostas

| Risco | Resposta |
|---|---|
| Perfil ativo ou arquivos mudando durante leitura | Abortar; reagendar com aplicativo fechado |
| Journal sem checkpoint/índice | Preservar; não inferir abandono |
| Índice corrompido/incompleto | Não reconstruir; marcar fonte indisponível |
| Identificadores divergentes | Marcar `MISMATCH`; não reconciliar |
| Evidência duplicada | Marcar `AMBIGUOUS`; preservar |
| Dados sensíveis no relatório | Redigir/pseudonimizar; revisão antes de salvar |
| Ferramenta abre arquivo em modo escrita | Não usar; trocar por inspeção read-only verificável |

## 10. Fora do escopo

- Corrigir journals inválidos.
- Remover journals antigos ou temporários.
- Executar reconciliação ou ack.
- Reenviar, confirmar ou consultar mensagens no Telegram.
- Modificar o algoritmo de idempotência.
- Alterar código, testes, documentação operacional de produto ou dados do perfil.
- Autorizar limpeza automática de journals.

## 11. Próxima decisão após a auditoria

Ao final, apresentar os resultados e pedir decisão explícita antes de qualquer ação mutável. A etapa seguinte deverá ser planejada separadamente para cada grupo:

- correspondências exatas: avaliar se a reconciliação existente pode ser aplicada com segurança;
- sem evidência: manter preservado até obter prova adicional;
- divergentes/ambíguos/inválidos: análise técnica específica, sem limpeza automática.

## 12. Registro da primeira tentativa — 2026-12-21

- [x] Worktree, branch e commit de referência confirmados.
- [x] Schemas e caminhos lógicos de journal, checkpoint e índice identificados por leitura estática.
- [ ] Gate G0: perfil estável e processos encerrados — **bloqueado**; foram encontrados processos ativos do TeleVault/Electron, serviço CFAPI e processo Node/npm de testes.
- [ ] Inventário e correlação dos dados reais — não iniciados, para preservar o modo somente leitura.
- [x] Relatório de execução bloqueada criado em `docs/audits/publication-journal-orphans-2026-12-21.md`.

A auditoria deve ser retomada na Fase A somente após encerramento normal dos processos e nova confirmação de estabilidade. Não encerrar processos à força como parte desta tarefa.

**Regra de encerramento:** relatório concluído não significa journals limpos. O sucesso desta etapa é conhecer o estado real sem alterar ou perder evidências.
