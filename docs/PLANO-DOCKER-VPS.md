# Plano Técnico — TeleDrive/TeleVault na VPS via Docker (Web estilo Google Drive)

> **Escopo:** documentação de arquitetura e operação. Nenhum código de aplicação nem
> configuração real é entregue aqui — apenas referências, decisões e trechos de exemplo
> em blocos de código para orientar a implementação.

---

## 1. Visão geral e diferença em relação ao app desktop

### 1.1 O que o app desktop faz hoje

O TeleVault desktop (Electron, Windows x64) é um cliente **zero-knowledge** que:

1. Autentica no Telegram via **MTProto (GramJS)** com `api_id`/`api_hash` do usuário
   (`src/chave-api.js`, `src/telegram.js`).
2. Usa um **canal privado** do Telegram como armazenamento (`brand.channelTitle`
   = `TeleVault Storage`, marcador `#televault-v1`).
3. Cifra **AES-256-GCM em blocos de 1 MiB** (`src/crypto.js`) antes de subir, sempre
   no cliente.
4. Mantém um **índice local** (`indice.json`) espelhado num **índice remoto cifrado
   (`TVLT1`, `televault-index.bin`)** fixado no canal (`src/index-store.js`,
   `src/telegram.js::backupIndex`).
5. Deriva a **chave mestra via `scrypt`** (`N=32768, r=8, p=1`) e a guarda em RAM ou
   protegida por **DPAPI/`safeStorage`** do Windows (`src/engine/vault-manager.js`).
6. Sobe um **servidor WebDAV loopback** (`127.0.0.1`) com token efêmero
   (`src/webdav.js`) e o monta como unidade `T:` via **rclone + WinFsp**
   (`src/mount.js`).

### 1.2 O que muda na VPS

Na VPS o **cérebro se move para o servidor**. O navegador do usuário nunca vê a chave
mestra nem fala MTProto: ele fala HTTPS com o BFF, que por baixo usa exatamente o mesmo
`src/` (cripto, cliente MTProto, índice, WebDAV).

| Dimensão | Desktop (hoje) | VPS + Docker (proposto) |
| :--- | :--- | :--- |
| Onde roda a cripto | No cliente Windows | No container do servidor (confiança move para a VPS) |
| Chave mestra | RAM ou DPAPI local | RAM no processo + segredo injetado (Docker secret) |
| Montagem | Unidade `T:` (rclone/WinFsp) | Sem montagem; WebDAV interno consumido pelo BFF |
| Acesso do usuário | Windows Explorer | Navegador (UI estilo Google Drive) |
| Interface | `renderer/` (Electron) | App web (Next.js) sobre API do BFF |
| Multi-usuário | 1 conta Telegram local | Login web + sessão; opcional multiusuário |

**Consequência de segurança a explicitar:** o modelo deixa de ser *zero-knowledge de
ponta a ponta no dispositivo do usuário* e passa a ser *zero-knowledge no armazenamento*
— o Telegram continua vendo só blocos opacos, mas a VPS (operador) passa a ver o
plaintext enquanto o cofre está desbloqueado. Isso deve estar escrito de forma visível
na UI e no README, pois é a principal mudança de garantia em relação ao desktop.

---

## 2. Arquitetura da solução conteinerizada

### 2.1 Diagrama em texto

```text
                          Internet (HTTPS 443)
                                  |
                                  v
                    +-----------------------------+
                    |   Reverse Proxy / TLS        |
                    |   (Caddy ou Traefik)        |
                    |   cert automático + HSTS     |
                    +--------------+--------------+
                                   |  rede docker interna (não exposta)
                                   v
        +------------------------------------------------------+
        |            Container "app" (Node/TypeScript)          |
        |                                                      |
        |   +----------------+      +----------------------+   |
        |   |  BFF / API     |      |  Serve a UI (Next)   |   |
        |   |  sessão + JWT  |      |  já pré-compilada    |   |
        |   +-------+--------+      +----------------------+   |
        |           |                                          |
        |           |  (reutiliza src/ existente)              |
        |           v                                          |
        |   +----------------------------------------------+   |
        |   |           Engine (src/engine.js)             |   |
        |   |  - VaultManager (scrypt, TVLT1, TVKEY1)      |   |
        |   |  - IndexStore (indice.json / indice-base)    |   |
        |   |  - TelegramStorage (GramJS / MTProto)        |   |
        |   |  - DriveServer WebDAV 127.0.0.1:<porta>      |   |
        |   +--------+---------------------------+---------+   |
        |            |                           |             |
        |            v                           v             |
        |    crypto.js (AES-256-GCM 1 MiB)   previas.js (cache) |
        +------------+---------------------------+-------------+
                     |                           |
          (MTProto TCP/TLS)            volume persistente Docker
                     v                           v
        +------------------------+   +----------------------------+
        |  Telegram (canal       |   |  Volume "televault-data"    |
        |  privado do usuário)   |   |  indice.json / indice-base  |
        |  apenas blocos opacos  |   |  temp/  previas/  vault     |
        +------------------------+   +----------------------------+
```

