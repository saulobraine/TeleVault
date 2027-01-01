# Diagnóstico de hidratação Cloud Files

O sidecar solicita intervalos HTTP autenticados ao DriveServer usando Range e o cabeçalho interno X-TeleVault-Hydration: 1. O DriveServer só confirma uma resposta 206 depois de obter e validar todos os bytes do intervalo. Falhas de leitura são devolvidas como JSON estruturado antes do envio dos cabeçalhos, evitando uma resposta HTTP truncada sem diagnóstico.

## Códigos do DriveServer

| Código | HTTP | Significado |
|---|---:|---|
| ENOENT | 404 | Mensagem/mídia remota não encontrada |
| EACCES | 403 | Acesso negado |
| ELOCKED | 423 | Cofre bloqueado durante a leitura |
| FILE_REFERENCE_REFRESH_EXHAUSTED | 502 | Telegram rejeitou a referência mesmo após duas renovações |
| TELEGRAM_TRANSPORT | 502 | Falha transitória de transporte Telegram após esgotar o retry limitado |
| ETRUNCATED | 502 | Telegram retornou menos bytes que o intervalo esperado |
| EINCOMPLETE | 502 | A composição do intervalo no DriveServer não entregou o tamanho exato |
| HYDRATION_FAILED | 502 | Falha não classificada na hidratação |

## Códigos do sidecar

- ACCESS_DENIED: HTTP 401, 403 ou 423.
- NETWORK: falha de conexão, timeout ou HTTP 408/429/500/501/503/504.
- UNSUCCESSFUL: erro de aplicação, resposta inválida, HTTP 502, corpo truncado ou intervalo divergente.
- CANCELLED: callback cancelado pelo Cloud Files.

O texto do evento hydrationError mantém o código upstream quando o DriveServer retorna JSON estruturado. hydrationProgress só avança depois de o sidecar receber o corpo completo e validado de cada janela.

## Diagnóstico de referência Telegram

Os logs estruturados telegram.chunk.attempt e telegram.reference.refresh registram correlationId, msgId, offset, tentativa e alias da conta, sem incluir fileReference, tokens, sessão ou conteúdo. Cada chunk mantém seu próprio orçamento de renovação e migração de DC.

## Limites operacionais

- No máximo duas renovações de metadados por chunk.
- FLOOD_WAIT respeita o tempo enviado pelo Telegram e pode ser cancelado.
- Falhas de transporte e intervalos incompletos têm retry limitado.
- Erros permanentes ou desconhecidos não entram em retry genérico.
- O caminho de hidratação interna aceita intervalos de até 1 MiB; o sidecar solicita janelas de 512 KiB.