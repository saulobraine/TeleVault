# Resiliência de conectividade

## Objetivo

Evitar que uploads e downloads do TeleVault continuem disparando operações remotas durante uma indisponibilidade real da internet. As transferências devem aguardar em um limite seguro, preservar o progresso confirmado e continuar quando a conectividade voltar.

## Monitor

O `ConnectivityMonitor` é criado pelo `Engine`, iniciado no bootstrap e encerrado no shutdown. Ele consulta dois endpoints HTTPS independentes:

- Google: `https://www.google.com/generate_204`
- Cloudflare: `https://www.cloudflare.com/cdn-cgi/trace`

Parâmetros padrão:

- Intervalo: 10 segundos.
- Timeout por endpoint: 4 segundos.
- Indisponível após 3 ciclos consecutivos sem resposta de ambos os endpoints.
- Recuperado após 2 ciclos consecutivos com ao menos um endpoint acessível.

Estados:

| Estado | Significado | Transferências |
| --- | --- | --- |
| `unknown` | Ainda sem uma medição | Permitidas até haver evidência suficiente |
| `online` | Ambos os endpoints respondem | Permitidas |
| `unstable` | Apenas um endpoint responde ou há falha transitória | Permitidas, com estado visível |
| `offline` | Ambos falham pelo limiar configurado | Pausadas |
| `stopped` | Engine encerrado | Gate rejeita esperas pendentes |

Uma falha isolada não pausa a aplicação. A recuperação também usa histerese para não alternar entre pausado e ativo em uma conexão oscilante.

## Integração das transferências

- O `DriveServer` recebe o gate do Engine e o aplica antes de solicitar novos blocos remotos em downloads e antes de enviar partes de uploads.
- O gate é aguardável e cancelável. Se o cliente cancelar ou fechar a transferência enquanto ela aguarda, a espera é liberada.
- O tracker publica `connectivityPaused`; a interface exibe “Aguardando conexão”, sem confundir a pausa automática com a pausa manual.
- `TelegramStorage` recebe o mesmo gate para uploads diretos (por exemplo, publicação do índice), leituras de blocos remotos fora do fluxo WebDAV e downloads do índice. Erros de transporte em leitura usam backoff exponencial limitado e voltam a consultar o gate antes da próxima tentativa. Consultas curtas de metadados não ficam estacionadas pelo gate.
- A retomada ocorre nos limites entre partes/blocos. Não é necessário reiniciar a transferência inteira quando os checkpoints existentes permitem continuar.

## Segurança de retry e checkpoints

- Falhas de rede reconhecidas enquanto o monitor está offline aguardam a recuperação e retomam a parte lógica pendente.
- O checkpoint só confirma partes que concluíram com sucesso; progresso não confirmado não é contabilizado como concluído.
- Cada publicação lógica tem `publicationId` estável e um `randomId` MTProto persistido atomicamente em `telegram-publications/`. O `SendMedia` explícito reutiliza esse mesmo identificador em qualquer recuperação; chamadas intencionais independentes recebem IDs diferentes.
- O journal registra o owner Telegram, fingerprint SHA-256 da identidade da sessão/token e fingerprint do peer de destino (sem persistir credenciais). Após reinício, a publicação retorna à mesma conta e ao mesmo destino; se a credencial ou o destino tiver mudado, a operação falha fechada em vez de trocar silenciosamente de conta.
- O caminho alternativo de upload também faz `uploadFile` + `messages.SendMedia` com o `randomId` do journal; não usa `sendFile` para publicar diretamente.
- `uploadFile` aceita entidades nativas de caption do Telegram como argumento opcional e as encaminha intactas a `messages.SendMedia`. Os offsets são validados em unidades UTF-16 contra o texto efetivamente enviado (após o limite de 1000 unidades); entidades inválidas falham antes de adquirir owner ou iniciar upload. Os chamadores atuais WebDAV e backup de índice continuam usando captions simples.
- Em resultado ambíguo (`TIMEOUT`, `ECONNRESET`, socket fechado), não há fallback bot -> principal. Uma nova tentativa da mesma operação reutiliza o `randomId`, permitindo que o Telegram deduplique a publicação.
- Para partes grandes, o checkpoint MTProto é mantido até a publicação estar confirmada e o checkpoint WebDAV com `msgId` estar salvo. A confirmação final remove o checkpoint de partes e o journal. Se houver reinício entre o envio e o checkpoint WebDAV, a recuperação reaproveita as partes e a identidade da publicação.
- No startup desktop/headless, arquivos temporários abandonados das gravações atômicas do journal e dos checkpoints de partes com mais de 24h são removidos. Registros `.publication.json` e `.part-cp.json` nunca são apagados por idade.
- No startup WebDAV, journals confirmados são reconciliados com os checkpoints persistidos ou com o índice canônico já commitado. O ack só ocorre quando há correspondência única de `fileId`, `partIndex` e `msgId`; ausência, divergência ou ambiguidade preserva o journal e gera diagnóstico. O resumo separa IDs inválidos, evidência ambígua e ausência total de evidência durável; a rotina é audit-only para registros sem prova e nunca os remove por idade.
- Timeout de parte MTProto continua sem retry imediato no worker. A retomada externa passa pelo fluxo de checkpoint e só ocorre quando o monitor confirmou recuperação.
- `Request Payload is too big` continua sendo erro de protocolo/tamanho, não falha de conectividade; o fallback de conexão única não deve mascará-lo.

## Diagnóstico e interface

O snapshot de conectividade é exposto em `Engine.state().connectivity`, com estado, instante da última medição, contadores e resultado individual dos endpoints. A interface diferencia internet indisponível, rede instável e sessão Telegram, e as linhas de transferência identificam quando aguardam a reconexão.

Os logs de worker agora procuram `code`, `errorMessage` e `message` também em `cause`, `error`, `originalError` e `innerError`, limitando a profundidade e protegendo contra ciclos. Isso evita diagnósticos vazios quando GramJS encapsula a exceção.

## Limitações conhecidas

Os endpoints públicos medem conectividade geral, não garantem disponibilidade do Telegram. A sessão do Telegram continua sendo diagnosticada separadamente pelo estado do Engine e pelos erros MTProto. Se a internet pública estiver acessível, mas apenas os DCs do Telegram estiverem indisponíveis, o gate geral não declara a internet offline; os mecanismos de reconexão/retry do Telegram continuam responsáveis por esse caso.

Não há dependência de ICMP/ping, não se altera criptografia, formato de índice ou estrutura dos checkpoints.

## Testes

Cobertura automatizada em:

- `connectivity-monitor.test.js`: histerese, transições, espera e cancelamento.
- `connectivity-transfer-gate.test.js`: pausa e retomada de uploads na mesma parte.
- `connectivity-telegram-gate.test.js`: uploads diretos e leituras de blocos Telegram.
- `download-backstop.test.js`: download aguarda o gate antes da leitura remota.
- `upload-error-diagnostics.test.js`: extração de erros aninhados e ciclos.
- `put-part-retry-park.test.js`: checkpoints e retomada de partes.
- `p0-send-media-transient-error-text.test.js`: `randomId` explícito, resultado ambíguo sem fallback, fallback simples idempotente e `FLOOD_WAIT` com o mesmo identificador.
- `upload-publication-journal.test.js`: persistência após reinício, confirmação/ack, IDs distintos para operações intencionais, journal corrompido fail-closed, retenção do checkpoint de partes até o ack e classificação de journals sem evidência/ambíguos.
- `p0-send-media-transient-error-text.test.js`: preservação de entidades Telegram de caption e validação de offsets UTF-16 antes do upload.
