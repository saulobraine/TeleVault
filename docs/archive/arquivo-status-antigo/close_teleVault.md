🪟 Fechar TeleVault Windows (Thread Blue)

## NAO POSSO FECHAR REMOTAMENTE

O app TeleVault roda no seu Windows local - eu nao tenho acesso para fecha-lo daqui.

## VOCE PRECISA FECHAR MANUALMENTE:

1. System Tray (barra inferior direita) - icone TeleVault - Sair/Quit
2. OU Task Manager - TeleVault.exe - Finalizar tarefa
3. OU PowerShell (Admin):
   Stop-Process -Name "TeleVault" -Force

## DEPOIS DE FECHAR:
1. Reinstale (.exe do dist/ ou npm run dist + instalar)
2. Abra app - desbloqueie cofre - monte T:
3. Teste upload pequeno - verifique registro.log

Assim que fechar e reinstalar, me avise para acompanhar os logs.