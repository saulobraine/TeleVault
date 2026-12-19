# Etapa 10 — Persistência durável, journal e checkpoints

**Status:** Parcial. O journal e o store de partes existem; durabilidade Windows e rotação por idade permanecem pendentes.
**Objetivo:** sobreviver a concorrência entre processos, encerramento abrupto e corrupção de cauda sem aceitar silenciosamente corrupção de dados válidos.

## Escopo técnico

- Journal append-only de snapshots.
- Frames com magic, tamanho, payload e checksum.
- Escrita completa e sync.
- Locks interprocessos advisory.
- Compactação/rotação atômica.
- Store de partes com substituição e validação de identidade.
- Semântica específica de filesystem Windows.

## Checklist de implementação

- [x] Definir frame `TVCP` com tamanho little-endian, JSON e SHA-256.
- [x] Usar `write_all` e `sync_all`.
- [x] Ignorar somente frame final incompleto.
- [x] Rejeitar corrupção em frame completo.
- [x] Remover cauda incompleta antes de nova gravação.
- [x] Impor limite de 16 MiB por snapshot.
- [x] Impor limite de 256 MiB por journal.
- [x] Implementar lock lateral advisory com `fs2`.
- [x] Usar lock exclusivo para save e compartilhado para load.
- [x] Proteger abertura/criação contra concorrência de compactação.
- [x] Implementar compactação via arquivo temporário no mesmo diretório.
- [x] Implementar rotação automática por tamanho (padrão 64 MiB).
- [x] Sincronizar diretório pai em POSIX.
- [x] Implementar store de checkpoint de partes com identidade compatível com TypeScript.
- [x] Persistir checkpoint de partes com arquivo temporário, substituição e `sync_all`.

## Checklist de testes

- [x] Testar concorrência entre instâncias.
- [x] Testar concorrência entre processos independentes.
- [x] Validar que frames não se intercalam nem se perdem.
- [x] Testar cauda final incompleta.
- [x] Rejeitar corrupção de frame completo.
- [x] Testar compactação e rotação por tamanho.
- [ ] Testar queda de processo em cada janela crítica de gravação.
- [ ] Testar queda de energia/recuperação em Windows.
- [ ] Validar atomic replace no filesystem suportado (NTFS e cenários relevantes).
- [ ] Validar persistência da entrada do diretório no Windows.
- [ ] Definir e implementar política de rotação por idade, se necessária operacionalmente.
- [ ] Documentar comportamento em filesystem de rede/removível e excluir suportes não seguros.

## Critérios de aceite

- Corrupção completa nunca é tratada como cauda incompleta.
- Locks são respeitados por todos os escritores/leitores do protocolo.
- Após crash, o último estado íntegro é recuperável sem misturar snapshots.
- A durabilidade Windows é demonstrada por testes no ambiente-alvo.
- SHA-256 é tratado como checksum de corrupção, não como autenticação contra adulteração.

## Bloqueios

- [!] A biblioteca padrão não oferece directory fsync equivalente no Windows; a garantia real de durabilidade precisa ser caracterizada e testada.
- [!] Não declarar durabilidade de produção com base apenas em testes POSIX.
