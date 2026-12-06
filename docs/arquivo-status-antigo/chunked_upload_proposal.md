💡 **Proposta: Upload Chunked com Resume (Thread Blue)**

## ✅ **Sua Ideia Faz Sentido Total**

### Arquitetura Atual vs Proposta:

| Atual (Monolítico) | Proposta (Chunked + Resume) |
|--------------------|----------------------------|
| Arquivo 1GB → 943 partes → sobe tudo ou nada | Arquivo 1GB → 10 "mega-chunks" de 100MB → cada mega-chunk = 100 partes |
| Se cai no meio → **tudo perdido** | Se cai → **retoma do último mega-chunk concluído** |
| Índice só atualiza no fim | Índice atualiza a cada mega-chunk concluído |
| Sem visibilidade de progresso granular | Progresso salvo a cada 100MB |

---

## 🏗️ **Como Implementar (Mínima Mudança)**

### 1. Nova Estrutura de Dados (PutState estendido):
```typescript
interface PutState {
  // ... existente
  megaChunkSize: number;        // 100 MB (configurável)
  currentMegaChunk: number;     // 0..N
  megaChunkParts: number;       // partes por mega-chunk (~100)
  megaChunksCompleted: number[]; // índices concluídos
  persistedAt: number;          // timestamp última persistência
}
```

### 2. Persistência Periódica (a cada mega-chunk):
```typescript
// Em sendPartsSequentially:
for (const pt of state.partsMeta) {
  await uploadPart(pt);
  state.uploadedParts.push(entry);
  
  // NOVO: a cada megaChunkSize bytes
  if (state.megaChunkCompleted()) {
    state.megaChunksCompleted.push(state.currentMegaChunk);
    state.currentMegaChunk++;
    await persistPutState(state); // salva no disco
  }
}
```

### 3. Recovery no Boot:
```typescript
// No resume()/afterLogin:
async function recoverIncompleteUploads() {
  const incomplete = findIncompletePutStates();
  for (const state of incomplete) {
    const startPart = state.megaChunksCompleted.length * state.megaChunkParts;
    await sendPartsSequentiallyFrom(state, startPart);
  }
}
```

### 4. Persistência Simples (arquivo JSON):
```
dataDir/
  uploads/
    <fileId>.putstate.json  // estado serializado
```

---

## 🎯 **Vantagens dessa Abordagem:**

| Benefício | Impacto |
|-----------|---------|
| **Resume real** | Retoma de onde parou (não do zero) |
| **Granularidade** | Perde no máx 100MB (vs 1GB inteiro) |
| **Visibilidade** | UI mostra "mega-chunk 3/10 concluído" |
| **Robustez** | Crash/fechar/energia → retoma |
| **Compatibilidade** | Não muda protocolo Telegram |

---

## 📋 **Implementação Mínima (Fase 2.5):**

1. **Adicionar campos** em `PutState` (types.ts)
2. **Persistir** a cada 100MB em `sendPartsSequentially` (put-upload.ts)
3. **Recovery** no `resume()` / `afterLogin` (connection-controller.ts)
3. **Limpeza** de estados órfãos antigos (>24h)

---

## 🤔 **Trade-offs:**

| Prós | Contras |
|------|---------|
| Resume real | Mais complexidade no estado |
| Menos perda | Precisa persistir estado no disco |
| Melhor UX | Mega-chunk size precisa tuning |

---

## 📋 **Veredito:**
**Sua proposta é excelente e viável.** É a evolução natural para tornar o upload robusto. Recomendo implementar na **Fase 2** (após Fase 1 Cofre/Índice), como parte do "SAF + Streaming".

**Quer que eu adicione isso ao plano da Fase 2?**