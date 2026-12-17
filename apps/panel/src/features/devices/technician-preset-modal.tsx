'use client';

import { Check, Copy, Download, ExternalLink, FolderInput, Laptop, ShieldCheck, Sliders, Sparkles, Terminal, X, Zap } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  buildRustDeskPlatformPresetCommand,
  detectTechnicianPlatform,
  downloadRustDeskPresetFile,
  isMacBridgeExclusiveSchemeEnabled,
  probeMacRustDeskBridge,
  setMacBridgeExclusiveSchemeEnabled,
} from './rustdesk-launch';

export interface TechnicianPeerEntry {
  rustdeskId: string;
  alias: string;
}

export function TechnicianPresetModal({
  isOpen,
  onClose,
  peers,
}: {
  isOpen: boolean;
  onClose: () => void;
  peers: TechnicianPeerEntry[];
}) {
  const detectedPlatform = useMemo(() => detectTechnicianPlatform(), []);
  const [selectedOs, setSelectedOs] = useState<'macos' | 'windows'>(() =>
    detectedPlatform === 'macos' ? 'macos' : 'windows'
  );
  const [copied, setCopied] = useState(false);
  const [downloaded, setDownloaded] = useState(false);
  const [bridgeTested, setBridgeTested] = useState(false);
  const [exclusiveMacScheme, setExclusiveMacScheme] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setSelectedOs(detectTechnicianPlatform() === 'macos' ? 'macos' : 'windows');
    setExclusiveMacScheme(isMacBridgeExclusiveSchemeEnabled());
    setCopied(false);
    setDownloaded(false);
    setBridgeTested(false);
  }, [isOpen]);

  const commandText = useMemo(
    () => (isOpen ? buildRustDeskPlatformPresetCommand(peers, selectedOs) : ''),
    [isOpen, peers, selectedOs]
  );

  if (!isOpen) return null;

  const validPeerCount = peers.filter((p) => /^[0-9]{6,16}$/.test(p.rustdeskId.replace(/\s+/g, ''))).length;

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(commandText);
      setCopied(true);
      setTimeout(() => setCopied(false), 4000);
    } catch {
      // Fallback ignored if clipboard denied
    }
  }

  function handleDownload() {
    downloadRustDeskPresetFile(peers, selectedOs);
    setDownloaded(true);
    setTimeout(() => setDownloaded(false), 4000);
  }

  function handleToggleExclusiveScheme(next: boolean) {
    setExclusiveMacScheme(next);
    setMacBridgeExclusiveSchemeEnabled(next);
  }

  function handleProbeBridge() {
    probeMacRustDeskBridge();
    setBridgeTested(true);
    setTimeout(() => setBridgeTested(false), 4000);
  }

  return (
    <div
      className="tv-modal-backdrop"
      onClick={onClose}
    >
      <div
        className="tv-modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tech-preset-modal-title"
        style={{ maxWidth: 680, width: '95%' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="tv-modal-header">
          <div className="tv-modal-title-wrap">
            <Sliders size={18} className="text-cyan-400" />
            <h3 id="tech-preset-modal-title">
              Padrão Técnico Automático ({selectedOs === 'macos' ? 'macOS' : 'Windows'})
            </h3>
          </div>
          <button
            type="button"
            className="tv-modal-close-btn"
            onClick={onClose}
            aria-label="Fechar configuração padrão do técnico"
          >
            <X size={18} />
          </button>
        </div>

        <div className="tv-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* Seletor de Sistema Operacional */}
          <div
            role="tablist"
            aria-label="Sistema operacional do técnico"
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              gap: 8,
              padding: 4,
              borderRadius: 10,
              background: 'rgba(15, 23, 42, 0.65)',
              border: '1px solid rgba(148, 163, 184, 0.18)',
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={selectedOs === 'macos'}
              onClick={() => {
                setSelectedOs('macos');
                setCopied(false);
              }}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                padding: '9px 12px',
                borderRadius: 8,
                fontSize: '0.84rem',
                fontWeight: 700,
                border: selectedOs === 'macos' ? '1px solid rgba(34, 211, 238, 0.5)' : '1px solid transparent',
                background:
                  selectedOs === 'macos'
                    ? 'linear-gradient(135deg, rgba(8, 145, 178, 0.35), rgba(15, 23, 42, 0.9))'
                    : 'transparent',
                color: selectedOs === 'macos' ? '#67e8f9' : 'var(--text-secondary)',
                cursor: 'pointer',
              }}
            >
              <Laptop size={15} />
              <span>macOS (MacBook / iMac)</span>
              {detectedPlatform === 'macos' && (
                <span
                  style={{
                    fontSize: '0.68rem',
                    padding: '1px 6px',
                    borderRadius: 999,
                    background: 'rgba(16, 185, 129, 0.22)',
                    color: '#6ee7b7',
                  }}
                >
                  Detectado
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={selectedOs === 'windows'}
              onClick={() => {
                setSelectedOs('windows');
                setCopied(false);
              }}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                padding: '9px 12px',
                borderRadius: 8,
                fontSize: '0.84rem',
                fontWeight: 700,
                border: selectedOs === 'windows' ? '1px solid rgba(34, 211, 238, 0.5)' : '1px solid transparent',
                background:
                  selectedOs === 'windows'
                    ? 'linear-gradient(135deg, rgba(8, 145, 178, 0.35), rgba(15, 23, 42, 0.9))'
                    : 'transparent',
                color: selectedOs === 'windows' ? '#67e8f9' : 'var(--text-secondary)',
                cursor: 'pointer',
              }}
            >
              <Terminal size={15} />
              <span>Windows (PowerShell)</span>
              {detectedPlatform === 'windows' && (
                <span
                  style={{
                    fontSize: '0.68rem',
                    padding: '1px 6px',
                    borderRadius: 999,
                    background: 'rgba(16, 185, 129, 0.22)',
                    color: '#6ee7b7',
                  }}
                >
                  Detectado
                </span>
              )}
            </button>
          </div>

          {selectedOs === 'macos' ? (
            <>
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  padding: '12px 14px',
                  borderRadius: 10,
                  background: 'rgba(8, 47, 73, 0.32)',
                  border: '1px solid rgba(56, 189, 248, 0.28)',
                  fontSize: '0.82rem',
                  lineHeight: 1.48,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                  <Sparkles size={16} className="text-cyan-400" style={{ flexShrink: 0, marginTop: 2 }} />
                  <div>
                    <strong>1. Nome das Máquinas nas Abas do Topo (Tempo Real):</strong> instala a ponte invisível{' '}
                    <code>~/Applications/XPointRustDeskBridge.app</code> e sincroniza{' '}
                    <strong>{validPeerCount} máquina(s)</strong> em{' '}
                    <code>~/Library/Preferences/com.carriez.RustDesk/peers</code>. A cada clique em <em>Conectar</em>, o
                    nome salvo no Appwrite aparece automaticamente na aba superior do RustDesk no Mac.
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                  <FolderInput size={16} className="text-emerald-400" style={{ flexShrink: 0, marginTop: 2 }} />
                  <div>
                    <strong>2. Fim da Troca de Extensão e Arquivos Corrompidos:</strong> bloqueia o{' '}
                    <em>File-Pasteboard</em> defeituoso do RustDesk no macOS (<code>enable-file-copy-paste = N</code>,
                    causador de arquivos <code>.textClipping</code>, <code>.rustdesk_uuid</code> e 0 bytes com Handoff),
                    mantendo o <code>Cmd+C</code>/<code>Cmd+V</code> de texto ativo, limpa <code>/tmp/.rustdesk_*</code>,
                    inibe arquivos <code>._*</code> e usa transferência binária íntegra via botão{' '}
                    <strong>Arquivos</strong>.
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                  <Zap size={16} className="text-amber-400" style={{ flexShrink: 0, marginTop: 2 }} />
                  <div>
                    <strong>3. Alto Desempenho Apple VideoToolbox + Anti-App Nap:</strong> ativa aceleração de GPU (
                    <code>enable-hwcodec = Y</code>), Bitrate Adaptativo (<code>enable-abr = Y</code>), Escala Adaptada,
                    Cursor Remoto, Sem Som, Relay Multi-Técnico e desativa o <strong>App Nap</strong> no RustDesk para
                    não pausar nem truncar transferências grandes em segundo plano.
                  </div>
                </div>
              </div>

              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 8,
                  background: 'rgba(15, 23, 42, 0.72)',
                  border: '1px solid rgba(148, 163, 184, 0.2)',
                  fontSize: '0.8rem',
                  color: 'var(--text-secondary)',
                }}
              >
                <strong style={{ color: 'var(--text-primary)' }}>Como aplicar em 5 segundos no Mac:</strong> clique em{' '}
                <strong>Copiar Comando Automático (Mac)</strong> abaixo, abra o <strong>Terminal</strong> do Mac (
                <code>Cmd + Espaço</code> → digite <code>Terminal</code>), cole com <code>Cmd + V</code> e pressione{' '}
                <code>Enter</code>.
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <button
                  type="button"
                  className="tv-btn-primary"
                  onClick={() => void handleCopy()}
                  style={{ flex: '1 1 260px', justifyContent: 'center' }}
                >
                  {copied ? <Check size={16} /> : <Copy size={16} />}
                  <span>
                    {copied
                      ? 'Comando Automático Copiado! Cole no Terminal do Mac'
                      : 'Copiar Comando Automático (Terminal do Mac)'}
                  </span>
                </button>
                <button
                  type="button"
                  className="tv-btn-secondary"
                  onClick={handleDownload}
                  title="Baixar arquivo .command para execução no macOS"
                >
                  {downloaded ? <Check size={15} className="text-emerald-400" /> : <Download size={15} />}
                  <span>{downloaded ? 'Instalador .command Baixado!' : 'Baixar .command'}</span>
                </button>
              </div>

              {/* Opção avançada / Verificação da Ponte Mac */}
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 8,
                  background: 'rgba(15, 23, 42, 0.5)',
                  border: '1px solid rgba(148, 163, 184, 0.16)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      fontSize: '0.8rem',
                      cursor: 'pointer',
                      flex: 1,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={exclusiveMacScheme}
                      onChange={(e) => handleToggleExclusiveScheme(e.target.checked)}
                    />
                    <span>
                      <ShieldCheck size={13} className="inline mr-1 text-emerald-400" />
                      Forçar protocolo exclusivo <code>xpoint-rustdesk://</code> neste navegador{' '}
                      <em style={{ color: 'var(--text-muted)' }}>
                        (ative após rodar o comando acima no Mac para blindar os nomes nas abas mesmo após updates do RustDesk)
                      </em>
                    </span>
                  </label>
                  <button
                    type="button"
                    className="command-button"
                    onClick={handleProbeBridge}
                    style={{ fontSize: '0.76rem', padding: '5px 10px' }}
                  >
                    <ExternalLink size={13} />
                    <span>{bridgeTested ? 'Teste enviado!' : 'Testar Ponte Mac'}</span>
                  </button>
                </div>
              </div>
            </>
          ) : (
            <>
              <div
                style={{
                  padding: '12px 14px',
                  borderRadius: 10,
                  background: 'rgba(8, 47, 73, 0.28)',
                  border: '1px solid rgba(56, 189, 248, 0.24)',
                  fontSize: '0.82rem',
                  lineHeight: 1.5,
                }}
              >
                Sincroniza <strong>{validPeerCount} máquina(s)</strong> em{' '}
                <code>%APPDATA%\RustDesk\config\peers</code> no Windows e fixa automaticamente{' '}
                <strong>Escala Adaptada</strong>, <strong>Mostrar Cursor Remoto</strong>,{' '}
                <strong>Desativar Som</strong>, <strong>Copiar e Colar Arquivos</strong> e{' '}
                <strong>Relay Multi-Técnico</strong> (<code>force-always-relay = Y</code>).
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <button
                  type="button"
                  className="tv-btn-primary"
                  onClick={() => void handleCopy()}
                  style={{ flex: '1 1 260px', justifyContent: 'center' }}
                >
                  {copied ? <Check size={16} /> : <Copy size={16} />}
                  <span>
                    {copied
                      ? 'Script PowerShell Copiado! Cole no PowerShell'
                      : 'Copiar Script Automático (PowerShell Windows)'}
                  </span>
                </button>
                <button
                  type="button"
                  className="tv-btn-secondary"
                  onClick={handleDownload}
                >
                  {downloaded ? <Check size={15} className="text-emerald-400" /> : <Download size={15} />}
                  <span>{downloaded ? 'Script .ps1 Baixado!' : 'Baixar .ps1'}</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
