🪟 **Explicação: Por Que Funcionava Antes e Agora Crash (Thread Blue)**

## 🎯 **A Diferença**

### Antes (telegram@2.26.22):
- **Funcionava com 10+ simultâneos** (você configurava `uploadLanes: 10` no config)
- **Problema:** Flood excessivo (muitos workers = muitos sockets = flood rápido)
- **Mas não crashava** - enviava, só travava por flood

### Agora (telegram@2.25.15):
- **Crasha com 3+ workers** (bug `state.promise.reject is not a function`)
- **Funciona estável com 2 workers** (config padrão `UPLOAD_CONCURRENCY = 2`)
- **Não crasha mais** - mas limita concorrência

## 🔍 **O Que Acontece:**

| Configuração | Workers Reais | Versão 2.26.22 | Versão 2.25.15 |
|--------------|---------------|----------------|----------------|
| `uploadLanes: 2` | 2 | ✅ Funciona (flood) | ✅ Funciona (estável) |
| `uploadLanes: 3` | 3 | ✅ Funciona (flood) | ❌ **Crasha** |
| `uploadLanes: 10` | 10 | ✅ Funciona (flood extremo) | ❌ **Crasha** |

## 🔧 **Por Que Funcionava "Perfeitamente" Antes?**

Você tinha configurado `uploadLanes: 10` (ou similar) no seu `config.json` / tela de Opções.

O **bug do 2.26.22 era flood**, não crash. O app enviava, recebia `FLOOD_WAIT`, esperava, tentava de novo - **eventualmente enviava**.

O **bug do 2.25.15 é crash** - a promise não tem `.reject`, o worker morre, o upload falha completamente.

## 🔧 **Soluções:**

### Opção 1: Limitar no Config (Recomendado Imediato)
No `config.json` ou tela Opções:
```json
"tuning": { "uploadLanes": 2 }
```
→ Volta a funcionar estável (como está agora com 1 upload)

### Opção 2: Aumentar Limite no Código (Risco)
Em `tuning.ts` linha 87:
```typescript
uploadLanes: pick('uploadLanes', 1, 2),  // max 2 ao invés de 8
```
Impede que o usuário configure >2 pela UI.

### Opção 3: Tentar Versão Intermediária
```bash
npm install telegram@2.25.11  # ou 2.25.8, 2.25.10
```
Testar qual versão suporta >2 workers sem crashar.

### Opção 4: Patch Manual (Avançado)
Patch no `node_modules/telegram/extensions/MessagePacker.js` linha 133 para tratar promise sem reject.

---

## 🎯 **Recomendação Imediata:**

**Mantenha `uploadLanes: 2`** por enquanto. O app está estável e enviando (você viu o upload rodando por 40+ min sem crash).

Se quiser mais velocidade depois, testamos versões intermediárias da lib `telegram` até achar uma que suporte >2 workers sem crashar.

---

**Resumo: O downgrade fixou o crash, mas expôs uma limitação da versão 2.25.15 (máx 2 workers). Antes funcionava com 10 porque a versão 2.26.22 não crashava (só floodava).**