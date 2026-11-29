import { GenericInstallerPackageSchema, type GenericInstallerPackage } from '@appremoto/contracts';
import { z } from 'zod';

export type InstallerArch = 'x64' | 'x86' | 'win7';

export interface InstallerLoadProgress {
  arch: InstallerArch;
  phase: 'manifest' | 'downloading' | 'verifying' | 'fallback-drive';
  loadedBytes: number;
  totalBytes: number;
  percent: number;
}

type ProgressListener = (progress: InstallerLoadProgress) => void;
const progressListeners = new Set<ProgressListener>();

export function subscribeInstallerLoadProgress(listener: ProgressListener): () => void {
  progressListeners.add(listener);
  return () => {
    progressListeners.delete(listener);
  };
}

function emitProgress(progress: InstallerLoadProgress): void {
  for (const listener of progressListeners) {
    try {
      listener(progress);
    } catch {
      // Ignore UI subscriber errors
    }
  }
}

const CompleteManifestSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  path: z.string().regex(/^\/installers\/xpoint-complete-\d+\.\d+\.\d+(-x86|-win7)?\.exe$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().min(2).max(64 * 1024 * 1024),
  googleDriveFileId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/).optional(),
  googleDriveUrl: z
    .string()
    .url()
    .refine((val) => val.startsWith('https://drive.usercontent.google.com/') || val.startsWith('https://drive.google.com/'))
    .optional(),
  googleDriveViewUrl: z
    .string()
    .url()
    .refine((val) => val.startsWith('https://drive.google.com/'))
    .optional(),
}).strict();

async function readResponseWithProgress(
  response: Response,
  expectedBytes: number,
  arch: InstallerArch,
  phase: InstallerLoadProgress['phase'],
): Promise<Uint8Array<ArrayBuffer>> {
  const headerLen = Number(response.headers?.get('content-length') || 0);
  const totalBytes = headerLen > 0 ? headerLen : expectedBytes;

  if (!response.body || typeof response.body.getReader !== 'function') {
    const buffer = await response.arrayBuffer();
    emitProgress({
      arch,
      phase,
      loadedBytes: buffer.byteLength,
      totalBytes: totalBytes || buffer.byteLength,
      percent: 100,
    });
    return new Uint8Array(buffer);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loadedBytes = 0;
  let lastReport = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      chunks.push(value);
      loadedBytes += value.byteLength;
      if (loadedBytes > 64 * 1024 * 1024) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Installer exceeds bounded size');
      }
      const now = Date.now();
      if (now - lastReport >= 120 || loadedBytes === totalBytes) {
        lastReport = now;
        const pct = totalBytes > 0 ? Math.min(99, Math.round((loadedBytes / totalBytes) * 100)) : 0;
        emitProgress({ arch, phase, loadedBytes, totalBytes, percent: pct });
      }
    }
  }

  const result = new Uint8Array(new ArrayBuffer(loadedBytes));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  emitProgress({ arch, phase, loadedBytes, totalBytes: totalBytes || loadedBytes, percent: 100 });
  return result;
}

async function verifyBytes(bytes: Uint8Array<ArrayBuffer>, expectedBytes: number, expectedSha256: string): Promise<void> {
  if (bytes.length !== expectedBytes || bytes[0] !== 77 || bytes[1] !== 90) {
    throw new Error('Installer integrity failed');
  }
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  if (hash !== expectedSha256) {
    throw new Error('Installer integrity failed');
  }
}

