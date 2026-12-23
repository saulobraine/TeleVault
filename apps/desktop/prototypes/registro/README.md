# Registro (`registro`)

- **Origem:** Sem tela no projeto Stitch vivo — reconstruído a partir de `apps/desktop/renderer/index.html` (`#screenLog`) + `style.css`, referência `.visual/registro.png`
- **Viewport:** `1280px` largura (captura `fullPage: true`)
- **Estados cobertos:** Stream de logs em tempo real, filtros de nível, copiar/limpar/exportar registro e status de daemon/CFAPI
- **Controles inventariados:** 34 (primária: 2, secundária: 21, terciária: 8, destrutiva: 3) — ver [`actions.json`](./actions.json)

## Nota de proveniência

HTML reconstruído localmente a partir do DOM/CSS de produção (`renderer/index.html` + `style.css`), CSP-safe sem CDNs. `screenshot.png` é render local (Playwright 1280px) do `index.html` — NÃO é PNG oficial Stitch.
