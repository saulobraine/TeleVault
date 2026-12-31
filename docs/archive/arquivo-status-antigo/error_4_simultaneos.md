🪟 **Erro com 4 Uploads Simultâneos (Thread Blue)**

## ❌ **ERRO CONFIRMADO NOS LOGS**

### Erro às 19:36:07:
```
[19:36:07] Upload iniciado: 9a2a1420... (965 MB, 943 partes, 3 worker(s))
[2026-12-02T22:36:07.102Z] [unhandledRejection] TypeError: state.promise.reject is not a function
    at MessagePacker.get (MessagePacker.js:133:27)
    at MTProtoSender._sendLoop (MTProtoSender.js:319:47)
[19:36:07] Erro interno (unhandledRejection): state.promise.reject is not a function
[19:36:07] Upload iniciado: 8c7a2e10... (963 MB, 941 partes, 3 worker(s))
```

## 🔍 **Análise:**

| Cenário | Workers | Resultado |
|---------|---------|-----------|
| 1 upload | 2 | ✅ Funciona (lento mas estável) |
| 4 simultâneos | 3+ | ❌ **Crasha** - mesmo bug do 2.26.22 |

**O downgrade para 2.25.15 NÃO resolveu completamente** - o bug `state.promise.reject is not a function` ainda existe quando há **3+ workers simultâneos** (que é o caso de 4 uploads simultâneos).

## 🔧 **Soluções Possíveis:**

1. **Limitar workers globais para 2** (config `UPLOAD_CONCURRENCY = 2` no protocol.ts)
2. **Queue sequencial** - não permitir 4 simultâneos, enfileirar
3. **Downgrade mais agressivo** - tentar `telegram@2.24.x` ou `2.25.11`
4. **Patch manual** na lib `MessagePacker.js` 

## 📋 **Status Atual:**
- Upload original (19:34) continua rodando: ~233/1885 partes (12%)
- 4 novos uploads iniciados às 19:36 crasharam imediatamente
- App não fechou, mas os 4 novos uploads falharam

**Recomendação:** Limitar `UPLOAD_CONCURRENCY = 2` no código e reinstalar.