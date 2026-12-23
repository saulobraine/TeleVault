# Auditoria de journals de publicação — execução bloqueada

**Data:** 2026-12-21  
**Worktree:** `network-connectivity-resilience`  
**Branch:** `feat/network-connectivity-resilience`  
**Commit analisado:** `2909e5f`  
**Resultado:** `BLOCKED_G0` — nenhuma inspeção de dados do perfil foi realizada.

## 1. Resumo executivo

A auditoria operacional foi iniciada, mas interrompida no gate G0. A inspeção de processos do Windows identificou instâncias ativas do TeleVault, incluindo o processo principal, subprocessos Electron e o serviço `televault-cfapi.exe`. Também foi identificado um processo de testes Node/npm associado ao worktree.

Como o perfil pode estar em uso e sofrer mutações, não foi enumerado, aberto, copiado nem hasheado qualquer journal, checkpoint ou índice do perfil real. Nenhuma tentativa foi feita para encerrar os processos, contornar locks ou prosseguir apesar do bloqueio.

**Conclusão:** não há evidência operacional suficiente para classificar qualquer journal real. Nenhum registro pode ser considerado órfão, abandonado, reconciliável ou seguro para limpeza com base nesta execução.

## 2. Escopo e segurança

- A análise foi limitada ao worktree e aos arquivos-fonte/documentação do projeto.
- Não foram executados comandos de startup, recuperação, reconciliação, cleanup, upload ou download.
- Não houve chamadas Telegram/MTProto, WebDAV ou rede.
- Não houve leitura ou alteração de dados do perfil.
- Não houve exclusão, renomeação ou escrita em journals/checkpoints/índice.
- O relatório registra somente informações técnicas necessárias e não contém credenciais ou conteúdo do usuário.

## 3. Gate G0

| Verificação | Resultado | Evidência |
|---|---|---|
| Worktree correto | PASS | Raiz confirmada como `network-connectivity-resilience` |
| Branch correta | PASS | `feat/network-connectivity-resilience` |
| Commit de referência | PASS | `2909e5f` |
| Worktree sem alterações preexistentes | PASS | Apenas o plano de auditoria não rastreado já solicitado pelo usuário |
| Aplicativo encerrado | **FAIL** | Processos TeleVault/Electron e `televault-cfapi.exe` ativos |
| Outros processos capazes de interferir encerrados | **FAIL** | Processo npm/Node de testes do worktree ativo |
| Estabilidade do perfil demonstrada | NOT VERIFIED | Não foi possível demonstrar enquanto os processos estavam ativos |
| Autorização para leitura do perfil real | NOT ACTIONABLE | Não se tentou acessar os dados sem satisfazer os gates anteriores |

O gate G0 exige aplicação e processos relevantes encerrados. A execução foi interrompida imediatamente após detectar o bloqueio.

## 4. Descobertas estáticas no código

A leitura estática dos arquivos-fonte identificou os seguintes contratos. Estes são caminhos lógicos derivados do código; não foram usados para abrir dados reais.

| Artefato | Caminho relativo ao diretório de dados | Formato/contrato |
|---|---|---|
| Journals de publicação | `telegram-publications/` | Um arquivo por operação, nome `<sha256(operationId)>.publication.json` |
| Checkpoints de upload WebDAV | `temp/checkpoints/` | JSON por `reqPath`, nome SHA-256 com extensão `.json` |
| Checkpoints de partes Telegram | `telegram-upload-parts/` | JSON versão 2, nome SHA-256 do escopo fileId/owner/dcId com extensão `.part-cp.json` |
| Índice local canônico | `indice.json` | Índice local lido pelo `IndexStore` |

A resolução padrão do diretório de dados instalado passa por `resolveDataDir(userData)`, que acrescenta a pasta `dados` ao diretório `userData`. Builds portáteis usam o diretório portátil e a pasta de dados configurada pelo produto. A instância em execução expôs um diretório `user-data-dir` do aplicativo, mas seu caminho absoluto foi omitido deste relatório.

### 4.1 Journal

