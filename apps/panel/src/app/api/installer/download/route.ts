import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NextResponse, type NextRequest } from 'next/server';
import { GenericInstallerPackageSchema } from '@appremoto/contracts';
import defaultMirrors from '../../../../features/setup/gdrive-mirrors.json';

const GENERIC_MARKER = Buffer.from('XPOINT_GENERIC_V1', 'utf8');

interface InstallerManifest {
  version?: string;
  path?: string;
  sha256?: string;
  bytes?: number;
  googleDriveUrl?: string;
}

interface GDriveMirrorsFile {
  installers?: Record<string, { version?: string; directDownloadUrl?: string; sha256?: string; bytes?: number }>;
}

function resolvePublicDir(): string {
  const direct = path.join(process.cwd(), 'public');
  if (existsSync(path.join(direct, 'installers', 'complete-manifest.json'))) {
    return direct;
  }
  const nested = path.join(process.cwd(), 'apps', 'panel', 'public');
  if (existsSync(path.join(nested, 'installers', 'complete-manifest.json'))) {
    return nested;
  }
  return direct;
}

async function resolveMirrorsUrl(
  archKey: 'x64' | 'x86' | 'win7',
  publicDir: string,
  expectedVersion?: string,
): Promise<string | null> {
  const pickMatchingUrl = (file: GDriveMirrorsFile | undefined): string | null => {
    const entry = file?.installers?.[archKey];
    if (!entry || (expectedVersion && entry.version && entry.version !== expectedVersion)) {
      return null;
    }
    return typeof entry.directDownloadUrl === 'string' && entry.directDownloadUrl.startsWith('https://')
      ? entry.directDownloadUrl
      : null;
  };
  try {
    const publicMirrorsPath = path.join(publicDir, 'installers', 'gdrive-mirrors.json');
    if (existsSync(/*turbopackIgnore: true*/ publicMirrorsPath)) {
      const raw = await readFile(/*turbopackIgnore: true*/ publicMirrorsPath, 'utf8');
      const url = pickMatchingUrl(JSON.parse(raw) as GDriveMirrorsFile);
      if (url) return url;
    }
  } catch {
    // Ignore malformed optional mirrors file
  }
  return pickMatchingUrl(defaultMirrors as GDriveMirrorsFile);
}

function isValidExeBuffer(buf: Buffer, manifest?: InstallerManifest): boolean {
  if (buf.byteLength < 1024 || buf[0] !== 0x4d || buf[1] !== 0x5a) {
    return false;
  }
  if (manifest?.bytes && buf.byteLength !== manifest.bytes) {
    return false;
  }
  if (manifest?.sha256) {
    const hash = createHash('sha256').update(buf).digest('hex');
    if (hash !== manifest.sha256) return false;
  }
  return true;
}

async function resolveBaseExecutable(
  publicDir: string,
  exePath: string,
  archKey: 'x64' | 'x86' | 'win7',
  manifest: InstallerManifest,
): Promise<Buffer> {
  if (existsSync(exePath)) {
    const info = await stat(exePath);
    if (info.size > 1024) {
      const localBytes = await readFile(exePath);
      if (isValidExeBuffer(localBytes, manifest)) {
        return localBytes;
      }
    }
  }

  const tmpCachePath = path.join(os.tmpdir(), 'appremoto-installers', path.basename(exePath));
  if (existsSync(tmpCachePath)) {
    const cachedBytes = await readFile(tmpCachePath);
    if (isValidExeBuffer(cachedBytes, manifest)) {
      return cachedBytes;
    }
  }

  const driveUrl = manifest.googleDriveUrl || (await resolveMirrorsUrl(archKey, publicDir, manifest.version));
  if (driveUrl && (driveUrl.startsWith('https://drive.usercontent.google.com/') || driveUrl.startsWith('https://drive.google.com/'))) {
    const response = await fetch(driveUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(45_000),
    });
    if (response.ok) {
      const remoteBuf = Buffer.from(await response.arrayBuffer());
      if (isValidExeBuffer(remoteBuf, manifest)) {
        try {
          await mkdir(path.dirname(tmpCachePath), { recursive: true });
          await writeFile(tmpCachePath, remoteBuf);
        } catch {
          // Ignore non-writable cache error
        }
        return remoteBuf;
      }
    }
  }

  throw new Error('INSTALLER_PREPARING');
}