export async function loadCompleteInstallerArtifact(
  fetcher: typeof fetch = fetch,
  arch: InstallerArch = 'x64',
): Promise<Uint8Array<ArrayBuffer>> {
  const manifestUrl =
    arch === 'x86'
      ? '/installers/complete-manifest-x86.json'
      : arch === 'win7'
        ? '/installers/complete-manifest-win7.json'
        : '/installers/complete-manifest.json';

  emitProgress({ arch, phase: 'manifest', loadedBytes: 0, totalBytes: 0, percent: 0 });
  const metadata = await fetcher(manifestUrl, { cache: 'no-store', credentials: 'omit' });
  if (!metadata.ok) throw new Error('Installer unavailable');
  const manifest = CompleteManifestSchema.parse(await metadata.json());
  const expectedPath =
    arch === 'x86'
      ? `/installers/xpoint-complete-${manifest.version}-x86.exe`
      : arch === 'win7'
        ? `/installers/xpoint-complete-${manifest.version}-win7.exe`
        : `/installers/xpoint-complete-${manifest.version}.exe`;
  if (manifest.path !== expectedPath) throw new Error('Installer integrity failed');

  const fetchBinary = async (targetUrl: string, phase: InstallerLoadProgress['phase']) => {
    const canTimeout = fetcher === fetch && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function';
    const init: RequestInit = canTimeout
      ? { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(45_000) }
      : { cache: 'no-store', credentials: 'omit' };
    const response = await fetcher(targetUrl, init);
    if (!response.ok) throw new Error('Installer unavailable');
    const bytes = await readResponseWithProgress(response, manifest.bytes, arch, phase);
    emitProgress({ arch, phase: 'verifying', loadedBytes: bytes.length, totalBytes: manifest.bytes, percent: 100 });
    await verifyBytes(bytes, manifest.bytes, manifest.sha256);
    return bytes;
  };

  try {
    return await fetchBinary(manifest.path, 'downloading');
  } catch (primaryErr) {
    if (manifest.googleDriveUrl) {
      return await fetchBinary(manifest.googleDriveUrl, 'fallback-drive');
    }
    throw primaryErr;
  }
}

export function createGenericInstallerPackage(base: Uint8Array<ArrayBuffer>, input: GenericInstallerPackage): Blob {
  if (base[0] !== 77 || base[1] !== 90) throw new Error('Invalid installer');
  const config = GenericInstallerPackageSchema.parse(input);
  const json = new TextEncoder().encode(JSON.stringify(config));
  try {
    if (json.length > 16 * 1024) throw new Error('Invalid installation package');
    const size = new Uint8Array(4);
    new DataView(size.buffer).setUint32(0, json.length, true);
    return new Blob([base, json, size, new TextEncoder().encode('XPOINT_GENERIC_V1')], { type: 'application/octet-stream' });
  } finally { json.fill(0); config.installerToken = ''; }
}

export function getInstallerDownloadFilename(arch: InstallerArch = 'x64'): string {
  return arch === 'x86'
    ? 'XPoint-Instalar-Completo-32bits.exe'
    : arch === 'win7'
      ? 'XPoint-Instalar-Completo-Win7.exe'
      : 'XPoint-Instalar-Completo.exe';
}

export function encodeGenericInstallerDownloadUrl(
  pkg: GenericInstallerPackage,
  arch: InstallerArch = 'x64',
  origin = typeof window !== 'undefined' ? window.location.origin : 'https://remoto.xpointsolucoes.com.br',
): string {
  const jsonPayload = JSON.stringify({
    schemaVersion: 2,
    installerId: pkg.installerId,
    installerToken: pkg.installerToken,
  });
  const bytes = new TextEncoder().encode(jsonPayload);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  const encoded = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  const archQuery = arch === 'x86' ? '&arch=x86' : arch === 'win7' ? '&arch=win7' : '';
  return `${origin.replace(/\/+$/, '')}/api/installer/download?p=${encoded}${archQuery}`;
}

export function triggerDirectServerDownload(url: string, arch: InstallerArch = 'x64'): void {
  if (typeof document === 'undefined') return;
  const link = document.createElement('a');
  link.href = url;
  link.download = getInstallerDownloadFilename(arch);
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body?.appendChild(link);
  link.click();
  setTimeout(() => {
    try {
      link.remove();
    } catch {
      // Ignore cleanup error
    }
  }, 2_000);
}

export function downloadGenericInstaller(blob: Blob, arch: InstallerArch = 'x64'): () => void {
  const url = URL.createObjectURL(blob);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let link: HTMLAnchorElement | undefined;
  const release = () => {
    clearTimeout(timer);
    try {
      link?.remove();
    } catch {
      // Ignore DOM cleanup errors
    }
    URL.revokeObjectURL(url);
  };
  try {
    link = document.createElement('a');
    link.href = url;
    link.download = getInstallerDownloadFilename(arch);
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body?.appendChild(link);
    link.click();
    // Mantém a Blob URL viva por 60 segundos para garantir que arquivos grandes (32 MB) finalizem no Chrome/Windows
    timer = setTimeout(release, 60_000);
    return release;
  } catch (error) { release(); throw error; }
}
