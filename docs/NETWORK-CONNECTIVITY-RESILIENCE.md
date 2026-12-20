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
- Uma falha durante a publicação final `SendMedia` pode ter resultado remoto ambíguo. Ela é marcada como `isMediaCommitAmbiguous` e não entra em retry automático nem em park manual cego, evitando mensagens duplicadas.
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
- `put-part-retry-park.test.js` e `p0-send-media-transient-error-text.test.js`: checkpoints e proteção contra duplicação de publicação.
