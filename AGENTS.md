# AGENTS.md — regras de engenharia do TeleVault

Estas regras valem para todo agente que altere este repositório. Não são
sugestões: um diff que as viola é trabalho incompleto.

## 0. Antes de escrever código

1. Rode `npm run check` e `npm test` para conhecer o estado de partida.
2. Leia o arquivo que vai mudar **inteiro**. O projeto tem código que parece
   duplicado e não é (ex.: `src/tuning.ts` e `renderer/modules/options-view.ts`
   mantêm a mesma lista de tamanhos de parte de propósito — um roda no main,
   o outro no renderer, sem bundler compartilhado).
3. Se a mudança toca o sidecar Rust, leia `vendor/televault-cfapi/src/main.rs`
   antes: os callbacks do Windows têm contrato rígido.

## 1. TDD — obrigatório para lógica

Ciclo: **vermelho → verde → refatorar.**

1. Escreva o teste que falha pelo motivo certo.
2. Rode e **veja falhar**. Um teste que nunca falhou não prova nada.
3. Implemente o mínimo para passar.
4. Refatore com o teste verde.

Regras:

- **Não** altere um teste para acomodar um bug. Se o teste falha, primeiro
  decida qual dos dois está errado. Já aconteceu aqui: três testes fixavam o
  teto de 512 KiB em partes de upload — eles estavam errados, e foram
  corrigidos junto com o código.
- Todo bug corrigido ganha um teste de regressão com nome que descreve a falha
  (`_uploadParts sobe acima de 512 KiB quando o arquivo exigiria mais de 4000 partes`).
- Testes de lógica pura não tocam disco, rede, Electron ou o sidecar. Injete
  dependências; use fakes. `tests/cfapi-write-pipeline.test.js` é o modelo.
- Um teste que importa a fonte e verifica que ela **contém** um trecho é aceitável
  só quando não há como exercitar o comportamento (ex.: um callback `unsafe
  extern "system"` que só o Windows chama).

```bash
cd apps/desktop
npm test                 # compila e roda node --test tests/**/*.test.js
node --test tests/foo.test.js   # um arquivo só, durante o ciclo
```

## 2. SOLID

- **S** — uma classe, uma razão para mudar. `Mounter` monta; `DriveServer`
  serve; `Engine` compõe. Não adicione upload dentro do mounter.
- **O** — estenda por injeção, não por `if (platform === ...)` espalhado. O
  `CfApiLifecycle` recebe `fs`, `uploads` e `placeholders`; é por isso que ele
  é testável sem SyncRoot real.
- **L** — um fake deve poder substituir o real. Se o teste precisa de um caso
  especial que o real não tem, a interface está errada.
- **I** — interfaces pequenas. `UploadBridge` tem três métodos, não quinze.
  Não obrigue quem consome `driveExists` a implementar `listFreeLetters`.
- **D** — dependa de interfaces, não de implementações. `Engine` recebe
  `rclonePath`, `dataDir` e `saveConfig`; nunca importa `app` diretamente.

## 3. Object Calisthenics

Regras obrigatórias no código novo. Exceções precisam de comentário `ponytail:`
explicando o teto e o caminho de upgrade.

1. **Um nível de indentação por método.** Extraia o resto em funções nomeadas.
2. **Não use `else`.** Retorne cedo. Veja `resolveDataDir`, `chooseFreeLetter`.
3. **Envolva primitivos em tipos.** Um caminho é `string` até virar `SyncRootPath`;
   um estado é `SyncState`, não `number`. Não invente classe para valor que
   nunca varia.
4. **Coleções em primeira classe.** Nada de `Map<string, Set<string>>` solto por
   aí — `IndexStore` já encapsula isso.
5. **Um ponto por linha.** `a.b.c()` é o limite; `a.b().c().d()` não.
6. **Sem abreviações.** `path`, não `p`. `value`, não `v`. Exceção: `id`, `url`, `api`.
7. **Entidades pequenas.** Arquivo acima de ~400 linhas é sinal de que falta
   extrair. `engine-facade.ts` está grande porque é a fachada pública; módulos
   de responsabilidade única moram em `src/engine/`.
8. **Sem getters/setters públicos que só repassam.** Delegue a chamada, não crie
   um intermediário.

## 4. Fronteiras de confiança

Nunca simplifique:

- validação de entrada em IPC (`registerEnveloped` já faz o envelope; não
  contorne com `ipc.handle` cru);
- tratamento de erro que evita perda de dados (upload parcial, índice corrompido);
- criptografia — compare sempre o tag GCM, nunca "confie no tamanho";
- acessibilidade — todo `<input>` tem label, todo botão só-ícone tem `aria-label`.

## 5. Gates obrigatórios antes de commit

```bash
cd apps/desktop
npm run check    # tsc main + renderer, zero erros
npm test         # suíte completa, zero falhas (concorrência padrão 4)
npm run qa       # 18 critérios
```

Se tocar o sidecar:

```bash
cd apps/desktop/vendor/televault-cfapi
cargo build --release   # zero warnings
cargo test              # 4 testes
cp target/release/televault-cfapi.exe bin/
```

O `npm run qa` cobre estrutura, tokens de design, acessibilidade e ausência de
elementos mortos. Não marque um critério como PASS sem evidência; `N/A` é
honesto, `PASS` falso não é.

## 6. Estilo de commit

Conventional Commits, com o **porquê** no corpo:

```
fix(upload): raise the part-size ceiling so files above 2 GB can upload

VALID_PART_SIZES_KIB was [64, 128, 256, 512]. Telegram caps an upload at 4000
parts, so 512 KiB could not carry a file above ~2 GB...
```

Regra: a mensagem explica o defeito e a consequência, não repete o diff.

## 7. O que este projeto já errou (para não repetir)

- **Logar com `console.log` num app GUI empacotado.** Não há console anexado;
  a escrita lança `EPIPE` e derruba o processo. Use o `FileLogger`.
- **Assumir que "criado com sucesso" significa "visível".** `CfCreatePlaceholders`
  retornava sucesso e a pasta ficava vazia — faltava `FETCH_PLACEHOLDERS`.
- **Contar o que foi enfileirado em vez do que foi feito.** O log dizia
  "Created 2561" com zero criados.
- **Testar por pixel sem normalizar a escala.** Duas capturas com proporções
  diferentes medem conteúdo, não design.
- **Perseguir um número de diff sem olhar a imagem.** Vários "defeitos" que
  reportei eram recortes mal enquadrados meus.

## 8. Quando em dúvida

Pare no primeiro degrau que resolve: precisa existir? a stdlib faz? a
plataforma faz? a dependência já instalada faz? cabe numa linha? Só então
escreva o mínimo. Toda simplificação deliberada leva um comentário `ponytail:`
com o teto e o caminho de upgrade.

## 9. Git worktrees

- Todo novo `git worktree` que **não** seja um andar (floor) do Maestri DEVE ser
  criado dentro de `worktrees/` na raiz do repositório (ex.: `worktrees/<nome>`).
- Não crie worktrees soltos em `G:/projetos/` ou em `Temp/`.
- Floors do Maestri continuam gerenciados pelo próprio Maestri em
  `G:/projetos/.maestri/floors/` e não devem ser movidos manualmente.

## 10. Execução integral de planos

Quando o usuário solicitar executar/implementar um plano, siga a skill `.agents/skills/televault-plan-execution/SKILL.md`. Ela é a fonte única do protocolo de execução, checkpoints, autonomia, validação e encerramento; planos específicos devem referenciá-la em vez de duplicar essas diretivas.
