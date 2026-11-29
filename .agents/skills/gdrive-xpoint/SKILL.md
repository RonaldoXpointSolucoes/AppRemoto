---
name: gdrive-xpoint
description: Consultar, organizar pastas, enviar instaladores/backups e gerenciar permissões públicas no Google Drive exclusivo do AppRemoto via MCP local (gdrive-xpoint) com credenciais DPAPI.
---

# Google Drive XPoint (MCP Exclusivo do AppRemoto)

Use o MCP `gdrive-xpoint` para armazenar instaladores, backups de diagnóstico, pacotes e logs do AppRemoto no Google Drive com árvore de pastas organizada e links públicos controlados.

## Estrutura oficial no Google Drive

- `AppRemoto-XPoint/` (raiz privada do projeto)
  - `01-Instaladores-Publicos/` (`anyone:reader`)
    - `v1.4.1/Windows-10-11-x64/`
    - `v1.4.1/Windows-7-SP1/`
    - `v1.4.1/Windows-32bits-x86/`
    - `v1.4.1/Configuradores-Leves/`
  - `02-Pacotes-Personalizados/` (privado)
  - `03-Backups-Diagnosticos/` (privado)
  - `04-Logs-Sistema/` (privado)

## Ferramentas principais

1. `gdrive_auth_status`: verifica se o OAuth2 DPAPI está conectado e retorna cota disponível em GB.
2. `gdrive_auth_get_url` / `gdrive_auth_exchange_code`: conclui a autorização OAuth2 caso o token ainda não tenha sido emitido.
3. `gdrive_ensure_folder_structure`: garante todas as pastas do projeto no Drive.
4. `gdrive_upload_file`: envia arquivos (inclusive executáveis `.exe` grandes via *Resumable Upload*) e pode publicar com `makePublic: true`.
5. `gdrive_set_public`: alterna a permissão pública (`anyone: reader`) de um arquivo ou pasta e retorna `webViewLink`, `webContentLink` e `directDownloadUrl`.
6. `gdrive_sync_appremoto_installers`: publica todos os instaladores atuais de `apps/panel/public/installers/` no Google Drive e atualiza `gdrive-mirrors.json`.

## Segurança e credenciais

- O OAuth `client_secret` e `refresh_token` ficam protegidos por Windows DPAPI exclusivamente em `.local/gdrive-mcp/` (fora do Git).
- Nunca copie `client_secret`, `refresh_token` ou `access_token` para código, logs ou chat.
- Exclua arquivos públicos somente para artefatos destinados a download (como os binários públicos dos instaladores sem capability secreta embutida) ou links explicitamente autorizados.