function decodeBase64Url(input: string): string {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  return Buffer.from(padded, 'base64').toString('utf8');
}

export async function GET(request: NextRequest) {
  const encodedPkg = request.nextUrl.searchParams.get('p');
  const archParam = request.nextUrl.searchParams.get('arch');
  const isX86 = archParam === 'x86' || archParam === '32';
  const isWin7 = archParam === 'win7' || archParam === 'w7';
  const archKey: 'x64' | 'x86' | 'win7' = isWin7 ? 'win7' : isX86 ? 'x86' : 'x64';

  if (!encodedPkg) {
    return NextResponse.json(
      { error: { code: 'MISSING_PACKAGE', message: 'Link de instalador inválido ou incompleto.' } },
      { status: 400, headers: { 'cache-control': 'no-store' } }
    );
  }

  let parsedPkg: ReturnType<typeof GenericInstallerPackageSchema.safeParse>;
  try {
    const rawJson = decodeBase64Url(encodedPkg);
    parsedPkg = GenericInstallerPackageSchema.safeParse(JSON.parse(rawJson));
  } catch {
    return NextResponse.json(
      { error: { code: 'INVALID_PACKAGE', message: 'Link de instalador inválido.' } },
      { status: 400, headers: { 'cache-control': 'no-store' } }
    );
  }

  if (!parsedPkg.success) {
    return NextResponse.json(
      { error: { code: 'INVALID_PACKAGE', message: 'Dados de autorização do instalador inválidos.' } },
      { status: 400, headers: { 'cache-control': 'no-store' } }
    );
  }

  try {
    const publicDir = resolvePublicDir();
    const manifestName = isWin7
      ? 'complete-manifest-win7.json'
      : isX86
        ? 'complete-manifest-x86.json'
        : 'complete-manifest.json';
    const defaultExePath = isWin7
      ? '/installers/xpoint-complete-1.4.5-win7.exe'
      : isX86
        ? '/installers/xpoint-complete-1.4.5-x86.exe'
        : '/installers/xpoint-complete-1.4.5.exe';
    const downloadFilename = isWin7
      ? 'XPoint-Instalar-Completo-Win7.exe'
      : isX86
        ? 'XPoint-Instalar-Completo-32bits.exe'
        : 'XPoint-Instalar-Completo.exe';

    const manifestRaw = await readFile(path.join(publicDir, 'installers', manifestName), 'utf8');
    const manifest = JSON.parse(manifestRaw) as InstallerManifest;
    const relativePath = (manifest.path || defaultExePath).replace(/^\/+/, '');
    const exePath = path.join(publicDir, relativePath);
    const baseBytes = await resolveBaseExecutable(publicDir, exePath, archKey, manifest);

    const pkgBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        installerId: parsedPkg.data.installerId,
        installerToken: parsedPkg.data.installerToken,
      }),
      'utf8'
    );
    const sizeBuf = Buffer.alloc(4);
    sizeBuf.writeUInt32LE(pkgBytes.byteLength, 0);

    const fullBuffer = Buffer.concat([baseBytes, pkgBytes, sizeBuf, GENERIC_MARKER]);

    return new NextResponse(fullBuffer, {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="${downloadFilename}"`,
        'content-length': String(fullBuffer.byteLength),
        'x-xpoint-source': 'coolify-or-gdrive-verified',
        'cache-control': 'no-store',
      },
    });
  } catch (err) {
    const isPreparing = err instanceof Error && err.message === 'INSTALLER_PREPARING';
    return NextResponse.json(
      {
        error: {
          code: isPreparing ? 'INSTALLER_PREPARING' : 'INSTALLER_UNAVAILABLE',
          message: isPreparing
            ? 'Os binários do instalador ainda estão sendo preparados no servidor. Tente novamente em instantes ou utilize o link público do Google Drive.'
            : 'Não foi possível preparar o arquivo do instalador.',
        },
      },
      { status: 503, headers: { 'cache-control': 'no-store' } }
    );
  }
}