Fluxo de leitura/escrita (reutiliza o WebDAV já existente):

```text
Navegador --HTTPS--> Caddy --> BFF --HTTP 127.0.0.1--> DriveServer (src/webdav.js)
                                    |                        |
                                    |                        +--> crypto.js (decifra 1 MiB)
                                    |                        +--> Golang... MTProto (GetFile)
                                    +--> IndexStore (árvore de pastas) para a UI
```

### 2.2 Decisão-chave: **não reimplementar o backend de armazenamento**

O `DriveServer` (`src/webdav.js`) já faz streaming com *HTTP Range*, decifra bloco a
bloco, faz upload incremental cifrado, MOVE/COPY/MKCOL/DELETE e proteção por token. A
estratégia é **rodá-lo em loopback dentro do container** e o BFF apenas:

- proxiar `GET/HEAD/PUT/DELETE/MKCOL/MOVE/COPY/PROPFIND` (com Range) para ele;
- ler o `IndexStore` diretamente para montar a *árvore de pastas* da UI (mais barato
  que parsear WebDAV XML);
- adicionar features próprias da web (share, busca, favoritos, histórico) numa camada
  fina de metadados no volume.

Isso evita duplicar cripto/streaming — qualquer reimplementação seria fonte de bugs de
segurança e divergência de formato de bloco.

### 2.3 O WebDAV embutido

O `DriveServer` continua ouvindo em `127.0.0.1` e **não deve ser publicado**; só a rede
interna do Compose o alcança. O token (`config.webdavToken`, 24 bytes aleatórios gerados
em `engine.js::_ensureWebdavToken`) é interno. Ele é o mesmo mecanismo que o rclone usa
no desktop — aqui quem consome é o BFF.

---

## 3. Decisão de stack

### 3.1 Frontend (UI estilo Google Drive)

**Escolha recomendada: Next.js (App Router) + React + TypeScript + Tailwind CSS + shadcn/ui.**

Justificativa:

- **Next.js** entrega SSR/RSC, roteamento, *route handlers* (o próprio BFF) e serve a
  UI compilada no mesmo processo/serviço — menos containers, menos superfície.
- **Tailwind + shadcn/ui** cobrem os componentes que a UI de drive exige (lista/grid,
  menus, dialogs, toasts, breadcrumbs, upload com progresso) sem reinventar design.
- **Virtualização de lista** (ex.: `@tanstack/react-virtual`) para pastas com milhares
  de itens — o índice já suporta muitos nós.

Alternativas e por que não:

| Alternativa | Prós | Contras | Veredito |
| :--- | :--- | :--- | :--- |
| Vite + React SPA + Express separado | simples | dois serviços, CORS, sem SSR | viável, mas mais peças |
| Vue/Nuxt | ótimo DX | ecossistema shadcn-like menos direto | não preferido |
| SvelteKit | leve/rápido | menor ecossistema de componentes prontos | ok se a equipe preferir |
| Servir só o HTML do WebDAV | zero trabalho | sem UI real (Google Drive-like) | insuficiente |

### 3.2 Backend (BFF)

**Escolha: Node.js + TypeScript reutilizando `src/` como biblioteca.**

Justificativa:

- `src/` **já é Node CommonJS** e é o coração do produto; portar para outra linguagem
  significaria reimplementar cripto, MTProto e o formato de bloco.
