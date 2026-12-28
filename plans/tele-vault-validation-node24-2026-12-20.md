# Evidências complementares — TeleVault / Node 24

Data: 2026-12-20
Branch: `fix/test-suite-concurrency-default`
Base observada: `cd776e2`
Runtime: Windows x64, Node.js 24.24.0 (execução temporária via `npx --package=node@24`; sem alterar dependências ou lockfile do projeto).

## Gates executados

| Gate | Resultado |
|---|---:|
| `npm run check` | PASS |
| `npm run compile` | PASS |
| `npm test` | 1.836 PASS / 0 FAIL / 3 SKIP (1.839 testes; 97,1s) |
| `npm --workspace=apps/desktop run test:rclone` | 1.837 PASS / 0 FAIL / 2 SKIP (92,6s) |
| `npm --workspace=apps/desktop run pack` | PASS |
| `node --test apps/desktop/tests/cfapi-watcher.test.js` | 27/27 PASS |
| `npm audit --omit=dev` | 0 vulnerabilidades runtime |

O pack foi concluído com Electron Builder 26.18.1 e Electron 45.5.0; os Fuses foram aplicados em `TeleVault.exe`. O aviso informativo de referências duplicadas permaneceu. A assinatura foi ignorada por não haver certificado configurado.

## Segurança de dependências

A auditoria completa continua com 25 findings (23 moderate, 2 high), restritos à árvore dev/build. As cadeias afetadas exigem atualizações upstream fora dos ranges atualmente declarados por `app-builder-lib@26.18.1` e `npm@12.2.3`; nenhum downgrade, override amplo ou `npm audit fix --force` foi aplicado. Runtime continua limpo.

## Limites e pendências

- Esta execução local não substitui a execução remota da matriz GitHub Actions Node 22/24 nem do runner Ubuntu hospedado.
- FreeBSD, E2E CFAPI com SyncRoot isolado e deduplicação `randomId` em Telegram real continuam pendentes.
- O worktree continha alterações paralelas não comitadas em `apps/desktop/src/cfapi/watcher.ts`, `apps/desktop/tests/cfapi-watcher.test.js` e no plano principal. Foram preservadas; este commit não as inclui.
- O teste focado CFAPI watcher passou 27/27 contra a versão presente no worktree durante esta validação. Isso não substitui o E2E nativo de Cloud Files API.

Resultado: gates locais Node 24 padrão, rclone e pack aprovados. Sem push/merge.
