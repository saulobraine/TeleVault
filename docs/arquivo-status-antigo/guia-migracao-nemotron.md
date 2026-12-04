## Guia Completo: Migrar Banda Inteira para Nemotron 3 Ultra via opencode.json

### 1. Criar/Verificar opencode.json na raiz do projeto
```bash
cat > opencode.json << 'EOF'
{
  "model": "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
  "provider": "openrouter"
}
EOF
```

### 2. Confirmar preset "Nemotron 3 Ultra" (já existe)
```bash
maestri preset show "Nemotron 3 Ultra"
# Deve mostrar: Command: opencode (sem --model)
```

### 3. Listar agentes da banda alvo
```bash
maestri list
```

### 4. Migrar cada agente com --replace (preserva tudo)
```bash
# Banda "Cofre TeleDrive" - 9 agentes:
maestri recruit --preset "Nemotron 3 Ultra" --replace "Stitch Designer - Loom"
maestri recruit --preset "Nemotron 3 Ultra" --replace "QA Visual - Iris"
maestri recruit --preset "Nemotron 3 Ultra" --replace "GitHub Manager - GitOps"
maestri recruit --preset "Nemotron 3 Ultra" --replace "Code Reviewer - Watchtower"
maestri recruit --preset "Nemotron 3 Ultra" --replace "Electron UI/UX - Prism"
maestri recruit --preset "Nemotron 3 Ultra" --replace "Core Architect - Kestrel"
maestri recruit --preset "Nemotron 3 Ultra" --replace "Crypto & Security - Cipher"
maestri recruit --preset "Nemotron 3 Ultra" --replace "QA & Testes - Vektor"
maestri recruit --preset "Nemotron 3 Ultra" --replace "Build & Hardening - Anvil"
```

### 5. Verificar migração
```bash
maestri list
```

---

### O que --replace PRESERVA automaticamente
| Item | Preservado? |
|------|-------------|
| Conexões com portais (TeleVault, TeleVault #2) | ✅ |
| Conexões com notas (Plano-TeleDrive-Criptografado) | ✅ |
| Roles atribuídas | ✅ |
| Posições no canvas | ✅ |
| Rotinas agendadas (maestri routines) | ✅ |
| Histórico de chat Maestri | ✅ |
| Banda (Cofre TeleDrive) e ropes internos | ✅ |
| Ícones/cores personalizados | ✅ |

### O que NÃO preserva (reinicia do zero)
- Contexto nativo do provedor anterior (chat OpenCode/Claude/Codex)
- Use `maestri recall` se precisar recuperar contexto

---

### Notas importantes
- **Preset "Nemotron 3 Ultra" roda `opencode` puro** — lê modelo do `opencode.json` do projeto
- Não use `--model` no preset; o config do projeto controla o modelo
- Para mudar modelo no futuro: edite `opencode.json` e reinicie agentes com `--replace`
- Funciona em qualquer workspace/banda que use este projeto como diretório

---

### Agentes da banda "Cofre TeleDrive" (referência)
| # | Nome | Role |
|---|------|------|
| 1 | Stitch Designer - Loom | Stitch UI/UX Specialist |
| 2 | QA Visual - Iris | Visual Pixel-Perfect QA |
| 3 | GitHub Manager - GitOps | GitHub Manager |
| 4 | Code Reviewer - Watchtower | Code Reviewer & Auditor |
| 5 | Electron UI/UX - Prism | Electron UI/UX Engineer |
| 6 | Core Architect - Kestrel | Core Architect (Electron & WebDAV) |
| 7 | Crypto & Security - Cipher | Crypto & Security Specialist |
| 8 | QA & Testes - Vektor | QA & Crypto Test Engineer |
| 9 | Build & Hardening - Anvil | Windows Build & Hardening Engineer |

---

### Comandos úteis pós-migração
```bash
# Ver status de todos os pisos
maestri floor list

# Ver rotinas ativas
maestri routines list

# Testar um agente
maestri ask "Stitch Designer - Loom" "Qual modelo você está usando?"
```