<div align="center">

<img src="assets/icon.png" alt="TeleVault Logo" width="110" />

# TeleVault

**Unidade de disco ilimitada, criptografada ponta a ponta e montada nativamente no Windows via Telegram.**

[![Electron](https://img.shields.io/badge/Electron-45.5+-191970?style=for-the-badge&logo=electron&logoColor=22e1ff)](https://www.electronjs.org/)
[![AES-256-GCM](https://img.shields.io/badge/Criptografia-AES--256--GCM-0f172a?style=for-the-badge&logo=letsencrypt&logoColor=8fffb5)](#arquitetura-e-segurança)
[![Windows x64](https://img.shields.io/badge/Windows-x64-0078D4?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/saulobraine/TeleVault/releases/latest)
[![Release v1.1+](https://img.shields.io/badge/Release-v1.1%2B-22e1ff?style=for-the-badge&logo=github&logoColor=0a0e15)](https://github.com/saulobraine/TeleVault/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-8fffb5?style=for-the-badge)](LICENSE)

Transforme um canal privado do Telegram em um **disco virtual (`T:`)** no Windows Explorer com **criptografia zero-knowledge no cliente**, **streaming sob demanda** e **hardening de execução**.

[Baixar Última Versão](https://github.com/saulobraine/TeleVault/releases/latest) · [Principais Diferenciais](#principais-diferenciais) · [Galeria Visual](#galeria-visual) · [Desenvolvimento](#desenvolvimento-e-testes)

<br />

<img src="docs/screenshots/drive.png" alt="TeleVault — Unidade Virtual T: e Painel Principal" width="100%" />

</div>

---

## Por que usar o TeleVault?

O **TeleVault** elimina a barreira entre o armazenamento privado do Telegram e o fluxo de trabalho nativo do Windows. Todos os arquivos e metadados são cifrados localmente antes de sair da sua máquina — o Telegram armazena apenas blocos opacos autenticados.

---

## Principais Diferenciais

| Pilar | O que entrega na prática |
| :--- | :--- |
| **Disco Virtual `T:` Instantâneo** | Montagem nativa no Windows Explorer via **WinFsp + rclone** sobre servidor WebDAV loopback (`127.0.0.1`) autenticado com token efêmero por sessão (`src/webdav.js`, `src/mount.js`). |
| **Criptografia Zero-Knowledge** | **AES-256-GCM** em blocos de **1 MiB** (`1.048.576 B` cifrados = `1.048.548 B` plaintext + `12 B` IV + `16 B` tag), alinhados ao `upload.GetFile` do MTProto (`src/crypto.js`). |
| **Chave Mestra `scrypt` + DPAPI** | Derivação via `scrypt` (`N = 32768`, `r = 8`, `p = 1`, salt de 32 bytes) com chave em RAM ou protegida por **DPAPI / `safeStorage`** do Windows; envelope encryption por arquivo (`fileKey` 256-bit com AAD `televault:fk:<fileId>`). |
| **Streaming e Range Sob Demanda** | Leitura aleatória (*HTTP Range requests*) diretamente do Telegram sem baixar o arquivo inteiro, somada a cache de prévias (`src/previas.js`) e pré-aquecimento de miniaturas (`src/miniaturas.js`). |
| **Índice e Chaves Portáveis** | Índice remoto cifrado no formato **`TVLT1`** (`televault-index.bin` com HKDF-SHA256) e exportação/importação de cofre no formato **`TVKEY1`** com proteção opcional por senha de transporte. |
| **Hardening com Electron Fuses** | `build/afterPack.js` aplica `@electron/fuses` no binário empacotado (`RunAsNode: false`, `EnableCookieEncryption: true`, `EnableNodeOptionsEnvironmentVariable: false`, `EnableNodeCliInspectArguments: false`, `EnableEmbeddedAsarIntegrityValidation: true`, `OnlyLoadAppFromAsar: true`) além de `preload.js` isolado via `ContextBridge`. |

---

## Galeria Visual

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/drive.png" alt="Painel Principal e Disco Virtual" width="100%" />
      <p><strong>1. Painel da Unidade (<code>drive.png</code>)</strong><br />Visão principal do cofre montado na unidade <code>T:</code>, status de conexão MTProto, espaço utilizado e controles rápidos de montagem.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/login.png" alt="Autenticação e Desbloqueio" width="100%" />
      <p><strong>2. Login e Desbloqueio (<code>login.png</code>)</strong><br />Autenticação segura via API do Telegram (MTProto / QR Code) e desbloqueio da chave mestra do cofre local.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/sync.png" alt="Sincronização Multi-dispositivo" width="100%" />
      <p><strong>3. Sincronização e Importação (<code>sync.png</code>)</strong><br />Gerenciamento de sincronização multi-dispositivo (merge em três vias), canais dedicados por pasta e importação de mídias.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/options.png" alt="Configurações e Chaves" width="100%" />
      <p><strong>4. Opções e Segurança (<code>options.png</code>)</strong><br />Preferências de montagem (WinFsp/rclone), cache de prévias e miniaturas, persistência DPAPI e exportação/importação de chaves <code>TVKEY1</code>.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/audit.png" alt="Auditoria Criptográfica" width="100%" />
      <p><strong>5. Auditoria do Cofre (<code>audit.png</code>)</strong><br />Verificação de integridade dos blocos cifrados, consistência do índice remoto <code>TVLT1</code> e status de proteção do ambiente.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/logs.png" alt="Logs em Tempo Real" width="100%" />
      <p><strong>6. Logs Operacionais (<code>logs.png</code>)</strong><br />Inspeção em tempo real dos eventos de montagem WebDAV/rclone, chamadas MTProto e operações do motor de armazenamento.</p>
    </td>
  </tr>
</table>

---

## Como Instalar (Windows x64)

Baixe o artefato oficial diretamente na página de releases do projeto:

> **[GitHub Releases — Última Versão](https://github.com/saulobraine/TeleVault/releases/latest)**

Estão disponíveis dois formatos de distribuição para Windows x64:

1. **Instalador NSIS (`TeleVault-<versão>.exe`)** — Instalação guiada tradicional no Windows com escolha de diretório, atalhos e suporte a atualizações.
2. **Versão Portátil (`TeleVault-<versão>-portable.exe`)** — Executável único pronto para rodar sem instalação prévia.

> **Nota:** Os binários auxiliares `rclone.exe` e `winfsp.msi` já acompanham o pacote em `vendor/`. Caso o driver WinFsp ainda não esteja instalado no sistema, o aplicativo auxilia na instalação para habilitar a montagem da unidade `T:`.

---

## Desenvolvimento e Testes

### Pré-requisitos

- **Windows 10/11 x64**
- **Node.js** (LTS recomendado) e **npm**

### Comandos Disponíveis

```bash
# Instalar dependências
npm install

# Iniciar o aplicativo em modo de desenvolvimento
npm start

# Verificar sintaxe (node --check) em main.js, preload.js, src/, renderer/ e tests/
npm run check

# Executar a suíte de testes unitários e de integração (node:test)
npm test

# Executar testes incluindo o smoke test de montagem/leitura com vendor/rclone.exe
npm run test:rclone

# Gerar diretório empacotado sem instalador (aplica Electron Fuses via afterPack.js)
npm run pack

# Gerar instalador NSIS e executável portátil para Windows x64
npm run dist
```

---

## Estrutura do Projeto

```text
teledrive/
├── main.js               # Processo principal Electron, DPAPI/safeStorage, tray e IPC
├── preload.js            # ContextBridge expondo window.api ao renderer (sandboxed)
├── package.json          # Dependências, scripts e configuração do electron-builder
├── src/                  # Núcleo da aplicação
│   ├── brand.js          # Configuração whitelabel centralizada (TELEVAULT_*)
│   ├── crypto.js         # AES-256-GCM, scrypt, envelopes, TVLT1 e TVKEY1
│   ├── engine.js         # Orquestração do cofre, índice, backup e timers
│   ├── index-store.js    # Árvore de arquivos/pastas em memória e JSON local
│   ├── telegram.js       # Cliente MTProto (GramJS), upload/download e canal
│   ├── webdav.js         # Servidor WebDAV loopback com cifragem/decifragem em streaming
│   ├── mount.js          # Montagem da unidade via rclone/WinFsp
│   ├── chave-api.js      # Leitura/validação de credenciais api_id/api_hash
│   ├── pastas.js         # Mapeamento de pastas de topo para canais privados
│   ├── previas.js        # Cache local de blocos iniciais/finais
│   ├── miniaturas.js     # Pré-aquecimento de miniaturas no volume montado
│   └── sync.js           # Importação de mídias de conversas e merge em três vias
├── renderer/             # Interface Electron (HTML, CSS e JS sem Node)
├── build/                # Hooks de build (afterPack.js com Electron Fuses)
├── assets/               # Ícones (icon.png, icon.ico) e recursos visuais
├── vendor/               # Binários empacotados (rclone.exe, winfsp.msi, licença)
├── tests/                # Testes unitários e de integração (node:test)
└── docs/                 # Documentação técnica e screenshots (docs/screenshots/)
```

---

<div align="center">
  <sub>Distribuído sob licença <strong>MIT</strong> · <a href="https://github.com/saulobraine/TeleVault">saulobraine/TeleVault</a></sub>
</div>