- O `Engine` (`src/engine.js`) já orquestra Telegram + cofre + índice + WebDAV com uma
  fachada clara (`state()`, `vaultDesbloquear`, `backupNow`, etc.).
- Regra do projeto: **não adicionar dependência nova** para o que o `node:crypto` e o
  `telegram` (GramJS, já instalado) resolvem.

**Ponto de atenção:** `engine.js` importa `src/mount.js` (Windows-only: `rclone`,
`taskkill`, `net use`). No servidor o caminho de montagem **nunca é chamado**; ainda
assim, o ideal é extrair/encapsular a montagem para que o módulo compile/rode sem
dependências de Windows (ver Fase 1 do roadmap). O núcleo (`crypto.js`, `telegram.js`,
`index-store.js`, `webdav.js`) é portável; `audit.js` e `previas.js` também.

### 3.3 Camada web (adapter fino)

Sobre o `Engine`, expor:

- `HTTP` de sessão (login/logout, JWT em cookie `HttpOnly` + `SameSite=Strict`).
- Endpoints REST do drive (`/api/list`, `/api/upload`, `/api/download`, `/api/mkdir`,
  `/api/move`, `/api/delete`, `/api/search`, `/api/preview`).
- Proxy de bytes para o `DriveServer` (streaming + Range) — reaproveita 100% da lógica
  de download cifrado.
- Metadados de compartilhamento/busca próprios da web.

---

## 4. `docker-compose.yml` de exemplo

> Exemplo ilustrativo. Ajuste domínio, e-mails e nomes de segredo.

```yaml
# docker-compose.yml (exemplo)
services:
  app:
    build:
      context: .
      dockerfile: Dockerfile
    image: televault-app:latest
    restart: unless-stopped
    env_file: [.env]
    environment:
      NODE_ENV: production
      TELEVAULT_DATA_DIR: /data
      TELEVAULT_WEBDAV_PORT: "48721"
      TELEVAULT_WEBDAV_BIND: "127.0.0.1"
    secrets:
      - televault_api_id
      - televault_api_hash
      - televault_master_password
      - televault_session_secret
    volumes:
      - televault-data:/data
    # WebDAV NÃO é publicado; só a rede interna fala com ele.
    expose:
      - "48721"
      - "3000"           # BFF + UI
    networks: [televault-net]
    healthcheck:
      test: ["CMD", "node", "scripts/healthcheck.js"]
      interval: 30s
      timeout: 5s
      retries: 5
      start_period: 60s
    deploy:
      resources:
        limits:
          cpus: "2.0"
          memory: 2g

  proxy:
    image: caddy:2-alpine
    restart: unless-stopped
    depends_on: [app]
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"    # HTTP/3 (opcional)
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
      - caddy-config:/config
    networks: [televault-net]

  # Opcional: atualização automática de imagem
  watchtower:
    image: containrrr/watchtower:latest
    restart: unless-stopped
    profiles: [auto-update]
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
    command: --cleanup --schedule "0 0 4 * * *" app

networks:
  televault-net:
    driver: bridge

volumes:
  televault-data:
  caddy-data:
  caddy-config:

secrets:
  televault_api_id:
    file: ./secrets/televeault_api_id.txt
  televault_api_hash:
    file: ./secrets/televault_api_hash.txt
  televault_master_password:
    file: ./secrets/televault_master_password.txt
  televault_session_secret:
    file: ./secrets/televault_session_secret.txt
```

**Alternativa de proxy (Traefik):** trocar `proxy` por `traefik:v3` com *labels* no
serviço `app` (`traefik.http.routers...tls.certresolver=le`) e provider Docker. Caddy foi
preferido por ser 1 arquivo (`Caddyfile`) e HTTPS automático sem labels:

```caddyfile
# Caddyfile (exemplo)
drive.exemplo.com {
    encode gzip
    reverse_proxy app:3000
    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options "nosniff"
        Referrer-Policy "strict-origin-when-cross-origin"
    }
}
```

**Rotas internas (BFF → WebDAV):** o BFF fala `http://127.0.0.1:48721`; o proxy fala só
com `app:3000`. Nada de WebDAV exposto.

---

## 5. Dockerfile de exemplo (multi-stage) e variáveis de ambiente

### 5.1 Dockerfile

