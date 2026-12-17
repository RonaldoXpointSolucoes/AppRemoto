'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Check, CheckCircle2, Cloud, Copy, Cpu, Download, ExternalLink, FolderTree, Globe, HardDrive, LoaderCircle, Monitor, ShieldCheck, Sparkles, Zap } from 'lucide-react';
import type { GenericInstallerPackage, GenericInstallerView } from '@appremoto/contracts';
import { ApiClientError, createApiClient, type GDriveStatusResponse, type TechnicianView } from '../../lib/api';
import { createAppwriteSessionClient } from '../../lib/appwrite';
import { getPublicConfig } from '../../lib/config';
import { expireSession, onSessionClear, sessionEpoch } from '../auth/session-cache';
import {
  createGenericInstallerPackage,
  downloadGenericInstaller,
  encodeGenericInstallerDownloadUrl,
  loadCompleteInstallerArtifact,
  subscribeInstallerLoadProgress,
  triggerDirectServerDownload,
  type InstallerArch,
  type InstallerLoadProgress,
} from './generic-installer-package';

export interface GenericInstallerService {
  getMe(): Promise<TechnicianView>;
  getGenericInstallers(): Promise<{ installers: GenericInstallerView[] }>;
  createGenericInstaller(name: string): Promise<{ installer: GenericInstallerView; package: GenericInstallerPackage }>;
  getGenericInstallerPackage(installerId: string): Promise<{ package: GenericInstallerPackage }>;
  revokeGenericInstaller(installerId: string): Promise<{ revoked: boolean }>;
  expireSession(): Promise<void>;
  getGDriveStatus?(): Promise<GDriveStatusResponse>;
  ensureGDriveFolders?(): Promise<{ ok: boolean; folders: Record<string, string>; links: { rootFolderUrl: string; publicInstallersFolderUrl: string } }>;
  backupToGDrive?(): Promise<{ fileId: string; name: string; folderId: string; webViewLink: string }>;
}

function createService(): GenericInstallerService {
  const config = getPublicConfig();
  const { account, getJwt } = createAppwriteSessionClient(config);
  return { ...createApiClient({ baseUrl: config.apiBaseUrl, getJwt }), expireSession: async () => { await account.deleteSession('current'); } };
}

function formatProgressLabel(progress: InstallerLoadProgress | null, fallback: string): string {
  if (!progress) return fallback;
  if (progress.phase === 'verifying') return 'Verificando SHA-256…';
  if (progress.phase === 'fallback-drive') {
    return progress.percent > 0 ? `Via Google Drive ${progress.percent}%…` : 'Buscando no Google Drive…';
  }
  if (progress.totalBytes > 0 && progress.percent > 0) {
    const loadedMb = (progress.loadedBytes / (1024 * 1024)).toFixed(1).replace('.', ',');
    return `Baixando ${progress.percent}% (${loadedMb} MB)…`;
  }
  return fallback;
}

export function GenericSetup() {
  const service = useMemo(createService, []);
  const router = useRouter();
  return <GenericInstallerDownload service={service} onSessionExpired={() => router.replace('/login')} />;
}

