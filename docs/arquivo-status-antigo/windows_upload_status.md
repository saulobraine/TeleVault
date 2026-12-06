📊 **TeleDrive Windows - Status Upload (Thread Blue)**

## NAO ESTA ENVIANDO CORRETAMENTE

### Log Atual (registro.log):
```
[15:44:59] Upload iniciado: acee8fa4... (965 MB, 943 partes, 2 workers)
[15:44:59] unhandledRejection: TypeError: state.promise.reject is not a function
[15:44:59] Erro interno: state.promise.reject is not a function
[15:49:29-31] 10 uploads iniciados (~965 MB cada, 2 workers)
[15:51:48] Verificacao integridade OK
[SEM LOGS DE CONCLUSAO DE UPLOADS]
```

### Diagnostico:
- Uploads INICIADOS mas NAO CONCLUIDOS (sem linhas "Upload X: 942.2 MB em 1926.5s (0.49 MB/s)...")
- Erro critico: unhandledRejection: state.promise.reject is not a function no MessagePacker.js:133 / MTProtoSender._sendLoop:319
- Bug conhecido da lib telegram (GramJS) - promise sem .reject no pool de envio
- Workers morrem silenciosamente, uploads ficam pendentes

### Uploads Historicos (Funcionavam):
```
[00:36:46] Upload 722f72a3... 0.0 MB em 2.3s
[00:36:52] Upload 61a20b22... 66.2 MB em 30.2s (2.19 MB/s)
[00:37:01] Upload bbc70634... 99.2 MB em 39.4s (2.52 MB/s)
...
[06:35:52] Upload 22b5f848... 997.4 MB em 669.7s (1.49 MB/s)
```

### Solucao Necessaria:
1. Atualizar lib telegram (versao atual 2.26.22 tem bug)
2. Ou adicionar handler process.on(unhandledRejection) no bootstrap
3. Ou downgrade para versao estavel da lib

### Status Atual:
- App montado (T:), integridade OK
- 10 uploads grandes (~9.6 GB total) PARADOS/INCOMPLETOS
- Precisa reiniciar app apos correcao para retomar