```dockerfile
# ---- build ----
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY docs ./docs
# compila TypeScript do núcleo (e do novo BFF/UI)
RUN npm run build --if-present

# ---- runtime ----
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    TELEVAULT_DATA_DIR=/data
RUN useradd -r -u 10001 -m appuser
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# volume de dados
RUN mkdir -p /data && chown -R appuser:appuser /data /app
USER appuser
EXPOSE 3000
# Entrypoint: inicia BFF (que por sua vez sobe o DriveServer em loopback)
CMD ["node", "dist/server.js"]
```

Notas:

- **Não** copiar `vendor/` (rclone.exe/winfsp.msi) — são Windows-only.
- Rodar como **usuário não-root** (`appuser`).
- Se a UI for Next.js, o stage de build roda `next build` e o runtime usa
  `next start` (ou *standalone output*) em vez de `dist/server.js`.
- Fixar a imagem base por digest (ex.: `node:22-bookworm-slim@sha256:...`) para builds
  reproduzíveis.

### 5.2 Variáveis de ambiente e segredos

| Variável | Origem | Uso |
| :--- | :--- | :--- |
| `TELEVAULT_API_ID` | env / secret | `api_id` do Telegram (`chave-api.js` já lê `TELEVAULT_API_ID`) |
| `TELEVAULT_API_HASH` | env / secret | `api_hash` (32 hex) |
| `TELEVAULT_MASTER_PASSWORD` | **secret** | senha mestra para auto-unlock no boot |
| `TELEVAULT_SESSION` | secret (opcional) | sessão MTProto (StringSession) pré-existente |
| `TELEVAULT_SESSION_SECRET` | secret | chave de assinatura de JWT/cookies de sessão web |
| `TELEVAULT_DATA_DIR` | env | raiz dos dados persistentes (`/data`) |
| `TELEVAULT_WEBDAV_PORT` | env | porta loopback do WebDAV (padrão 48721) |
| `TELEVAULT_CHANNEL_TITLE` | env (opcional) | título do canal (default `TeleVault Storage`) |
| `TELEVAULT_USERS` / BD | — | usuários web (login) |
| `TELEVAULT_2FA_REQUIRED` | env | força TOTP |

Compatibilidade: `chave-api.js` aceita prefixo legado `TELEDISCO_` também; manter
`TELEVAULT_` como canônico (igual ao `brand.envPrefix`).

> Atenção: `chave-api.js` hoje lê credenciais do **`process.env`** apenas se não houver
> `config`. No servidor, injetar via env/secret e deixar o `config` sem credenciais, ou
> semear o `config` no boot. Definir uma política única para evitar ambiguidade.

---

## 6. Modelo de segurança

### 6.1 TLS

- Terminação TLS no proxy (Caddy/Traefik), **TLS 1.2+** (idealmente 1.3), HSTS,
  redirect 80→443.
- Rede interna do Compose isolada; apenas `80/443` publicados.
- WebDAV loopback nunca exposto.

### 6.2 Autenticação de usuários

- **Login web** com usuário/senha: hash com **argon2id** (ou `scrypt`, já disponível no
  `node:crypto`) — nunca texto claro.
- **Sessão**: JWT assinado com `TELEVAULT_SESSION_SECRET`, entregue em cookie
  `HttpOnly`, `Secure`, `SameSite=Strict`; expiração curta + refresh.
- **2FA (TOTP)**: opcional por usuário, com *backup codes*; segredo TOTP cifrado em
  repouso com a chave do servidor.
- **Rate limiting** e *lockout* no endpoint de login; CSRF token para mutações.
- **RBAC** mínimo: `admin` (gerencia cofre/segredos) vs `leitor` (só navega/baixa),
  útil quando há convidados.

### 6.3 Gestão de segredos

- Usar **Docker secrets** (`/run/secrets/*`) para `api_id`, `api_hash`, senha mestra e
  segredo de sessão — nunca em variáveis de ambiente visíveis em `docker inspect` nem
  no `docker-compose.yml` versionado.
- No boot, o app lê o arquivo de secret e faz o **auto-unlock** do cofre
  (`vaultManager.unlock({ password })`), mantendo a chave só em RAM.
