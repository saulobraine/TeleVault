<div align="center">

<img src="shared/icon.png" alt="TeleVault" width="110" />

# TeleVault

**Cofre criptografado no Telegram, montado como disco no Windows.**

[![Electron](https://img.shields.io/badge/Electron-45.5-191970?style=for-the-badge&logo=electron&logoColor=22e1ff)](https://www.electronjs.org/)
[![AES-256-GCM](https://img.shields.io/badge/Criptografia-AES--256--GCM-0f172a?style=for-the-badge&logo=letsencrypt&logoColor=8fffb5)](#como-funciona)
[![Windows x64](https://img.shields.io/badge/Windows-x64-0078D4?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/saulobraine/TeleVault/releases/latest)
[![Release](https://img.shields.io/github/v/release/saulobraine/TeleVault?style=for-the-badge&color=22e1ff&logo=github&logoColor=0a0e15)](https://github.com/saulobraine/TeleVault/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-8fffb5?style=for-the-badge)](apps/desktop/package.json)

O TeleVault usa um canal privado do Telegram como armazenamento de um cofre. No Windows, esse cofre aparece como uma unidade no Explorer. Cada arquivo é cifrado no seu computador antes de sair da máquina; o Telegram recebe apenas blocos opacos.

[Baixar a última versão](https://github.com/saulobraine/TeleVault/releases/latest) · [Como funciona](#como-funciona) · [Galeria](#galeria) · [Desenvolvimento](#desenvolvimento)

<br />

<img src="docs/screenshots/drive.png" alt="Painel do TeleVault e a unidade montada no Explorer" width="100%" />

</div>

---

## O que é

O TeleVault é um aplicativo de desktop (Electron) que trata o Telegram como disco, sem entregar o conteúdo em claro ao serviço.

Você entra com a sua conta do Telegram, desbloqueia o cofre com uma chave mestra que fica na máquina e passa a ler e gravar arquivos como em qualquer pasta do Windows. O índice do cofre, as chaves de cada arquivo e os blocos de dados são cifrados localmente. Quem tiver acesso só ao canal vê mensagens ilegíveis.

O produto publicado hoje é o app Windows x64. O repositório também guarda um cliente Android em evolução, contratos compartilhados entre as duas implementações e um espaço reservado para um núcleo em Rust.

> **App Android — credenciais do Telegram:** o cliente usa TDLib real quando
> `TELEGRAM_API_ID`/`TELEGRAM_API_HASH` estão em `apps/android/local.properties`,
> no ambiente ou em `-PtelegramApiId/-PtelegramApiHash`; sem elas abre em modo
> demo. Passo a passo em [`docs/android-telegram-credentials.md`](docs/android-telegram-credentials.md)
> e modelo em `apps/android/local.properties.example`.

---

## Como funciona

| Peça | O que faz |
| :--- | :--- |
| **Unidade no Explorer** | O modo padrão monta uma letra de disco com **rclone** e **WinFsp**, sobre um WebDAV que escuta só em `127.0.0.1`. O modo **Cloud Files** (CfApi) é opcional: uma pasta sincronizada nativa do Windows, escolhida nas opções, sem substituir a montagem por letra. |
| **Cifra no cliente** | **AES-256-GCM** em blocos de **1 MiB** (`1.048.576` bytes cifrados, dos quais `28` são IV e tag). Cada arquivo tem a própria chave de 256 bits, embrulhada pela chave mestra. |
| **Chave mestra** | Derivada com **scrypt** (`N = 32768`, `r = 8`, `p = 1`, salt de 32 bytes). Pode permanecer só na memória ou ser protegida pelo **DPAPI / safeStorage** do Windows. |
| **Leitura sob demanda** | O Explorer pede um intervalo; o app baixa e decifra só esse trecho no Telegram, sem trazer o arquivo inteiro. |
| **Índice e cofre portátil** | O índice remoto cifrado usa o formato **TVLT1** (`televault-index.bin`). A exportação da chave do cofre usa **TVKEY1**, com senha de transporte opcional. |
| **Processo empacotado** | O build aplica Electron Fuses (`RunAsNode` desligado, cookies cifrados, ASAR com verificação de integridade) e isola o renderer atrás do `contextBridge`. |

---

## Galeria

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/drive.png" alt="Painel principal e disco virtual" width="100%" />
      <p><strong>Unidade</strong><br />Cofre montado, estado da sessão no Telegram e controles de montagem.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/login.png" alt="Login no Telegram e desbloqueio do cofre" width="100%" />
      <p><strong>Entrada</strong><br />Login no Telegram (MTProto ou QR) e desbloqueio da chave mestra.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/sync.png" alt="Sincronização e importação" width="100%" />
      <p><strong>Sincronização</strong><br />Merge do índice entre dispositivos, canais por pasta e importação de mídia.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/options.png" alt="Opções de montagem e chaves" width="100%" />
      <p><strong>Opções</strong><br />Modo de montagem, cache, proteção da chave e exportação ou importação <code>TVKEY1</code>.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/audit.png" alt="Auditoria do cofre" width="100%" />
      <p><strong>Auditoria</strong><br />Integridade dos blocos cifrados e do índice <code>TVLT1</code>.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/logs.png" alt="Logs do aplicativo" width="100%" />
      <p><strong>Logs</strong><br />Montagem, chamadas ao Telegram e operações do motor de armazenamento.</p>
    </td>
  </tr>
</table>

---

## Instalar (Windows x64)

A versão publicada está em **[GitHub Releases](https://github.com/saulobraine/TeleVault/releases/latest)**.

1. **Instalador NSIS** (`TeleVault-<versão>.exe`) — instalação com diretório, atalhos e atualização.
2. **Portátil** (`TeleVault-<versão>-portable.exe`) — um executável, sem instalação.

O pacote já inclui `rclone` e o instalador do WinFsp. Se o driver ainda não estiver no sistema, o aplicativo conduz a instalação necessária para a letra de disco.

---

## Desenvolvimento

Windows 10/11 x64, Node.js LTS e npm. Os comandos abaixo rodam na raiz do monorepo e delegam para `apps/desktop`.

```bash
npm install
npm start          # compila TypeScript e abre o Electron
npm run check      # tsc do processo principal e do renderer
npm test           # suíte node:test
npm run test:rclone
npm run pack       # diretório empacotado, com Electron Fuses
npm run dist       # instalador NSIS e portátil, Windows x64
```

---

## Repositório

```text
teledrive/
├── apps/desktop/          # aplicativo Electron (TypeScript)
│   ├── main.ts            # processo principal, bandeja e IPC
│   ├── preload.ts         # contextBridge para o renderer
│   ├── src/               # cofre, cifra, Telegram, WebDAV, montagem e CfApi
│   ├── renderer/          # interface
│   ├── vendor/            # rclone, WinFsp e o sidecar televault-cfapi
│   └── tests/
├── apps/android/          # cliente Kotlin em evolução
├── packages/core/         # núcleo Rust reservado
├── shared/                # fixture de interoperabilidade (TVLT1, TVKEY1, blocos)
└── docs/                  # planos e capturas de tela
```

---

<div align="center">
  <sub>Licença <strong>MIT</strong>, declarada em <code>apps/desktop/package.json</code> · <a href="https://github.com/saulobraine/TeleVault">saulobraine/TeleVault</a></sub>
</div>
