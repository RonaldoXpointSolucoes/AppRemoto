import { GDriveClient } from './gdrive-client.mjs';

const args = process.argv.slice(2);
const client = new GDriveClient();

const importIndex = args.indexOf('--import-secret');
if (importIndex !== -1 && args[importIndex + 1]) {
  const result = client.importClientSecretFile(args[importIndex + 1]);
  console.log('Client OAuth importado com segurança (DPAPI):', result);
}

if (args.includes('--status')) {
  const status = await client.getAuthStatus();
  console.log(JSON.stringify(status, null, 2));
  process.exit(0);
}

if (args.includes('--sync')) {
  const syncResult = await client.syncAppRemotoInstallers();
  console.log('Sincronização concluída no Google Drive:', JSON.stringify(syncResult, null, 2));
  process.exit(0);
}

if (args.includes('--auth') || !args.length) {
  console.log('Iniciando fluxo OAuth2 local para conectar Google Drive ao AppRemoto...');
  console.log('Abra a URL exibida abaixo no navegador e autorize o acesso ao Google Drive:\n');
  const authResult = await client.authorizeInteractiveBrowser({ port: 8897 });
  console.log('Autorização concluída e salva com DPAPI em .local/gdrive-mcp/:', authResult);
}