- **DPAPI não existe no Linux**: o campo `config.masterKey` (que o desktop grava em
  claro no config protegido por DPAPI) **não deve ser usado**. Preferir:
  1. auto-unlock por secret no boot; ou
  2. importar um payload **`TVKEY1`** cifrado, cujo `exportPassword` também vem de secret.

### 6.4 Isolamento

- Container **não-root**, *read-only root filesystem* quando possível (só `/data` e
  `/tmp` graváveis), `cap_drop: [ALL]`, `no-new-privileges`.
- Sem `docker.sock` para o app (só o Watchtower, se habilitado).
- Egress restrito ao necessário (Telegram: 149.154.0.0/16 e 91.108.0.0/16 em TCP 443).

### 6.5 Backup e restore do volume

- **Backup do Telegram já existe**: o índice remoto cifrado `televault-index.bin`
  (`TVLT1`) é a fonte de verdade portável. O volume é sobretudo cache/temp.
- Ainda assim, backup do volume:
  - `docker run --rm -v televault-data:/v -v $PWD:/b alpine tar czf /b/televault-data.tgz -C /v .`
  - ou *snapshot* do provedor da VPS.
- **Restore**: subir o container vazio e importar `TVKEY1` **ou** deixar o cofre
  desbloquear e restaurar o índice do canal (comportamento já existente em
  `engine.js::_loadIndex` / `vault-manager.js::_unlockRemoteLocked`).
- **Teste de restore** em periodicidade definida (o backup que nunca foi restaurado não é
  backup).

### 6.6 Criptografia em repouso

- O conteúdo no Telegram já é **AES-256-GCM em blocos de 1 MiB** (`crypto.js`), com AAD
  ligando `fileId`+`partIndex`+`blockIndex`+`plainLen`.
- Chaves de arquivo (256-bit) embrulhadas por arquivo com AAD `televault:fk:<fileId>`.
- Índice remoto `TVLT1` com HKDF-SHA256 (info `televault:index:v1`).
- No host: considerar **LUKS/criptografia de disco** do volume e **permissões 0700**.
  O índice local (`indice.json`) contém apenas metadados de árvore (nomes de arquivos),
  não conteúdo — mas ainda vale protegê-lo.

---

## 7. Passo a passo de instalação numa VPS (Ubuntu + Docker)

1. **Provisionar VPS** Ubuntu 22.04/24.04 LTS (≥2 vCPU, ≥2 GB RAM, disco conforme cache).
2. **Endurecer SSH**: chave pública, desabilitar login por senha/root
   (`/etc/ssh/sshd_config`), instalar `fail2ban`.
3. **Atualizar e criar usuário** com `sudo` (não operar como root).
4. **DNS**: criar registro `A` (e `AAAA` se houver IPv6) `drive.exemplo.com` →
   IP da VPS. Aguardar propagação.
5. **Firewall (ufw):**
   ```bash
   sudo ufw default deny incoming
   sudo ufw default allow outgoing
   sudo ufw allow OpenSSH
   sudo ufw allow 80/tcp
   sudo ufw allow 443/tcp
   sudo ufw enable
   sudo ufw status verbose
   ```
6. **Instalar Docker Engine + Compose plugin** (repositório oficial), adicionar o
   usuário ao grupo `docker`.
7. **Baixar o projeto** na VPS (git clone) em `/opt/televault`.
8. **Criar `secrets/`** com permissões restritas (`chmod 600`, `chown` do processo):
   `TELEVAULT_API_ID`, `TELEVAULT_API_HASH`, `TELEVAULT_MASTER_PASSWORD`,
   `TELEVAULT_SESSION_SECRET`.
