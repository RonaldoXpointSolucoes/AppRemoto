import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { GDriveClient } from './gdrive-client.mjs';

export const TOOLS = [
  {
    name: 'gdrive_auth_status',
    description:
      'Verifica o estado da autenticação OAuth2 DPAPI do Google Drive exclusivo do AppRemoto, cota disponível e estrutura de pastas.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'gdrive_auth_get_url',
    description:
      'Gera a URL oficial OAuth2 do Google para conectar o Google Drive ao MCP exclusivo gdrive-xpoint.',
    inputSchema: {
      type: 'object',
      properties: {
        redirectUri: { type: 'string', description: 'Redirect URI opcional (padrão do client_secret).' },
      },
    },
  },
  {
    name: 'gdrive_auth_exchange_code',
    description:
      'Troca o authorization code retornado pelo Google por tokens persistidos de forma segura com Windows DPAPI em .local/gdrive-mcp/.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        redirectUri: { type: 'string' },
      },
      required: ['code'],
    },
  },
  {
    name: 'gdrive_ensure_folder_structure',
    description:
      'Cria e valida automaticamente a árvore de pastas estruturada do AppRemoto no Google Drive (Instaladores Públicos, Pacotes, Backups, Logs).',
    inputSchema: {
      type: 'object',
      properties: {
        rootName: { type: 'string', default: 'AppRemoto-XPoint' },
        version: { type: 'string', default: '1.4.1' },
        publicInstallers: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'gdrive_list',
    description: 'Lista arquivos e pastas no Google Drive com filtro opcional por pasta pai e permissões públicas.',
    inputSchema: {
      type: 'object',
      properties: {
        folderId: { type: 'string' },
        query: { type: 'string' },
        pageSize: { type: 'number', default: 50 },
      },
    },
  },
  {
    name: 'gdrive_create_folder',
    description: 'Cria uma nova pasta no Google Drive (ou reutiliza existente), com opção de acesso público.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        parentId: { type: 'string' },
        makePublic: { type: 'boolean', default: false },
      },
      required: ['name'],
    },
  },
  {
    name: 'gdrive_upload_file',
    description:
      'Envia um arquivo local (incluindo executáveis grandes via Resumable Upload) para uma pasta do Google Drive e opcionalmente o torna público para download.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        folderId: { type: 'string' },
        name: { type: 'string' },
        mimeType: { type: 'string', default: 'application/octet-stream' },
        makePublic: { type: 'boolean', default: false },
        overwriteExisting: { type: 'boolean', default: true },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'gdrive_set_public',
    description:
      'Torna um arquivo ou pasta pública no Google Drive (anyone: reader) ou revoga acesso público, retornando URL direta de download.',
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string' },
        isPublic: { type: 'boolean', default: true },
      },
      required: ['fileId'],
    },
  },
  {
    name: 'gdrive_download_file',
    description: 'Baixa um arquivo do Google Drive por ID para um caminho local e verifica SHA-256.',
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string' },
        outputPath: { type: 'string' },
      },
      required: ['fileId', 'outputPath'],
    },
  },
  {
    name: 'gdrive_delete_file',
    description: 'Move para lixeira ou exclui permanentemente um arquivo do Google Drive (requer confirmed=true).',
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string' },
        permanent: { type: 'boolean', default: false },
        confirmed: { const: true },
      },
      required: ['fileId', 'confirmed'],
    },
  },
  {
    name: 'gdrive_sync_appremoto_installers',
    description:
      'Organiza a árvore oficial no Google Drive, faz upload dos instaladores Windows (x64, Win7, x86), libera links públicos e grava gdrive-mirrors.json para o AppRemoto.',
    inputSchema: {
      type: 'object',
      properties: {
        installersDir: { type: 'string' },
      },
    },
  },
];

export async function callGDriveTool(name, args = {}, client = new GDriveClient()) {
  switch (name) {
    case 'gdrive_auth_status':
      return client.getAuthStatus();
    case 'gdrive_auth_get_url':
      return client.getAuthUrl(args.redirectUri);
    case 'gdrive_auth_exchange_code':
      return client.exchangeCode(args.code, args.redirectUri);
    case 'gdrive_ensure_folder_structure':
      return client.ensureFolderStructure(args);
    case 'gdrive_list':
      return client.listFiles(args);
    case 'gdrive_create_folder':
      return client.findOrCreateFolder(args);
    case 'gdrive_upload_file':
      return client.uploadFile(args);
    case 'gdrive_set_public':
      return client.setFilePublic(args);
    case 'gdrive_download_file':
      return client.downloadFile(args);
    case 'gdrive_delete_file':
      return client.deleteFile(args);
    case 'gdrive_sync_appremoto_installers':
      return client.syncAppRemotoInstallers(args);
    default:
      throw new Error(`Ferramenta desconhecida: ${name}`);
  }
}

export async function handleJsonRpcMessage(message, client = new GDriveClient()) {
  if (!message || typeof message !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const { id, method, params = {} } = message;
  if (method === 'notifications/initialized') return null;
  if (id === undefined) return null;

  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'gdrive-xpoint', version: '1.0.0' },
        },
      };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }
    if (method === 'tools/call') {
      const data = await callGDriveTool(params?.name, params?.arguments || {}, client);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          isError: false,
        },
      };
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  } catch (error) {
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32000,
        message: error instanceof Error ? error.message : 'Google Drive MCP error',
      },
    };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const client = new GDriveClient();
  createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const res = await handleJsonRpcMessage(msg, client);
    if (res) {
      process.stdout.write(`${JSON.stringify(res)}\n`);
    }
  });
}