export function GenericInstallerDownload({ service, onSessionExpired }: { service: GenericInstallerService; onSessionExpired(): void }) {
  const client = useQueryClient();
  const [epoch] = useState(() => sessionEpoch(client));
  const active = useRef(false); const lock = useRef(false);
  const releaseDownload = useRef<(() => void) | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [admin, setAdmin] = useState(false);
  const [ready, setReady] = useState(false);
  const [sessionCleared, setSessionCleared] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busyArch, setBusyArch] = useState<InstallerArch | null>(null);
  const [loadProgress, setLoadProgress] = useState<InstallerLoadProgress | null>(null);
  const [installers, setInstallers] = useState<GenericInstallerView[]>([]);
  const [selected, setSelected] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [copiedArch, setCopiedArch] = useState<InstallerArch | null>(null);
  const [gdriveStatus, setGdriveStatus] = useState<GDriveStatusResponse | null>(null);
  const [gdriveBusy, setGdriveBusy] = useState(false);
  const [gdriveMessage, setGdriveMessage] = useState('');
  const autoDownloadTriggered = useRef(false);

  const current = () => active.current && sessionEpoch(client) === epoch;
  async function terminal(failure: unknown) {
    if (!(failure instanceof ApiClientError && failure.status === 401)) return false;
    if (current() && await expireSession(client, epoch, () => service.expireSession())) onSessionExpired();
    return true;
  }
  function acceptList(list: GenericInstallerView[]) {
    setInstallers(list);
    setSelected((old) => list.some((item) => item.id === old && item.active && !item.revokedAt) ? old : list.find((item) => item.active && !item.revokedAt)?.id ?? '');
    setReady(true);
  }
  useEffect(() => {
    active.current = true;
    const unsubscribeProgress = subscribeInstallerLoadProgress?.((progress) => {
      if (active.current) setLoadProgress(progress);
    });
    const unsubscribe = onSessionClear(client, () => {
      active.current = false; releaseDownload.current?.(); releaseDownload.current = undefined;
      setSessionCleared(true);
      setInstallers([]); setSelected(''); setAdmin(false); setReady(false); setMessage(''); setError(''); setBusy(false); setBusyArch(null); setLoadProgress(null); setGdriveStatus(null);
    });
    return () => {
      active.current = false;
      unsubscribe();
      unsubscribeProgress?.();
      releaseDownload.current?.();
      releaseDownload.current = undefined;
    };
  }, [client]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true); setReady(false); setError('');
    void (async () => {
      try {
        const me = await service.getMe();
        if (cancelled || !current()) return;
        setAdmin(me.globalRole === 'super_admin');
        const result = await service.getGenericInstallers();
        if (!cancelled && current()) acceptList(result.installers);
        if (service.getGDriveStatus) {
          service.getGDriveStatus().then((status) => {
            if (!cancelled && current()) setGdriveStatus(status);
          }).catch(() => undefined);
        }
      } catch (failure) {
        if (!cancelled && current() && !await terminal(failure)) setError('Não foi possível consultar os instaladores. Tente novamente.');
      } finally { if (!cancelled && current()) setLoading(false); }
    })();
    return () => { cancelled = true; };
  }, [service, revision, epoch]);

  useEffect(() => {
    if (!ready || loading || autoDownloadTriggered.current || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const dl = params.get('download');
    if (dl === 'x64' || dl === 'win7' || dl === 'x86') {
      autoDownloadTriggered.current = true;
      try {
        window.history.replaceState({}, '', window.location.pathname);
      } catch {
        // Ignore history restrictions
      }
      void directStreamDownload(dl);
    }
  }, [ready, loading]);

  async function issueOrReusePackage() {
    const existing = installers.find((item) => item.id === selected && item.active && !item.revokedAt);
    const result: { package: GenericInstallerPackage; installer?: GenericInstallerView } = existing
      ? await service.getGenericInstallerPackage(existing.id)
      : await service.createGenericInstaller('Instalador geral XPoint');
    return result;
  }

  async function download(arch: InstallerArch = 'x64') {
    if (!current() || !ready || lock.current) return;
    lock.current = true; setBusy(true); setBusyArch(arch); setLoadProgress(null); setError(''); setMessage('');
    try {
      // Verify the bundled executable before asking the API for an enrollment capability.
      const base =
        arch === 'x86'
          ? await loadCompleteInstallerArtifact(fetch, 'x86')
          : arch === 'win7'
            ? await loadCompleteInstallerArtifact(fetch, 'win7')
            : await loadCompleteInstallerArtifact();
      if (!current()) return;
      const result = await issueOrReusePackage();
      try {
        if (!current()) return;
        const blob = createGenericInstallerPackage(base, result.package);
        releaseDownload.current?.();
        releaseDownload.current =
          arch === 'x86'
            ? downloadGenericInstaller(blob, 'x86')
            : arch === 'win7'
              ? downloadGenericInstaller(blob, 'win7')
              : downloadGenericInstaller(blob);
        if (result.installer) acceptList([result.installer, ...installers]);
        setMessage(
          arch === 'x86'
            ? 'Arquivo 32 bits preparado. Use este instalador em computadores Windows 32 bits (x86).'
            : arch === 'win7'
              ? 'Arquivo Windows 7 preparado. Compatível com Windows 7 SP1 (32 e 64 bits).'
              : 'Arquivo preparado. Use o mesmo instalador nos computadores dos clientes.'
        );
      } finally { result.package.installerToken = ''; }
    } catch (failure) {
      if (!current() || await terminal(failure)) return;
      setError(failure instanceof ApiClientError && failure.code === 'PASSWORD_NOT_CONFIGURED'
        ? 'A senha padrão ainda não está configurada no serviço. Solicite a configuração ao administrador.'
        : 'Não foi possível preparar o instalador no navegador. Use o botão "Baixar direto (Stream)" ou "Copiar link de download".');
      // A response may be lost after issuance. Refresh metadata before offering another issue.
      try { const fresh = await service.getGenericInstallers(); if (current()) acceptList(fresh.installers); }
      catch (next) { if (current() && !await terminal(next)) setReady(false); }
    } finally { lock.current = false; if (current()) { setBusy(false); setBusyArch(null); setLoadProgress(null); } }
  }

  async function directStreamDownload(arch: InstallerArch = 'x64') {
    if (!current() || !ready || lock.current) return;
    lock.current = true; setBusy(true); setBusyArch(arch); setLoadProgress(null); setError(''); setMessage('');
    try {
      const result = await issueOrReusePackage();
      try {
        if (!current()) return;
        const downloadUrl = encodeGenericInstallerDownloadUrl(result.package, arch);
        triggerDirectServerDownload(downloadUrl, arch);
        if (result.installer) acceptList([result.installer, ...installers]);
        setMessage(
          arch === 'x86'
            ? 'Download direto 32 bits iniciado pelo navegador!'
            : arch === 'win7'
              ? 'Download direto Windows 7 iniciado pelo navegador!'
              : 'Download direto do instalador completo iniciado pelo navegador!'
        );
      } finally {
        result.package.installerToken = '';
      }
    } catch (failure) {
      if (!current() || await terminal(failure)) return;
      setError(
        failure instanceof ApiClientError && failure.code === 'PASSWORD_NOT_CONFIGURED'
          ? 'A senha padrão ainda não está configurada no serviço. Solicite a configuração ao administrador.'
          : 'Não foi possível iniciar o download direto. Confira a conexão e tente novamente.'
      );
    } finally {
      lock.current = false;
      if (current()) { setBusy(false); setBusyArch(null); setLoadProgress(null); }
    }
  }

  async function copyDownloadLink(arch: InstallerArch = 'x64') {
    if (!current() || !ready || lock.current) return;
    lock.current = true; setBusy(true); setBusyArch(arch); setError(''); setMessage('');
    try {
      const result = await issueOrReusePackage();
      try {
        if (!current()) return;
        const jsonPayload = JSON.stringify({
          schemaVersion: 2,
          installerId: result.package.installerId,
          installerToken: result.package.installerToken,
        });
        const bytes = new TextEncoder().encode(jsonPayload);
        let binary = '';
        for (const b of bytes) binary += String.fromCharCode(b);
        const encoded = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
        const origin = typeof window !== 'undefined' ? window.location.origin : 'https://remoto.xpointsolucoes.com.br';
        const archQuery = arch === 'x86' ? '&arch=x86' : arch === 'win7' ? '&arch=win7' : '';
        const downloadUrl = `${origin}/api/installer/download?p=${encoded}${archQuery}`;
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(downloadUrl);
          } catch {
            if (typeof document !== 'undefined') {
              const input = document.createElement('textarea');
              input.value = downloadUrl;
              document.body.appendChild(input);
              input.select();
              document.execCommand('copy');
              document.body.removeChild(input);
            }
          }
        }
        if (result.installer) acceptList([result.installer, ...installers]);
        setCopiedArch(arch);
        setTimeout(() => setCopiedArch(null), 3500);
        setMessage(
          arch === 'x86'
            ? 'Link de download 32 bits copiado! Envie para o cliente com Windows 32 bits (x86).'
            : arch === 'win7'
              ? 'Link de download Windows 7 copiado! Envie para o cliente com Windows 7 (32 ou 64 bits).'
              : 'Link de download copiado! Envie para o cliente baixar o instalador pronto.'
        );
      } finally {
        result.package.installerToken = '';
      }
    } catch (failure) {
      if (!current() || await terminal(failure)) return;
      setError(
        failure instanceof ApiClientError && failure.code === 'PASSWORD_NOT_CONFIGURED'
          ? 'A senha padrão ainda não está configurada no serviço. Solicite a configuração ao administrador.'
          : 'Não foi possível gerar o link do instalador. Confira a conexão e tente novamente.'
      );
      try { const fresh = await service.getGenericInstallers(); if (current()) acceptList(fresh.installers); }
      catch (next) { if (current() && !await terminal(next)) setReady(false); }
    } finally {
      lock.current = false;
      if (current()) { setBusy(false); setBusyArch(null); }
    }
  }

  async function revoke(installer: GenericInstallerView) {
    if (!current() || !admin || lock.current || !installer.active) return;
    lock.current = true; setBusy(true); setError(''); setMessage('');
    try {
      await service.revokeGenericInstaller(installer.id);
      if (!current()) return;
      // Revocation is permanent for this authorization; existing enrolled devices are untouched.
      acceptList(installers.map((item) => item.id === installer.id ? { ...item, active: false, revokedAt: new Date().toISOString() } : item));
      setMessage('Autorização revogada. Computadores já cadastrados continuam funcionando.');
    } catch (failure) {
      if (current() && !await terminal(failure)) { setReady(false); setError('Não foi possível confirmar a revogação. Atualize as autorizações antes de tentar novamente.'); }
    } finally { lock.current = false; if (current()) setBusy(false); }
  }

  async function handleEnsureDriveFolders() {
    if (!service.ensureGDriveFolders || gdriveBusy) return;
    setGdriveBusy(true); setGdriveMessage('');
    try {
      await service.ensureGDriveFolders();
      if (service.getGDriveStatus) {
        const refreshed = await service.getGDriveStatus();
        if (current()) setGdriveStatus(refreshed);
      }
      if (current()) setGdriveMessage('Estrutura de pastas verificada no Google Drive com sucesso!');
    } catch {
      if (current()) setGdriveMessage('Não foi possível validar as pastas no Google Drive no momento.');
    } finally {
      if (current()) setGdriveBusy(false);
    }
  }

  async function handleBackupToDrive() {
    if (!service.backupToGDrive || gdriveBusy) return;
    setGdriveBusy(true); setGdriveMessage('');
    try {
      const uploaded = await service.backupToGDrive();
      if (service.getGDriveStatus) {
        const refreshed = await service.getGDriveStatus();
        if (current()) setGdriveStatus(refreshed);
      }
      if (current()) setGdriveMessage(`Backup ${uploaded.name} salvo no Google Drive (03-Backups-Diagnosticos)!`);
    } catch {
      if (current()) setGdriveMessage('Falha ao salvar backup no Google Drive.');
    } finally {
      if (current()) setGdriveBusy(false);
    }
  }

  const available = installers.filter((item) => item.active && !item.revokedAt);
  const mirrorEntries = Object.values(gdriveStatus?.mirrors?.installers ?? {});

  return <section className="automatic-setup" aria-labelledby="generic-setup-title">
    <div className="setup-introduction">
      <p className="eyebrow">Instalador completo 1.4.5 · Windows 10/11 (64 e 32 bits) & Windows 7 · Interface Moderna Simplificada</p>
      <h1 id="generic-setup-title">Um instalador para todos os computadores.</h1>
      <p>Baixe uma vez e use o mesmo arquivo nos computadores dos clientes. Com nova interface moderna e simplificada, o usuário informa apenas o <strong>Nome da Empresa</strong> e o <strong>Nome do PC</strong> — aparecendo exatamente assim na sua lista de dispositivos, enquanto os dados técnicos da máquina continuam sincronizados silenciosamente em segundo plano.</p>
    </div>
    {loading && <p role="status">Carregando instalador…</p>}
    {!sessionCleared && <div className="installer-form">
      {available.length > 1 && <div className="installer-field"><label htmlFor="generic-installer-selection">Autorização do instalador</label>
        <select id="generic-installer-selection" value={selected} disabled={busy} onChange={(event) => setSelected(event.target.value)}>
          {available.map((item) => <option key={item.id} value={item.id}>{item.name} · {new Date(item.createdAt).toLocaleDateString('pt-BR')}</option>)}
        </select></div>}
      <div className="installer-options-section">
        <div className="installer-options-header">
          <h2 className="installer-options-title">Opções de Download por Sistema Operacional</h2>
          <span className="installer-version-pill">EXE v1.4.5 · Coolify Direct + Google Drive</span>
        </div>
        <ul className="installer-options-list" aria-label="Lista de instaladores disponíveis">
          <li className="installer-option-card installer-option-recommended">
            <div className="installer-option-info">
              <div className="installer-option-badges">
                <span className="installer-badge installer-badge-emerald">
                  <Monitor aria-hidden="true" size={13} /> Recomendado · 64 bits (x64)
                </span>
                <span className="installer-badge installer-badge-neutral">EXE v1.4.5</span>
                <span className="installer-badge installer-badge-neutral">30,9 MB</span>
                <span className="installer-badge installer-badge-neutral">RustDesk 1.4.9</span>
              </div>
              <strong className="installer-option-name">1. Windows 10 e Windows 11 (64 bits)</strong>
              <p className="installer-option-desc">
                Arquivo: <code>XPoint-Instalar-Completo.exe</code> — Versão mais completa e utilizada, indicada para computadores com Windows 10 ou Windows 11 (64 bits).
              </p>
            </div>
            <div className="installer-option-actions">
              <button type="button" className="primary-button guide-link" disabled={busy || !ready} onClick={() => void download('x64')}>
                {busy && busyArch === 'x64' ? <LoaderCircle aria-hidden="true" size={18} className="animate-spin" /> : <Download aria-hidden="true" size={18} />}
                {busy && busyArch === 'x64' ? formatProgressLabel(loadProgress, 'Preparando…') : 'Baixar instalador completo'}
              </button>
              <button type="button" className="command-button guide-link" disabled={busy || !ready} onClick={() => void directStreamDownload('x64')} title="Baixa diretamente pelo gerenciador do navegador sem aguardar montagem em memória">
                <Zap aria-hidden="true" size={16} />
                Baixar direto (Stream)
              </button>
              <button type="button" className="command-button guide-link" disabled={busy || !ready} onClick={() => void copyDownloadLink('x64')} title="Copia o link direto de download do instalador completo 64 bits para enviar ao cliente">
                {copiedArch === 'x64' ? <Check aria-hidden="true" size={18} className="text-emerald-400" /> : <Copy aria-hidden="true" size={18} />}
                {copiedArch === 'x64' ? 'Link copiado!' : 'Copiar link de download'}
              </button>
            </div>
          </li>

          <li className="installer-option-card installer-option-win7">
            <div className="installer-option-info">
              <div className="installer-option-badges">
                <span className="installer-badge installer-badge-amber">
                  <ShieldCheck aria-hidden="true" size={13} /> Windows 7 (32 e 64 bits)
                </span>
                <span className="installer-badge installer-badge-neutral">EXE v1.4.5</span>
                <span className="installer-badge installer-badge-neutral">18,6 MB</span>
                <span className="installer-badge installer-badge-neutral">RustDesk 1.4.9 Sciter</span>
              </div>
              <strong className="installer-option-name">2. Windows 7 SP1 (32 bits e 64 bits)</strong>
              <p className="installer-option-desc">
                Arquivo: <code>XPoint-Instalar-Completo-Win7.exe</code> — Exclusivo para computadores com <strong>Windows 7 (tanto 32 bits quanto 64 bits)</strong>. Inclui TLS Pure-Go e compatibilidade nativa com o kernel NT 6.1 (<code>win32=6</code> corrigido).
              </p>
            </div>
            <div className="installer-option-actions">
              <button type="button" className="command-button installer-btn-win7 guide-link" disabled={busy || !ready} onClick={() => void download('win7')} title="Baixa o instalador exclusivo para computadores com Windows 7 (32 e 64 bits)">
                {busy && busyArch === 'win7' ? <LoaderCircle aria-hidden="true" size={18} className="animate-spin" /> : <Download aria-hidden="true" size={18} />}
                {busy && busyArch === 'win7' ? formatProgressLabel(loadProgress, 'Preparando Windows 7…') : 'Baixar instalador Windows 7'}
              </button>
              <button type="button" className="command-button guide-link" disabled={busy || !ready} onClick={() => void copyDownloadLink('win7')} title="Copia o link direto do instalador para Windows 7 (32 e 64 bits)">
                {copiedArch === 'win7' ? <Check aria-hidden="true" size={18} className="text-emerald-400" /> : <Copy aria-hidden="true" size={18} />}
                {copiedArch === 'win7' ? 'Link Windows 7 copiado!' : 'Copiar link Windows 7'}
              </button>
            </div>
          </li>

          <li className="installer-option-card installer-option-x86">
            <div className="installer-option-info">
              <div className="installer-option-badges">
                <span className="installer-badge installer-badge-cyan">
                  <Cpu aria-hidden="true" size={13} /> Sistemas 32 bits (x86)
                </span>
                <span className="installer-badge installer-badge-neutral">EXE v1.4.5</span>
                <span className="installer-badge installer-badge-neutral">18,6 MB</span>
                <span className="installer-badge installer-badge-neutral">RustDesk 1.4.9 x86</span>
              </div>
              <strong className="installer-option-name">3. Windows 8 / 8.1 / 10 (32 bits · x86)</strong>
              <p className="installer-option-desc">
                Arquivo: <code>XPoint-Instalar-Completo-32bits.exe</code> — Indicado para terminais PDV e computadores com sistema operacional de 32 bits (arquitetura <code>x86</code>).
              </p>
            </div>
            <div className="installer-option-actions">
              <button type="button" className="command-button installer-btn-x86 guide-link" disabled={busy || !ready} onClick={() => void download('x86')} title="Baixa o instalador exclusivo para computadores Windows 32 bits (x86)">
                {busy && busyArch === 'x86' ? <LoaderCircle aria-hidden="true" size={18} className="animate-spin" /> : <Download aria-hidden="true" size={18} />}
                {busy && busyArch === 'x86' ? formatProgressLabel(loadProgress, 'Preparando 32 bits…') : 'Baixar instalador 32 bits'}
              </button>
              <button type="button" className="command-button guide-link" disabled={busy || !ready} onClick={() => void copyDownloadLink('x86')} title="Copia o link direto do instalador 32 bits (x86) para enviar ao cliente">
                {copiedArch === 'x86' ? <Check aria-hidden="true" size={18} className="text-emerald-400" /> : <Copy aria-hidden="true" size={18} />}
                {copiedArch === 'x86' ? 'Link 32 bits copiado!' : 'Copiar link 32 bits'}
              </button>
            </div>
          </li>
        </ul>
      </div>

      <div className="installer-release-grid">
        <div className="installer-release-card">
          <div className="installer-release-card-header">
            <HardDrive aria-hidden="true" size={16} className="text-emerald-400" />
            <strong>Dados do Último Update & Armazenamento</strong>
          </div>
          <ul className="installer-meta-list">
            <li><span>Versão do Instalador (EXE):</span> <strong>v1.4.5 (Build Produção)</strong></li>
            <li><span>Versão da Plataforma:</span> <strong>v1.9.4</strong></li>
            <li><span>Infraestrutura de Download:</span> <strong>Coolify Direct + Espelho Google Drive (Sem Vercel)</strong></li>
            <li><span>Motor RustDesk Embutido:</span> <strong>v1.4.9 (Servidor XPoint Pré-configurado)</strong></li>
            <li><span>Arquiteturas Homologadas:</span> <strong>Win 10/11 (x64), Win 7 (32/64 bits) e PC 32 bits (x86)</strong></li>
            <li><span>Integridade Criptográfica:</span> <strong>SHA-256 + TLS 1.2/1.3 Pure-Go Validado</strong></li>
          </ul>
        </div>

        <div className="installer-release-card">
          <div className="installer-release-card-header">
            <Cloud aria-hidden="true" size={16} className="text-cyan-400" />
            <strong>Google Drive do Projeto (MCP gdrive-xpoint & Arquivos Públicos)</strong>
          </div>
          <div className="space-y-2.5 text-sm">
            <p className="field-hint">
              Status: <strong>{gdriveStatus?.connected ? 'Conectado OAuth2 em Produção' : mirrorEntries.length > 0 ? 'Espelhos Públicos Ativos' : 'MCP Local gdrive-xpoint Configurado'}</strong>
              {gdriveStatus?.storageQuota ? ` · Espaço: ${gdriveStatus.storageQuota.usedGb} GB usados${gdriveStatus.storageQuota.totalGb ? ` de ${gdriveStatus.storageQuota.totalGb} GB` : ''}` : ''}
            </p>
            <div className="flex flex-wrap gap-2 items-center text-xs opacity-90">
              <span className="inline-flex items-center gap-1"><FolderTree size={13} /> <code>AppRemoto-XPoint/01-Instaladores-Publicos/v1.4.5/</code></span>
              <span className="inline-flex items-center gap-1"><Globe size={13} /> Links públicos (<code>anyone: reader</code>)</span>
            </div>
            {mirrorEntries.length > 0 && (
              <ul className="installer-meta-list">
                {mirrorEntries.map((m) => (
                  <li key={m.arch}>
                    <span>{m.label} (EXE v{m.version}):</span>{' '}
                    <a href={m.directDownloadUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline">
                      Baixar link público Drive <ExternalLink size={12} />
                    </a>
                  </li>
                ))}
              </ul>
            )}
            {admin && gdriveStatus?.connected && (
              <div className="flex flex-wrap gap-2 pt-1">
                <button type="button" className="command-button guide-link" disabled={gdriveBusy} onClick={() => void handleEnsureDriveFolders()}>
                  <FolderTree size={14} /> Validar Pastas Drive
                </button>
                <button type="button" className="command-button guide-link" disabled={gdriveBusy} onClick={() => void handleBackupToDrive()}>
                  <Cloud size={14} /> Salvar Backup Diagnóstico
                </button>
              </div>
            )}
            {gdriveMessage && <p role="status" className="text-xs">{gdriveMessage}</p>}
          </div>
        </div>
      </div>

      <div className="installer-release-card">
        <div className="installer-release-card-header">
          <Sparkles aria-hidden="true" size={16} className="text-cyan-400" />
          <strong>O Que Há de Novo na v1.9.4 (Abas com Nome no macOS, Transferência Binária Sem Corromper Extensão &amp; Aceleração VideoToolbox)</strong>
        </div>
        <ul className="installer-whatsnew-list">
          <li>
            <CheckCircle2 aria-hidden="true" size={15} className="installer-check-icon" />
            <div>
              <strong>Interface Visual Moderna em 2 Campos (EXE v1.4.5):</strong> O instalador agora solicita apenas o <strong>Nome da Empresa</strong> e o <strong>Nome deste Computador (PC)</strong> com opções rápidas em 1 clique e barra de progresso visual, entregando uma experiência limpa e imediata para o cliente.
            </div>
          </li>
          <li>
            <CheckCircle2 aria-hidden="true" size={15} className="installer-check-icon" />
            <div>
              <strong>Camuflagem do <code>config.ini</code> com Sincronização Silenciosa:</strong> Todos os dados técnicos da máquina continuam sendo coletados e enviados silenciosamente ao servidor no momento da instalação, sem exibir dados internos na tela do usuário final.
            </div>
          </li>
          <li>
            <CheckCircle2 aria-hidden="true" size={15} className="installer-check-icon" />
            <div>
              <strong>Suporte Automático macOS — Nomes nas Abas, Arquivos Íntegros e Alto Desempenho (v1.9.4):</strong> Instala automaticamente a ponte invisível <code>XPointRustDeskBridge.app</code> para exibir o nome salvo no Appwrite nas abas do topo no Mac, corrige a troca de extensão/corrupção de arquivos no macOS com canal binário direto e ativa aceleração de GPU Apple VideoToolbox + Anti-App Nap.
            </div>
          </li>
        </ul>
      </div>

      <p className="field-hint">Basta enviar o arquivo ou o link ao cliente: ele digita o nome da empresa e do PC, confirma e a máquina aparece na hora no seu painel.</p>
    </div>}
    {error && <p className="error-state" role="alert">{error}</p>}
    {error && !loading && <button className="command-button guide-link" type="button" disabled={busy} onClick={() => setRevision((value) => value + 1)}>Atualizar autorizações</button>}
    {message && <p role="status">{message}</p>}
    <ol className="automatic-steps" aria-label="Como instalar">
      <li><span aria-hidden="true">1</span><div><strong>Execute no computador do cliente</strong><p>Abra XPoint-Instalar-Completo.exe e aceite a solicitação de administrador do Windows. O cabeçalho confirma a conexão segura criptografada.</p></div></li>
      <li><span aria-hidden="true">2</span><div><strong>Digite o nome da empresa e do PC</strong><p>Informe o nome da empresa e como deseja identificar o computador (ou clique em uma opção rápida como Caixa 01, Servidor ou Financeiro) e clique em Confirmar e Instalar.</p></div></li>
      <li><span aria-hidden="true">3</span><div><strong>Pronto para conectar no painel</strong><p>A barra visual conclui a configuração em segundos e o computador aparece na lista de dispositivos exatamente com o nome digitado.</p></div></li>
    </ol>
    <p>Se houver falha, o instalador cria um <strong>log com o mesmo nome do executável</strong>, na mesma pasta. Ele informa a etapa e o código do erro.</p>
    <Link href="/devices" className="command-button guide-link">Ver dispositivos</Link>
    {admin && !loading && <details className="generic-authorizations"><summary>Autorizações de instalação</summary>
      <p>Revogar impede novos cadastros e reinstalações com os arquivos vinculados a esta autorização. Computadores já cadastrados continuam funcionando.</p>
      {installers.length === 0 ? <p>A autorização será criada no primeiro download.</p> : <ul className="generic-authorization-list">
        {installers.map((item) => <li key={item.id}><div><strong>{item.name}</strong><p>Criada em {new Date(item.createdAt).toLocaleString('pt-BR')} · {item.active && !item.revokedAt ? 'Ativa' : 'Revogada'}</p></div>
          {item.active && !item.revokedAt && <button type="button" className="command-button guide-link" disabled={busy} onClick={() => void revoke(item)} aria-label={`Revogar ${item.name}`}>Revogar autorização</button>}
        </li>)}
      </ul>}
    </details>}
    <aside className="technician-note"><strong>No computador do técnico</strong><p>Instale o <a href="https://rustdesk.com/download" target="_blank" rel="noreferrer">RustDesk</a> e abra-o uma vez. O botão Conectar abre esse aplicativo neste computador.</p>
      <p>Para ajustar a imagem à janela, no RustDesk do técnico abra <strong>Configurações → Tela → Estilo de visualização padrão → Adaptada</strong>. Durante a sessão, a opção também está no menu de exibição.</p>
      <p><a href="https://github.com/rustdesk/rustdesk/tree/1.4.9" target="_blank" rel="noreferrer">RustDesk: licença e código-fonte</a></p>
    </aside>
  </section>;
}