O schema de publicação atual é versão 1 e exige:

- `operationId`, `randomId`, `ownerId`;
- `ownerFingerprint` e `peerFingerprint` SHA-256;
- `state` em `pending | confirmed`;
- `msgId` positivo quando `confirmed`;
- `updatedAt`;
- `partCheckpoint` opcional, contendo `fileId`, `ownerId` e `dcId`.

O parser rejeita estrutura ou campos obrigatórios inválidos. O método de listagem ignora entradas não reconhecidas e preserva arquivos inválidos; uma auditoria deve inventariá-los separadamente em vez de assumir que a lista de válidos representa todos os arquivos.

### 4.2 Checkpoint WebDAV

O checkpoint versão 1 contém `reqPath`, `fileId`, parâmetros de tamanho/conteúdo, envelope de chave e lista de partes. Cada parte contém `partIndex`, `msgId`, tamanhos e referência de chat opcional.

O parser da aplicação não expõe os registros inválidos através de `listAll()`; a auditoria operacional deve contar e classificar arquivos rejeitados separadamente, sem chamar métodos de persistência.

### 4.3 Regra de correlação atual

A reconciliação extrai `fileId` e `partIndex` do padrão `<fileId>:part:<partIndex>` em `operationId`. Compara:

- checkpoint: `checkpoint.fileId` e par exato `partIndex + msgId`;
- índice: `node.fileId` e `node.parts[partIndex].msgId`.

A rotina de startup pode chamar `completePublication()` quando encontra evidência. Portanto, ela não é apropriada para a auditoria. O relatório futuro deve fazer a correlação diretamente em modo somente leitura e jamais invocar a rotina de reconciliação.

**Limitação importante:** o contrato atual de reconciliação não compara `publicationId` como campo independente nem verifica owner/fingerprints contra checkpoint/índice. Esses atributos devem ser registrados na auditoria, mas não podem ser tratados como prova cruzada quando as fontes não os carregam.

## 5. Resultado operacional

Nenhum diretório de dados foi enumerado. Consequentemente:

| Métrica | Resultado |
|---|---:|
| Journals inventariados | N/A |
| Journals confirmados | N/A |
| Journals pendentes | N/A |
| Journals estruturalmente inválidos | N/A |
| Checkpoints válidos/inválidos | N/A |
| Evidências no índice | N/A |
| Classificações atribuídas | 0 |
| Arquivos alterados pela auditoria | 0 |
| Arquivos removidos pela auditoria | 0 |

N/A significa não observado — não significa zero ocorrências.

## 6. Integridade

Não foram calculados hashes nem metadados antes/depois dos arquivos operacionais, pois isso exigiria acesso ao perfil bloqueado. Nenhuma operação de escrita foi executada pelo procedimento de auditoria. A integridade dos dados operacionais permanece não verificada, não presumida.

## 7. Próximos passos necessários

1. Encerrar normalmente o TeleVault pela interface, incluindo o serviço de sincronização associado, e aguardar o encerramento completo dos subprocessos.
2. Aguardar a conclusão ou encerramento autorizado do processo de testes Node/npm identificado.
3. Reexecutar a verificação de processos e confirmar que não há processos TeleVault/Electron/CFAPI nem processos de teste capazes de tocar no perfil.
4. Confirmar uma janela de leitura estável e o perfil de dados pretendido.
5. Recomeçar pela Fase A do plano, coletando inventário e metadados antes de abrir qualquer conteúdo.
6. Se qualquer processo reaparecer ou houver indício de mutação, interromper novamente.

Não encerrar processos à força como parte desta auditoria. Após a nova janela segura, executar a correlação de journals, checkpoints e índice e produzir um relatório operacional completo.

## 8. Decisão

**Execução parcial; auditoria operacional não concluída.** O único resultado válido desta rodada é o bloqueio preventivo no gate G0 e a identificação estática dos contratos de persistência. Todos os journals reais devem permanecer preservados. Nenhuma recomendação de ack, reconciliação ou limpeza é autorizada por este relatório.