9. **Criar `.env`** (sem segredos) e ajustar `Caddyfile` com o domínio.
10. **Subir:** `docker compose up -d --build`.
11. **Obtenção de certificado:** automática via Caddy (ACME/Let's Encrypt) ao primeiro
    acesso HTTPS a `drive.exemplo.com`. Verificar: `docker compose logs proxy`.
12. **Primeiro login no Telegram:** se não houver `TELEVAULT_SESSION`, expor
    temporariamente a rota de login (código/QR) **atrás da autenticação web** e concluir
    o login; a sessão fica em `config.session` no volume.
13. **Inicializar/desbloquear o cofre:** criar senha mestra (ou desbloquear com a
    existente) e conferir o índice restaurado do canal.
14. **Hardening final:** desabilitar qualquer rota de bootstrap, revisar logs, ativar
    Watchtower (perfil `auto-update`) ou atualização manual programada.

---

## 8. Mapeamento feature-by-feature (desktop → web)

| Recurso desktop | Módulo de origem (`src/`) | Equivalente web (BFF + UI) |
| :--- | :--- | :--- |
| Login MTProto (código/QR/senha) | `telegram.js`, `engine.js` | Rota de login protegida; mesma sessão por volume |
| Cofre: criar/desbloquear/bloquear | `engine/vault-manager.js` | Auto-unlock por secret + botões admin na UI |
| Trocar senha mestra (rekey) | `vault-manager.js::changePassword` | Endpoint admin; re-embrulha `fileKey`s |
| Exportar/importar `TVKEY1` | `crypto.js`, `vault-manager.js` | Upload/download do JSON pela UI |
| Navegar pastas | `index-store.js`, WebDAV PROPFIND | Árvore via `IndexStore` + grid/lista |
| Upload | `webdav.js::_put`, `telegram.js::uploadFile` | BFF proxy `PUT` (streaming cifrado, progresso via SSE) |
| Download / Range | `webdav.js::_get`, `crypto.js` | Proxy `GET` com `Range` (vídeo/áudio/preview) |
| Preview (imagens/vídeo/PDF) | `previas.js`, `webdav.js` | URL assinada + `Range`; thumb a partir do 1º bloco |
| Miniaturas | `miniaturas.js` | Thumb lazy server-side (reusa cache de prévias) |
| Criar/renomear/mover/apagar pasta | `webdav.js` MKCOL/MOVE/DELETE | Endpoints REST equivalentes |
| Busca | (navegação por índice) | Busca server-side sobre `IndexStore` (nome/pasta/tipo/tamanho) |
| Compartilhar | **não existe no desktop** | Novo: link público com token, validade e escopo (path) |
| Histórico de transferências | `engine.js::_transferHistory` | Lista + SSE de progresso |
| Sincronização multi-dispositivo | `sync.js`, `index-sync-coordinator.js` | Mantida; *short-poll* ao canal (mesmo índice) |
| Importar mídia de conversas | `sync.js`, `telegram.js::scanMedia` | Reuso direto (backend), disparado pela UI |
| Canais por pasta | `pastas.js` | Reuso direto (backend) |
| Auditoria (HMAC/Merkle) | `audit.js`, `engine/audit-service.js` | Página de auditoria (somente leitura) |
| Logs em tempo real | `engine.js::logLines` | SSE `/api/logs` + stream para o container |
| Verificar integridade | `engine/integrity-checker.js` | Botão "verificar" + resultado |
| Cache de prévias | `previas.js` | Persistido no volume; métricas na UI |
| Montagem `T:` (rclone/WinFsp) | `mount.js` | **Não aplicável** no servidor (removido/encapsulado) |
| Atualização do app | `updater.js` (electron-updater) | Atualização de imagem Docker (Watchtower/manual) |

---

## 9. Operação

### 9.1 Logs

- Logs do app em **JSON lines** (`ts`, `level`, `event`, `msg`, campos extras) para
  stdout/stderr; Docker captura via driver `json-file` (ou `local`).
- Manter o buffer em memória (`engine.js::logLines`, 300 linhas) para o painel da UI,
  mas a **fonte durável** é o stdout do container.
- Rotação: `logging: { driver: "json-file", options: { max-size: "10m", max-file: "5" } }`.
- Nunca logar chave mestra, `fileKey`, senha ou `api_hash`.

### 9.2 Healthcheck

- Endpoint `GET /healthz` no BFF retornando: status do processo, conexão MTProto
  (`isSessionValid`), status do cofre (`vaultStatus()`), `IndexStore.stats()` e
  espaço em disco.
- `HEALTHCHECK` do Docker aponta para um script que consulta esse endpoint (e o
  `/healthz` interno do WebDAV se aplicável).
- Evitar healthcheck que toque o Telegram a cada 30s (rate limit) — checar estado em
  memória e só pingar o Telegram com *backoff*.

### 9.3 Atualização de imagem

- Manual: `docker compose pull && docker compose up -d`.
- Automática (opcional): Watchtower no perfil `auto-update`, janela noturna, `--cleanup`.
- Fixar **tags imutáveis** (ex.: `televault-app:1.3.0` ou digest) e ter rollback
  (`docker compose up -d` com a tag anterior).
- UI pode consultar a versão da imagem e exibir aviso de atualização (substitui
  `updater.js`).

### 9.4 Métricas

- `/metrics` no formato **Prometheus**: uploads/downloads ativos, bytes/s (EWMA já
  presente em `webdav.js::_track`), nº de arquivos/pastas, tamanho do índice, latência
  MTProto (`lastPingMs`), tamanho do cache de prévias, erros por minuto.
- Opcional: `node_exporter` + `cadvisor` no host e um `prometheus`/`grafana` ou apenas
  um coletor leve.

### 9.5 Limites de recursos

- `deploy.resources.limits` no Compose (ex.: 2 CPU / 2 GB) — o streaming cifrado é
  CPU-bound no AES e memória-bound no manuseio de blocos de 1 MiB.
- Limitar tamanho do cache de prévias (`previas.js` já tem teto de 1 GiB com *trim* LRU).
- Limitar uploads simultâneos (`clampTransfers`, 1–10; default 4) para não estourar
  *flood limits* do Telegram.
- Log rotation e *tmp* limpo (o WebDAV já remove `*.part` órfãos).

---

## 10. Roadmap em fases (estimativas e riscos)

> Estimativas em *dev-weeks* de uma pessoa familiarizada com a base. Calibrar com a
> equipe.

### Fase 0 — Fundação (≈0,5–1 semana)

- Extrair/encapsular `mount.js` do caminho do servidor (guardar `require` para não
  quebrar build Linux).
- Definir política de credenciais (env/secret vs `config`) e auto-unlock por secret.
- Endpoint `/healthz` e logging JSON.
- **Riscos:** dependências implícitas de Windows no boot. **Mitigação:** smoke test
  subindo o `Engine` em container Linux.

### Fase 1 — BFF mínimo sobre o engine (≈1–2 semanas)

- Subir `DriveServer` em loopback e expor `/api/list`, `/api/download`, `/api/upload`
  (proxy + Range), `/api/mkdir`, `/api/move`, `/api/delete`.
- Autenticação web básica (login + JWT em cookie) e cofre (unlock/lock).
- **Riscos:** semântica de `Range` em proxies reversos. **Mitigação:** `proxy_buffering off`,
  testar vídeos grandes via `curl -r`.

### Fase 2 — UI estilo Google Drive (≈2–4 semanas)

- Next.js + Tailwind + shadcn/ui: árvore, breadcrumbs, grid/lista, upload com progresso
  (SSE), download, preview (imagem/vídeo/PDF), busca.
- **Riscos:** listas grandes travando a UI. **Mitigação:** virtualização + paginação no
  `/api/list`.

### Fase 3 — Colaboração e metadados (≈1–2 semanas)

- Compartilhar por link (token, escopo de path, expiração, opcional senha).
- Favoritos, recentes, tags; busca avançada (tipo/tamanho/data).
- **Riscos:** vazamento por link público. **Mitigação:** tokens aleatórios longos,
  revogação, escopo restrito, auditoria.

### Fase 4 — Operação e hardening (≈1–2 semanas)

- Docker secrets, não-root, *read-only rootfs*, métricas, Watchtower, backup/restore
  testado, 2FA e RBAC.
- **Riscos:** auto-unlock expõe cofre se o host for comprometido. **Mitigação:** menor
  privilégio, LUKS, rotação de segredos, auditoria.

### Fase 5 — Convivência desktop/web e multiusuário (≈1–2 semanas)

- Estratégia de escrita única / read-only; reconciliação de índice.
- Multiusuário com permissões por pasta (opcional).
- **Riscos:** corrupção de índice por escritas concorrentes. **Mitigação:** *lock* de
  escrita (ver §11).

---

## 11. Convivência com o app desktop

### 11.1 Mesmo canal e mesmo índice?

- **Mesmo canal Telegram**: sim — a web usa o mesmo `channelTitle`/marcador, então
  encontra e usa o canal já existente (`telegram.js::_findExistingDriveChannel`).
- **Mesmo índice cifrado**: sim — a web lê/escreve `televault-index.bin` (`TVLT1`) com a
  **mesma chave mestra**. É o que permite alternar entre desktop e web sem reimportar
  nada.
- **Importante:** a chave mestra precisa ser a **mesma** nos dois. Exportar do desktop
  (`TVKEY1`) e importar na web (ou vice-versa) é o caminho de migração.

### 11.2 Uma instância escrevendo por vez?

Recomendado **sim**, pelo menos no início:

- O backup de índice é **substituição da mensagem fixada** (`backupIndex` → *pin*), não um
  *merge* incremental. Duas instâncias desbloqueadas gravando ao mesmo tempo tendem a
  **última-escrita-vence** e podem perder mudanças.
- O `IndexSyncCoordinator` (`engine/index-sync-coordinator.js`) e o *merge* em três vias
  (`sync.js`) mitigam leituras concorrentes, mas **não substituem um lock de escrita**.

Mitigações (em ordem de menor esforço):

1. **Read-only na web** quando o desktop estiver ativo (e vice-versa) — a UI detecta a
   "posse" e bloqueia uploads.
2. **Lock por lease** no canal (uma mensagem de *lock* com TTL e heartbeat); a instância
   sem lease opera em modo somente leitura.
3. **Servidor como único escritor**: desktop passa a operar somente leitura e toda
   mutação vai para a VPS — modelo mais limpo a longo prazo.

### 11.3 Migração/reconexão

1. No desktop: **Exportar chave** (`TVKEY1`, com `exportPassword`).
2. Na VPS: importar o payload na inicialização (`vaultManager.importPayload`) — o
   `exportPassword` vem de secret.
3. Conferir `stats()` (nº de arquivos/pastas) nos dois lados.
4. Definir a política de escrita (read-only / lease / servidor-único).

### 11.4 Sessão MTProto

- Cada instância que conecta cria/usa sua própria **StringSession**. Várias sessões no
  mesmo usuário são permitidas pelo Telegram, mas **aumentam o risco de ban e de
  `AUTH_KEY_DUPLICATED`**. Evitar clonar a mesma sessão em dois lugares; se necessário,
  usar sessões distintas por instância.

---

## Apêndice A — Formatos e constantes relevantes (para a implementação)

| Item | Valor | Fonte |
| :--- | :--- | :--- |
| Tamanho do bloco cifrado | 1.048.576 B (1 MiB) | `crypto.js::ENC_BLOCK_SIZE` |
| Plaintext máx./bloco | 1.048.548 B | `PLAIN_BLOCK_SIZE` |
| Overhead/bloco | 28 B (IV 12 + tag 16) | `OVERHEAD` |
| Chave | AES-256 (32 B) | `KEY_SIZE` |
| KDF | scrypt N=32768, r=8, p=1, salt 32 B | `DEFAULT_SCRYPT_PARAMS` |
| Índice remoto | magic `TVLT1`, HKDF-SHA256 info `televault:index:v1` | `crypto.js` |
| Envelope de chave | AAD `televault:fk:<fileId>` | `FileKeyEnvelope` |
| Export de chave | formato `TVKEY1` | `VaultKeyExporter` |
| Índice local / base | `indice.json` / `indice-base.json` | `index-store.js` |
| Canal padrão | `TeleVault Storage` / `#televault-v1` | `brand.js` |
| Porta WebDAV padrão | 48721 | `engine.js` |

## Apêndice B — Checklist antes de expor à internet

- [ ] TLS válido + HSTS; 80→443.
- [ ] WebDAV **não** publicado; só rede interna.
- [ ] Secrets em Docker secrets (nada em `.env`/compose versionado).
- [ ] Container não-root, `cap_drop: ALL`, `no-new-privileges`.
- [ ] 2FA e rate limiting no login.
- [ ] Auto-unlock revisado (secret com permissão mínima).
- [ ] Backup do volume testado (restore real).
- [ ] Rotação de logs e limites de recursos.
- [ ] Aviso de privacidade na UI (VPS vê o plaintext quando desbloqueado).
- [ ] Política de escrita desktop↔web definida (read-only / lease / servidor-único).
