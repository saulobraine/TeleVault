# sweep-orphans — invocação segura

Partes substituídas no Telegram viram órfãs quando uma publicação troca o
índice. Desde o P1-2 elas **nunca** são apagadas inline no publish (raça com
outro escritor); são jornalizadas (`orphan-deletes.json`) e apagadas por um
sweep posterior que re-deriva a referência do índice remoto vigente.

## Invocação (manual, padrão)

```bash
# dry-run (default): não constrói runtime, não apaga nada, exit 0
televault-cli sweep-orphans <syncRoot>

# execução explícita: apaga apenas o que segue não-referenciado
televault-cli sweep-orphans <syncRoot> --execute
```

- Sem `--execute`, nada é deletado: o journal fica byte a byte intacto.
- Com `--execute`, o runtime relê o índice remoto (`findLatestIndex(null)`)
  imediatamente antes de deletar e só apaga candidatos ainda
  não-referenciados naquela leitura; o que segue referenciado (ou falhou)
  permanece no journal para o próximo sweep.
- Nunca roda sozinho: sync/upload/download não chamam o sweep em nenhum caminho.

## Agendamento (opcional, wrapper externo)

Não há scheduler embutido no CLI de propósito. Quem agenda é o sistema
operacional (Task Scheduler / cron / systemd-timer), chamando o comando
acima. Recomendado:

1. Rodar primeiro o **dry-run** e inspecionar o journal.
2. Rodar `--execute` fora do horário de syncs concorrentes.
3. Nunca dois sweeps no mesmo SyncRoot ao mesmo tempo (o journal é
   serializado por processo; instâncias concorrentes releem a referência,
   então o pior caso é trabalho duplicado — ainda assim, evite).

## Guarda anti-referenciado

A guarda é estrutural, não temporal: mesmo com escritor concorrente
publicando entre a leitura da referência e o `deleteMessages`, o sweep só
apaga partes que a leitura fresca já considerava órfãs. Uma parte que o
remoto mais novo voltou a referenciar **depois** da leitura é o resíduo
TOCTOU conhecido (Telegram não tem CAS server-side no índice); ele é
mitigado pelo desenho journal+sweep: partes recém-jornalizadas só são
apagadas em sweep posterior, nunca na mesma execução que as substituiu.
