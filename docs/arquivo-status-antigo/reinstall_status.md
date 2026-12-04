🪟 **Windows App - Status Reinstall (Thread Blue)**

## NAO REINSTALADO AINDA

### O que foi feito:
- Downgrade telegram@2.26.22 para 2.25.15 OK
- npm run compile OK
- npx tsc --noEmit OK (0 erros)

### O que FALTA:
- Fechar app TeleVault (se estiver rodando)
- Reinstalar (executar instalador .exe ou npm run dist + instalar)
- Testar uploads apos reabrir

### Proximos Passos (Manual):
1. Fechar TeleVault (tray - Sair)
2. Rodar instalador (se tiver .exe em dist/) ou:
   npm run dist
   # instalar .exe gerado em dist/
3. Abrir app - desbloquear cofre - montar T:
4. Testar upload de arquivo pequeno primeiro
5. Verificar logs: C:\Users\admin\AppData\Roaming\televault\dados\registro.log

### O que observar nos logs:
- ANTES (bug): unhandledRejection: state.promise.reject is not a function
- DEPOIS (fix): Uploads concluem com "Upload X: 942.2 MB em 1926.5s (0.49 MB/s)"

Aguardando reinstall manual no Windows.