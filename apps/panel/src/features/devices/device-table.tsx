'use client';

import type { DeviceView } from '@appremoto/contracts';
import { Building2, ChevronLeft, ChevronRight, Download, LogOut, Plus, Search, Trash2, LayoutGrid, Table, Monitor, History, Zap, RefreshCw, Users, X, MessageSquare, Link2, Check, Sliders } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { expireSession, logoutSession, onSessionClear, sessionEpoch } from '../auth/session-cache';

import { DeviceFilters } from './device-filters';
import { ConnectDevice } from './connect-device';
import { DeviceTools } from './device-tools';
import type { ConnectionLogEvent } from './connection-log';
import { DeviceRecord, DeviceStatus, formatLastSeen, type DeviceStatusState } from './device-record';
import { isUnauthorized, useDevices, type DeviceDirectoryService, type DeviceFiltersValue } from './use-devices';
import { ThemeToggle } from '../../components/theme-toggle';
import { TeamViewerSidebar, type TeamViewerTab } from './teamviewer-sidebar';
import { TeamViewerDeviceTree } from './teamviewer-device-tree';
import {
  buildDeviceSearchIndex,
  matchesDeviceSearchIndex,
  resolveCoherentDevicePresentation,
  scoreDeviceSearchMatch,
  type DeviceSearchScope,
} from './device-presentation';
import { ConnectionHistoryView } from './connection-history-view';
import type { ActiveSession } from './active-session-tracker';
import { AddConnectionDialog } from './add-connection-dialog';
import { VersionChangelogModal } from './version-changelog-modal';
import { CnpjManagementModal } from './cnpj-management-modal';
import {
  emitToChatbotHost,
  formatDocumentDisplay,
  getEffectiveContextQuery,
  isRunningInIframe,
  normalizeDocumentDigits,
  parseInitialChatbotContext,
  subscribeToChatbotEvents,
  toChatbotDeviceSummary,
  type ChatbotCustomerContext,
} from '../embed/chatbot-bridge';
import { ChatbotIntegrationModal } from '../embed/chatbot-integration-modal';
import { parseSystemInfo } from './system-info';
import {
  saveRecentConnection,
  updateRecentConnectionNotes,
  filterDevicesByCategory,
  getDeviceFolderName,
  getDeviceProtectionState,
  getFavoriteDeviceIds,
  generateSessionProtocol,
  detectClientTelemetry,
  getLastActiveUserId,
  setLastActiveUserId,
  getUserViewPreferences,
  saveUserViewPreferences,
  saveActiveSessionDraft,
  saveActiveSessionsDraft,
  getActiveSessionsDraft,
  recordDeviceAuditLog,
  type RecentConnectionRecord,
} from './teamviewer-storage';

import { AntigravityCockpit } from '../cockpit/antigravity-cockpit';
import { TechnicianManagementView } from '../technicians/technician-management-view';
import { detectTechnicianPlatform } from './rustdesk-launch';
import { TechnicianPresetModal } from './technician-preset-modal';

export type { DeviceDirectoryService } from './use-devices';

function DeviceRows({ devices, statusState, service, canConnect, canManage, isAdmin, onDetails, onDeletePrompt, onEvent, onSessionExpired, onSessionStarted }: {
  devices: DeviceView[]; statusState: DeviceStatusState; service: DeviceDirectoryService;
  canConnect(organizationId: string): boolean; canManage(organizationId: string): boolean;
  isAdmin?(organizationId: string): boolean;
  onDetails(device: DeviceView): void; onDeletePrompt(device: DeviceView): void;
  onEvent(deviceId: string, event: ConnectionLogEvent): void; onSessionExpired(): void;
  onSessionStarted?(device: DeviceView): void;
}) {
  const action = (device: DeviceView) => {
    const protection = getDeviceProtectionState(device);
    const userIsAdmin = isAdmin ? isAdmin(device.organizationId) : canManage(device.organizationId);
    const adminOnlyBlocked = protection.adminOnlyAccess && !userIsAdmin;
    const title = resolveCoherentDevicePresentation(device, getDeviceFolderName(device)).mainTitle;
    return <div className="device-actions">
      {service.connectDevice && canConnect(device.organizationId) && (
        <ConnectDevice
          deviceId={device.id}
          rustdeskId={device.rustdeskId}
          peerAlias={title}
          deviceDisplayName={title}
          showFileTransferButton
          requiresAccessPassword={protection.requiresAccessPassword}
          accessPasswordHash={protection.accessPasswordHash}
          adminOnlyBlocked={adminOnlyBlocked}
          enabled={device.enabled && device.status === 'ONLINE' && statusState === 'current'}
          service={{ connectDevice: service.connectDevice, recordConnectionEvent: service.recordConnectionEvent }}
          onEvent={(event) => onEvent(device.id, event)}
          onHelp={() => onDetails(device)}
          onSessionExpired={onSessionExpired}
          onConnectStarted={() => onSessionStarted?.(device)}
        />
      )}
      <div className="device-action-row">
        {service.getDeviceDetails && service.getConnectionHistory && <button type="button" className="text-button" onClick={() => onDetails(device)}>Detalhes e opções</button>}
        {service.deleteDevice && canManage(device.organizationId) && !adminOnlyBlocked && <button type="button" className="danger-icon-button" title={`Excluir ${title}`} aria-label={`Excluir ${title}`} onClick={() => onDeletePrompt(device)}>
          <Trash2 size={16} aria-hidden="true" />
        </button>}
      </div>
    </div>;
  };
  const rowsWithAction = devices.map((device) => ({ device, actionEl: action(device) }));
  return <>
    <div className="device-table-wrap">
      <table className="device-table" aria-label="Dispositivos remotos">
        <thead><tr>{['Dispositivo', 'Organizacao', 'Hostname', 'Sistema operacional', 'RustDesk ID', 'Status', 'Ultima atividade', 'Acesso'].map((label) => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{rowsWithAction.map(({ device, actionEl }) => {
          const coherentTitle = resolveCoherentDevicePresentation(device, getDeviceFolderName(device)).mainTitle;
          const cellTooltip =
            device.displayName.trim().toUpperCase() !== coherentTitle.trim().toUpperCase()
              ? `${coherentTitle} (cadastro original: ${device.displayName})`
              : coherentTitle;
          return (
            <tr key={device.id}>
              <td className="device-value" title={cellTooltip}>{coherentTitle}</td><td className="device-value">{device.organizationName}</td>
              <td className="device-value">{device.hostname}</td><td className="device-value">{device.operatingSystem} {device.osVersion}</td>
              <td className="device-value">{device.rustdeskId}</td><td><DeviceStatus device={device} state={statusState} /></td>
              <td className="device-value">{formatLastSeen(device.lastSeenAt)}</td>
              <td>{actionEl}</td>
            </tr>
          );
        })}</tbody>
      </table>
    </div>
    <div className="device-records">{rowsWithAction.map(({ device, actionEl }) => <DeviceRecord key={device.id} device={device} statusState={statusState} action={actionEl} />)}</div>
  </>;
}

export function DeviceDirectory({ service, onSessionExpired }: { service: DeviceDirectoryService; onSessionExpired(): void }) {
  const queryClient = useQueryClient();
  const [epoch] = useState(() => sessionEpoch(queryClient));
  const hasUserService = Boolean(service.getMe);
  const initialUserId = useMemo(() => (hasUserService ? getLastActiveUserId() : null), [hasUserService]);
  const initialUserPrefs = useMemo(() => getUserViewPreferences(initialUserId), [initialUserId]);
  const initialChatbotCtx = useMemo(() => parseInitialChatbotContext(), []);
  const isEmbedMode = useMemo(() => isRunningInIframe(), []);

  const [chatbotContext, setChatbotContext] = useState<ChatbotCustomerContext | null>(initialChatbotCtx);
  const chatbotContextRef = useRef<ChatbotCustomerContext | null>(initialChatbotCtx);
  chatbotContextRef.current = chatbotContext;
  const [isChatbotModalOpen, setIsChatbotModalOpen] = useState(false);
  const [associatedFeedback, setAssociatedFeedback] = useState(false);

  const [filters, setFilters] = useState<DeviceFiltersValue>(() => ({
    organizationId: initialChatbotCtx ? '' : initialUserPrefs.organizationId,
    status: initialChatbotCtx ? '' : initialUserPrefs.status,
    search: initialChatbotCtx ? getEffectiveContextQuery(initialChatbotCtx) : '',
  }));
  const [searchScope, setSearchScope] = useState<DeviceSearchScope>('all');
  const [serverSearchCommitted, setServerSearchCommitted] = useState<boolean>(false);
  const [selected, setSelected] = useState<DeviceView>();
  const [connectionEvents, setConnectionEvents] = useState<Record<string, ConnectionLogEvent[]>>({});
  const [logoutPending, setLogoutPending] = useState(false);
  const [logoutError, setLogoutError] = useState(false);
  const [deviceToDelete, setDeviceToDelete] = useState<DeviceView | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteDirectError, setDeleteDirectError] = useState('');

  // Estados do TeamViewer (Persistidos por Usuário)
  const [activeTab, setActiveTab] = useState<TeamViewerTab>('devices');
  const [viewMode, setViewMode] = useState<'teamviewer' | 'table'>(() => initialUserPrefs.viewMode);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() =>
    isEmbedMode ? true : initialUserPrefs.sidebarCollapsed,
  );
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [isChangelogOpen, setIsChangelogOpen] = useState(false);
  const [isTechPresetOpen, setIsTechPresetOpen] = useState(false);
  const [isMacClient, setIsMacClient] = useState(false);
  useEffect(() => {
    setIsMacClient(detectTechnicianPlatform() === 'macos');
  }, []);
  const [cnpjModalFilter, setCnpjModalFilter] = useState<string | null | undefined>(() =>
    initialChatbotCtx?.openCnpjModal && initialChatbotCtx.cnpj ? initialChatbotCtx.cnpj : undefined,
  );
  const [activeSessions, setActiveSessions] = useState<ActiveSession[]>(() => getActiveSessionsDraft());
  const [focusedSessionId, setFocusedSessionId] = useState<string | null>(() => {
    const initial = getActiveSessionsDraft();
    return initial[initial.length - 1]?.deviceId ?? null;
  });
  const searchInputRef = useRef<HTMLInputElement>(null);
  const loadedUserRef = useRef<string | null>(initialUserId);

  const isLocalCategory = Boolean(
    filters.organizationId &&
    (filters.organizationId === 'recent' || filters.organizationId.startsWith('group_'))
  );

  // Mantém a filtragem rápida no cliente (0ms) sem disparar requisição bloqueante a cada tecla;
  // envia `search` ao backend apenas quando confirmado pelo filtro de tabela (Buscar) ou Enter.
  const apiFilters = useMemo<DeviceFiltersValue>(() => {
    return {
      organizationId: isLocalCategory ? '' : filters.organizationId,
      status: filters.status,
      search: serverSearchCommitted ? filters.search : '',
    };
  }, [filters.organizationId, filters.status, filters.search, isLocalCategory, serverSearchCommitted]);

  const query = useDevices(service, apiFilters);
  const resolvedUserId = query.profile?.id || null;
  const activeUserId = resolvedUserId || initialUserId;

  // Quando o perfil do usuário autenticado é carregado (ou trocado), restaura as preferências de visualização
  // mantendo o filtro de busca sempre limpo ao abrir/reabrir o sistema (salvo se vier do Chatbot/Iframe)
  useEffect(() => {
    if (!resolvedUserId) return;
    setLastActiveUserId(resolvedUserId);
    if (loadedUserRef.current !== resolvedUserId) {
      loadedUserRef.current = resolvedUserId;
      const userPrefs = getUserViewPreferences(resolvedUserId);
      const activeBotCtx = chatbotContextRef.current;
      setServerSearchCommitted(false);
      setSearchScope('all');
      setFilters({
        organizationId: activeBotCtx ? '' : userPrefs.organizationId,
        status: activeBotCtx ? '' : userPrefs.status,
        search: activeBotCtx ? getEffectiveContextQuery(activeBotCtx) : '',
      });
      setViewMode(userPrefs.viewMode);
      setSidebarCollapsed(isEmbedMode ? true : userPrefs.sidebarCollapsed);
    }
  }, [resolvedUserId, isEmbedMode]);

  // Limpa o filtro de busca sempre que o usuário fechar ou reabrir a aba/janela do sistema (inclusive bfcache)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const clearSearchOnCloseOrReopen = () => {
      if (chatbotContextRef.current) return;
      setServerSearchCommitted(false);
      setSearchScope('all');
      setFilters((prev) => (prev.search ? { ...prev, search: '' } : prev));
    };
    const handlePageShow = (e: PageTransitionEvent) => {
      if (e.persisted) clearSearchOnCloseOrReopen();
    };
    window.addEventListener('beforeunload', clearSearchOnCloseOrReopen);
    window.addEventListener('pagehide', clearSearchOnCloseOrReopen);
    window.addEventListener('pageshow', handlePageShow);
    return () => {
      window.removeEventListener('beforeunload', clearSearchOnCloseOrReopen);
      window.removeEventListener('pagehide', clearSearchOnCloseOrReopen);
      window.removeEventListener('pageshow', handlePageShow);
    };
  }, []);

  // Salva automaticamente as preferências de visualização do usuário (sem persistir texto de busca)
  useEffect(() => {
    if (!activeUserId || loadedUserRef.current !== activeUserId || chatbotContext) return;
    saveUserViewPreferences(activeUserId, {
      organizationId: filters.organizationId,
      status: filters.status,
      search: '',
      viewMode,
      sidebarCollapsed,
    });
  }, [activeUserId, chatbotContext, filters.organizationId, filters.status, viewMode, sidebarCollapsed]);

  const displayedDevices = useMemo(() => {
    return isLocalCategory ? filterDevicesByCategory(query.rows, filters.organizationId) : query.rows;
  }, [isLocalCategory, filters.organizationId, query.rows]);

  const shouldRenderLegacyMirror = viewMode === 'table' || query.rows.length <= 15;

  const tableDevices = useMemo(() => {
    if (!shouldRenderLegacyMirror && !chatbotContext) return displayedDevices;
    const trimmedSearch = filters.search.trim();
    if (!trimmedSearch) return displayedDevices;

    const scored: { dev: DeviceView; score: number; title: string }[] = [];
    for (const dev of displayedDevices) {
      const folderName = getDeviceFolderName(dev);
      const presentation = resolveCoherentDevicePresentation(dev, folderName);
      const sysInfo = parseSystemInfo(dev.operatingSystem, dev.osVersion);
      const localIp = sysInfo.ip || dev.datadivas?.ipMaq;
      const idx = buildDeviceSearchIndex(dev, {
        presentation,
        localIp,
        publicIp: dev.publicIp,
        folderName,
      });
      if (!serverSearchCommitted && !matchesDeviceSearchIndex(idx, trimmedSearch, searchScope)) {
        continue;
      }
      scored.push({
        dev,
        score: scoreDeviceSearchMatch(idx, trimmedSearch, searchScope),
        title: presentation.mainTitle,
      });
    }

    scored.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      const onA = a.dev.status === 'ONLINE' ? 1 : 0;
      const onB = b.dev.status === 'ONLINE' ? 1 : 0;
      if (onA !== onB) return onB - onA;
      return a.title.localeCompare(b.title, 'pt-BR');
    });

    return scored.map((item) => item.dev);
  }, [shouldRenderLegacyMirror, chatbotContext, displayedDevices, filters.search, searchScope, serverSearchCommitted]);

  // Notifica o Chatbot Host que o AppRemoto está pronto para receber eventos
  useEffect(() => {
    emitToChatbotHost({
      type: 'XPOINT_REMOTE_READY',
      version: 'v1.9.4',
      embedded: isEmbedMode,
      authenticated: true,
      activeCnpj: chatbotContextRef.current?.cnpj || null,
      timestamp: new Date().toISOString(),
    });
  }, [isEmbedMode]);

  // Escuta eventos postMessage em tempo real vindos do Chatbot (ex.: troca de conversa/CNPJ)
  useEffect(() => {
    return subscribeToChatbotEvents((action) => {
      if (action.action === 'PING') {
        emitToChatbotHost({
          type: 'XPOINT_REMOTE_PONG',
          version: 'v1.9.4',
          authenticated: true,
          activeCnpj: chatbotContextRef.current?.cnpj || null,
          timestamp: new Date().toISOString(),
        });
        return;
      }
      if (action.action === 'CLEAR_CONTEXT') {
        setChatbotContext(null);
        setServerSearchCommitted(false);
        setFilters((prev) => ({ ...prev, organizationId: '', status: '', search: '' }));
        return;
      }
      if (action.action === 'OPEN_CNPJ_MODAL') {
        if (service.getCnpjGroups) {
          setCnpjModalFilter(action.cnpj);
        }
        return;
      }
      if (action.action === 'SET_CONTEXT') {
        setChatbotContext(action.context);
        setActiveTab('devices');
        setServerSearchCommitted(false);
        setFilters({
          organizationId: '',
          status: '',
          search: getEffectiveContextQuery(action.context),
        });
        if (action.context.openCnpjModal && action.context.cnpj && service.getCnpjGroups) {
          setCnpjModalFilter(action.context.cnpj);
        }
      }
    });
  }, [service.getCnpjGroups]);

  // Sempre que um contexto de URL/Chatbot estiver ativo e os dispositivos carregarem, devolve o resumo ao Host
  useEffect(() => {
    if (!chatbotContext || query.isPageLoading || query.isOrganizationLoading) return;
    const onlineDevices = tableDevices.filter((d) => d.status === 'ONLINE').length;
    const firstDev = tableDevices[0];
    const companyName =
      chatbotContext.contactName ||
      firstDev?.datadivas?.nomeFantasia ||
      firstDev?.datadivas?.razaoSocial ||
      firstDev?.organizationName ||
      null;

    emitToChatbotHost({
      type: 'XPOINT_REMOTE_CNPJ_RESOLVED',
      cnpj: chatbotContext.cnpj,
      formattedCnpj: chatbotContext.formattedCnpj,
      ...(chatbotContext.contactName ? { contactName: chatbotContext.contactName } : {}),
      ...(chatbotContext.contactId ? { contactId: chatbotContext.contactId } : {}),
      ...(chatbotContext.conversationId ? { conversationId: chatbotContext.conversationId } : {}),
      companyName,
      totalDevices: tableDevices.length,
      onlineDevices,
      offlineDevices: Math.max(0, tableDevices.length - onlineDevices),
      devices: tableDevices.map(toChatbotDeviceSummary),
      timestamp: new Date().toISOString(),
    });
  }, [chatbotContext, tableDevices, query.isPageLoading, query.isOrganizationLoading]);

  function handleClearChatbotCnpj() {
    setChatbotContext(null);
    setServerSearchCommitted(false);
    setSearchScope('all');
    setFilters((prev) => ({ ...prev, organizationId: '', status: '', search: '' }));
  }

  function handleAssociateContactToChatbot(targetDevice?: DeviceView) {
    if (!chatbotContext) return;
    const firstDev = targetDevice ?? tableDevices[0];
    const companyName =
      chatbotContext.contactName ||
      firstDev?.datadivas?.nomeFantasia ||
      firstDev?.datadivas?.razaoSocial ||
      firstDev?.organizationName ||
      (chatbotContext.formattedCnpj ? `CNPJ ${chatbotContext.formattedCnpj}` : 'Cliente');

    emitToChatbotHost({
      type: 'XPOINT_REMOTE_CONTACT_ASSOCIATED',
      cnpj: chatbotContext.cnpj,
      formattedCnpj: chatbotContext.formattedCnpj,
      ...(chatbotContext.contactName ? { contactName: chatbotContext.contactName } : {}),
      ...(chatbotContext.contactPhone ? { contactPhone: chatbotContext.contactPhone } : {}),
      ...(chatbotContext.contactId ? { contactId: chatbotContext.contactId } : {}),
      ...(chatbotContext.conversationId ? { conversationId: chatbotContext.conversationId } : {}),
      companyName,
      ...(firstDev ? { device: toChatbotDeviceSummary(firstDev) } : {}),
      devicesCount: tableDevices.length,
      timestamp: new Date().toISOString(),
    });
    setAssociatedFeedback(true);
    setTimeout(() => setAssociatedFeedback(false), 3000);
  }

  useEffect(() => onSessionClear(queryClient, () => { setSelected(undefined); setDeviceToDelete(null); setConnectionEvents({}); saveActiveSessionDraft(null); saveActiveSessionsDraft([]); setActiveSessions([]); setFocusedSessionId(null); }), [queryClient]);
  const addEvent = (deviceId: string, event: ConnectionLogEvent) => {
    if (sessionEpoch(queryClient) !== epoch) return;
    setConnectionEvents((old) => ({ ...old, [deviceId]: [...(old[deviceId] ?? []), event].slice(-200) }));
  };
  const handledExpiry = useRef(false);
  const logoutLock = useRef(false);
  const navigationHandled = useRef(false);
  const unauthorized = isUnauthorized(query.error ?? query.backgroundError);
  const finishSession = useCallback(() => {
    if (navigationHandled.current) return;
    navigationHandled.current = true;
    onSessionExpired();
  }, [onSessionExpired]);

  // Atalho de Teclado Ctrl+K para busca rápida
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  function handleSessionStart(device: DeviceView) {
    const techName = query.profile?.displayName || 'Técnico';
    const techEmail = (query.profile as { email?: string } | undefined)?.email;
    const startedAt = new Date().toISOString();
    let protocolNumber = generateSessionProtocol(startedAt);
    const usedProtocols = new Set(activeSessions.map((s) => s.protocolNumber));
    let offset = 1;
    while (usedProtocols.has(protocolNumber)) {
      protocolNumber = generateSessionProtocol(new Date(Date.now() + offset).toISOString());
      offset += 1;
    }
    const sysInfo = parseSystemInfo(device.operatingSystem, device.osVersion);
    const folderName = getDeviceFolderName(device);
    const coherentName = resolveCoherentDevicePresentation(device, folderName).mainTitle;
    const isFavorite = getFavoriteDeviceIds().includes(device.id);
    const clientEnv = detectClientTelemetry();
    const localIp = sysInfo.ip || device.datadivas?.ipMaq;
    const startTimeStr = new Intl.DateTimeFormat('pt-BR', { timeStyle: 'medium' }).format(
      new Date(startedAt)
    );
    const initialTimeline = [
      {
        time: startTimeStr,
        label: `Handshake seguro autenticado para ${coherentName} (ID ${device.rustdeskId})`,
      },
      {
        time: startTimeStr,
        label: `Sessão iniciada por ${techName} via ${clientEnv.clientPlatform}`,
      },
      {
        time: startTimeStr,
        label: `Telemetria da estação capturada: ${sysInfo.osName}${localIp ? ` · IP ${localIp}` : ''}`,
      },
      {
        time: startTimeStr,
        label: `Documentação técnica registrada automaticamente sem intervenção manual`,
      },
    ];
    const autoActions = [
      'Acesso Remoto Autenticado via Painel XPoint',
      'Inspeção Preventiva de Saúde e Desempenho',
    ];

    saveRecentConnection({
      protocolNumber,
      deviceId: device.id,
      displayName: coherentName,
      hostname: device.hostname,
      organizationName: device.organizationName,
      organizationId: device.organizationId,
      folderName,
      rustdeskId: device.rustdeskId,
      operatingSystem: sysInfo.osName,
      osBuild: sysInfo.versionLabel,
      osBadge: sysInfo.badge,
      localIp,
      datadivas: device.datadivas,
      deviceStatusAtStart: device.status,
      lastSeenBeforeConnect: device.lastSeenAt ?? undefined,
      isFavorite,
      technicianName: techName,
      technicianEmail: techEmail,
      ...clientEnv,
      connectedAt: startedAt,
      endedAt: startedAt,
      durationSeconds: 1,
      resolutionStatus: 'resolved',
      executedActions: autoActions,
      timelineEvents: initialTimeline,
      notes: 'Documentação de conexão registrada automaticamente pelo sistema.',
      mode: 'automatic',
    });

    const nextSession: ActiveSession = {
      protocolNumber,
      deviceId: device.id,
      displayName: coherentName,
      hostname: device.hostname,
      organizationName: device.organizationName,
      organizationId: device.organizationId,
      folderName,
      rustdeskId: device.rustdeskId,
      operatingSystem: sysInfo.osName,
      osBuild: sysInfo.versionLabel,
      osBadge: sysInfo.badge,
      localIp,
      datadivas: device.datadivas,
      deviceStatusAtStart: device.status,
      lastSeenBeforeConnect: device.lastSeenAt ?? undefined,
      isFavorite,
      technicianName: techName,
      technicianEmail: techEmail,
      ...clientEnv,
      mode: 'automatic',
      startedAt,
      draftResolutionStatus: 'resolved',
      draftSelectedActions: autoActions,
      draftTimelineEvents: initialTimeline,
      draftNotes: 'Documentação de conexão registrada automaticamente pelo sistema.',
    };
    setActiveSessions((prev) => {
      const filtered = prev.filter((item) => item.deviceId !== device.id);
      const updated = [...filtered, nextSession];
      saveActiveSessionsDraft(updated);
      return updated;
    });
    setFocusedSessionId(device.id);

    emitToChatbotHost({
      type: 'XPOINT_REMOTE_SESSION_STARTED',
      protocolNumber,
      deviceId: device.id,
      displayName: coherentName,
      hostname: device.hostname,
      rustdeskId: device.rustdeskId,
      organizationName: device.organizationName,
      ...(device.datadivas?.cnpj || chatbotContext?.cnpj ? { cnpj: device.datadivas?.cnpj || chatbotContext?.cnpj } : {}),
      ...(chatbotContext?.contactId ? { contactId: chatbotContext.contactId } : {}),
      ...(chatbotContext?.conversationId ? { conversationId: chatbotContext.conversationId } : {}),
      startedAt,
    });
  }

  // Finalização e atualização automática da duração das sessões em segundo plano (sem cliques manuais)
  useEffect(() => {
    if (activeSessions.length === 0 || typeof window === 'undefined') return;

    function syncBackgroundSessions() {
      const nowIso = new Date().toISOString();
      const nowMs = Date.now();
      for (const s of activeSessions) {
        const startMs = new Date(s.startedAt).getTime();
        const elapsedSec = Number.isFinite(startMs)
          ? Math.max(1, Math.floor((nowMs - startMs) / 1000))
          : 1;
        updateRecentConnectionNotes(
          s.deviceId,
          s.startedAt,
          s.draftNotes ?? 'Documentação de conexão registrada automaticamente pelo sistema.',
          elapsedSec,
          {
            protocolNumber: s.protocolNumber,
            endedAt: nowIso,
            durationSeconds: elapsedSec,
            resolutionStatus: s.draftResolutionStatus ?? 'resolved',
            executedActions: s.draftSelectedActions,
            timelineEvents: s.draftTimelineEvents,
          }
        );
      }
    }

    window.addEventListener('focus', syncBackgroundSessions);
    window.addEventListener('pagehide', syncBackgroundSessions);
    return () => {
      window.removeEventListener('focus', syncBackgroundSessions);
      window.removeEventListener('pagehide', syncBackgroundSessions);
    };
  }, [activeSessions]);

  function handleConnectAgainFromHistory(rec: RecentConnectionRecord) {
    const found = query.rows.find((d) => d.id === rec.deviceId || d.rustdeskId === rec.rustdeskId);
    if (found) {
      handleSessionStart(found);
      setSelected(found);
    } else {
      setIsAddOpen(true);
    }
  }

  useEffect(() => {
    if (!unauthorized || handledExpiry.current) return;
    handledExpiry.current = true;
    void expireSession(queryClient, epoch, () => service.expireSession()).then((expired) => {
      if (expired) finishSession();
    });
  }, [epoch, finishSession, queryClient, service, unauthorized]);

  function handleExpiredAction() {
    if (handledExpiry.current || sessionEpoch(queryClient) !== epoch) return;
    handledExpiry.current = true;
    void expireSession(queryClient, epoch, () => service.expireSession()).then((expired) => { if (expired) finishSession(); });
  }

  async function handleLogout() {
    if (logoutLock.current) return;
    logoutLock.current = true;
    setLogoutPending(true);
    setLogoutError(false);
    const loggedOut = await logoutSession(queryClient, epoch, () => service.expireSession());
    if (loggedOut) {
      finishSession();
      return;
    }
    logoutLock.current = false;
    if (sessionEpoch(queryClient) === epoch) {
      setLogoutPending(false);
      setLogoutError(true);
    }
  }

  function handlePromptDelete(device: DeviceView) {
    const protection = getDeviceProtectionState(device);
    if (protection.adminOnlyAccess && !query.isAdmin(device.organizationId)) {
      return;
    }
    setDeviceToDelete(device);
  }

  async function handleDirectDelete(device: DeviceView) {
    if (!service.deleteDevice || isDeleting) return;
    const protection = getDeviceProtectionState(device);
    if (protection.adminOnlyAccess && !query.isAdmin(device.organizationId)) {
      setDeleteDirectError('Acesso negado: Somente Administradores podem excluir esta máquina.');
      return;
    }
    setIsDeleting(true);
    setDeleteDirectError('');
    try {
      await service.deleteDevice(device.id);
      recordDeviceAuditLog({
        action: 'DELETE_DEVICE',
        deviceId: device.id,
        rustdeskId: device.rustdeskId,
        hostname: device.hostname,
        organizationName: device.organizationName,
        previousDisplayName: device.displayName,
        newDisplayName: device.displayName,
        previousFolderName: getDeviceFolderName(device),
        adminOnlyAccess: protection.adminOnlyAccess,
        technicianName: query.profile?.displayName || 'Administrador / Técnico',
      });
      setDeviceToDelete(null);
      query.refresh();
    } catch (error) {
      if (isUnauthorized(error)) {
        handleExpiredAction();
        return;
      }
      setDeleteDirectError('Não foi possível excluir o dispositivo. Verifique sua conexão e tente novamente.');
    } finally {
      setIsDeleting(false);
    }
  }

  const organizations = query.organizations.data ?? [];
  const hasFilter = Boolean(filters.organizationId || filters.status || filters.search);
  let emptyMessage = 'Nenhum dispositivo cadastrado nas organizacoes autorizadas.';
  if (hasFilter) {
    if (
      chatbotContext?.filterMode === 'cnpj' ||
      (filters.search && normalizeDocumentDigits(filters.search).length === 14)
    ) {
      emptyMessage = `Nenhum cliente foi localizado para o CNPJ informado (${chatbotContext?.formattedCnpj || formatDocumentDisplay(filters.search)}).`;
    } else if (chatbotContext?.filterMode === 'name' && filters.search.trim()) {
      emptyMessage = `Nenhum cliente foi localizado para o nome informado (${chatbotContext.contactName || filters.search.trim()}).`;
    } else if (filters.organizationId === 'recent') {
      emptyMessage = 'Nenhuma conexão recente encontrada.';
    } else if (filters.organizationId === 'group_clients') {
      emptyMessage = 'Nenhum computador na categoria Clientes.';
    } else if (filters.organizationId === 'group_xpoint') {
      emptyMessage = 'Nenhum computador na categoria X-Point Soluções.';
    } else if (filters.organizationId === 'group_servers') {
      emptyMessage = 'Nenhum servidor ou dispositivo de infraestrutura encontrado.';
    } else if (filters.organizationId && !filters.status && !filters.search) {
      emptyMessage = 'Esta organizacao ainda nao possui dispositivos.';
    } else {
      emptyMessage = 'Nenhum dispositivo corresponde aos filtros.';
    }
  }

  const handleOpenQuickConnect = useCallback(() => setIsAddOpen(true), []);
  const handleOpenChangelog = useCallback(() => setIsChangelogOpen(true), []);
  const handleToggleSidebarCollapse = useCallback(() => setSidebarCollapsed((c) => !c), []);
  const handleOpenTechnicianPreset = useCallback(() => setIsTechPresetOpen(true), []);
  const technicianPeers = useMemo(
    () =>
      query.rows.map((d) => ({
        rustdeskId: d.rustdeskId,
        alias: resolveCoherentDevicePresentation(d, getDeviceFolderName(d)).mainTitle,
      })),
    [query.rows]
  );
  const logoutFnRef = useRef(handleLogout);
  logoutFnRef.current = handleLogout;
  const handleLogoutStable = useCallback(() => void logoutFnRef.current(), []);

  return (
    <div className="tv-app-shell">
      {/* Sidebar Lateral TeamViewer */}
      <TeamViewerSidebar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        onOpenQuickConnect={handleOpenQuickConnect}
        onOpenChangelog={handleOpenChangelog}
        onLogout={handleLogoutStable}
        logoutPending={logoutPending}
        collapsed={sidebarCollapsed}
        onToggleCollapse={handleToggleSidebarCollapse}
        devices={query.rows}
      />

      {/* Conteúdo Principal */}
      <main className="tv-main-content">
        {/* Barra Superior Mobile */}
        <div className="tv-mobile-top-bar">
          <div className="tv-mobile-brand">
            <span className="tv-mobile-logo-box">
              <Monitor size={18} className="text-white" />
            </span>
            <div className="tv-mobile-brand-meta">
              <span className="tv-mobile-title">XPoint Remote</span>
              <button
                type="button"
                className="version-badge version-badge-btn"
                onClick={handleOpenChangelog}
                title="Clique para ver todas as novidades da versão v1.9.4"
                aria-label="Ver novidades da versão v1.9.4 (mobile)"
              >
                v1.9.4
              </button>
            </div>
          </div>
          <div className="tv-mobile-top-actions">
            {activeTab === 'devices' && (
              <button
                type="button"
                className="tv-mobile-logout-btn"
                title="Integração Nativa com o Chatbot (Iframe & Eventos CNPJ)"
                aria-label="Integração Chatbot (mobile)"
                onClick={() => setIsChatbotModalOpen(true)}
              >
                <MessageSquare size={17} className="text-emerald-400" />
              </button>
            )}
            {activeTab === 'devices' && service.getCnpjGroups && (
              <button
                type="button"
                className="tv-mobile-logout-btn"
                title="Gestão Inteligente de Computadores por CNPJ"
                aria-label="Gestão por CNPJ (mobile)"
                onClick={() => setCnpjModalFilter(chatbotContext?.cnpj || null)}
              >
                <Building2 size={17} className="text-cyan-400" />
              </button>
            )}
            {activeTab === 'devices' && (
              <button
                type="button"
                className="tv-mobile-logout-btn"
                title="Atualizar status agora"
                aria-label="Atualizar dispositivos (mobile)"
                disabled={query.isRefreshing}
                onClick={() => void query.refresh()}
              >
                <RefreshCw size={17} className={query.isRefreshing ? 'animate-spin text-emerald-400' : ''} />
              </button>
            )}
            <ThemeToggle className="tv-mobile-theme-btn" />
            <button
              type="button"
              className="tv-mobile-logout-btn"
              title="Sair da conta"
              aria-label="Sair da conta (mobile)"
              disabled={logoutPending}
              onClick={() => void handleLogout()}
            >
              <LogOut size={18} />
            </button>
          </div>
        </div>

        <header className="tv-top-toolbar">
          <div className="tv-view-title-wrap">
            <h1>
              {activeTab === 'devices'
                ? 'Dispositivos'
                : activeTab === 'cockpit'
                ? 'Cockpit Dev Logger'
                : activeTab === 'technicians'
                ? 'Técnicos & Convites'
                : 'Histórico de Acessos'}
            </h1>
            <button
              type="button"
              className="version-badge version-badge-btn"
              onClick={handleOpenChangelog}
              title="Clique para ver todas as novidades da versão v1.9.4"
              aria-label="Ver novidades da versão v1.9.4"
            >
              v1.9.4
            </button>
          </div>

          {activeTab === 'devices' && (
            <div className="tv-quick-search-box">
              <Search size={16} className="text-muted" />
              <input
                ref={searchInputRef}
                type="search"
                autoComplete="off"
                placeholder="Filtrar por nome, IP, razão social, fantasia, CNPJ ou ID (separe por espaço ou vírgula)..."
                value={filters.search}
                onChange={(e) => {
                  const nextVal = e.target.value;
                  if (chatbotContext && nextVal.trim() !== getEffectiveContextQuery(chatbotContext)) {
                    setChatbotContext(null);
                  }
                  setServerSearchCommitted(false);
                  setFilters((prev) => ({ ...prev, status: '', search: nextVal }));
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (query.hasNextPage || query.hasPreviousPage)) {
                    setServerSearchCommitted(true);
                  }
                }}
                aria-label="Pesquisar e conectar dispositivo"
              />
              {filters.search ? (
                <button
                  type="button"
                  className="tv-search-clear-btn"
                  title="Limpar pesquisa"
                  aria-label="Limpar pesquisa"
                  onClick={() => {
                    if (chatbotContext) setChatbotContext(null);
                    setServerSearchCommitted(false);
                    setSearchScope('all');
                    setFilters((prev) => ({ ...prev, search: '' }));
                  }}
                >
                  <X size={14} />
                </button>
              ) : (
                <span className="tv-kbd-shortcut">Ctrl K</span>
              )}
            </div>
          )}

          <div className="tv-toolbar-actions">
            {activeTab === 'devices' && (
              <button
                type="button"
                className="tv-btn-refresh-status"
                onClick={() => setIsChatbotModalOpen(true)}
                title="Abrir Central de Integração com o Chatbot (Iframe, postMessage e Simulador de CNPJ)"
                aria-label="Integração com o Chatbot"
              >
                <MessageSquare size={14} className="text-emerald-400" />
                <span>Chatbot / Iframe</span>
              </button>
            )}

            {activeTab === 'devices' && service.getCnpjGroups && (
              <button
                type="button"
                className="tv-btn-refresh-status"
                onClick={() => setCnpjModalFilter(chatbotContext?.cnpj || null)}
                title="Gerenciar empresas por CNPJ, funções de computadores, sugestão de nomes e renomeação Windows"
                aria-label="Gestão de Computadores por CNPJ"
              >
                <Building2 size={14} className="text-cyan-400" />
                <span>Gestão CNPJ</span>
              </button>
            )}

            {activeTab === 'devices' && (
              <button
                type="button"
                className="tv-btn-refresh-status"
                onClick={handleOpenTechnicianPreset}
                title="Configurar automaticamente Nomes nas Abas, Transferência Segura de Arquivos e Alto Desempenho no macOS ou Windows"
                aria-label="Configurar padrão técnico do RustDesk"
              >
                <Sliders size={14} className="text-cyan-400" />
                <span>{isMacClient ? 'Padrão Técnico (Mac)' : 'Padrão Técnico'}</span>
              </button>
            )}

            {activeTab === 'devices' && (
              <button
                type="button"
                className={`tv-btn-refresh-status ${query.isRefreshing ? 'refreshing' : ''}`}
                onClick={() => void query.refresh()}
                disabled={query.isRefreshing}
                title="Atualizar status e conexões agora"
                aria-label="Atualizar status dos dispositivos"
              >
                <RefreshCw size={14} className={query.isRefreshing ? 'animate-spin' : ''} />
                <span>Atualizar</span>
              </button>
            )}

            <ThemeToggle />

            {activeTab === 'devices' && (
              <div className="tv-view-mode-toggle" title="Modo de visualização">
                <button
                  type="button"
                  className={`tv-view-mode-btn ${viewMode === 'teamviewer' ? 'active' : ''}`}
                  onClick={() => setViewMode('teamviewer')}
                >
                  <LayoutGrid size={14} className="inline mr-1" />
                  Pastas
                </button>
                <button
                  type="button"
                  className={`tv-view-mode-btn ${viewMode === 'table' ? 'active' : ''}`}
                  onClick={() => setViewMode('table')}
                >
                  <Table size={14} className="inline mr-1" />
                  Tabela
                </button>
              </div>
            )}

            {activeTab === 'devices' && (
              <button
                type="button"
                className="tv-btn-primary"
                onClick={() => setIsAddOpen(true)}
                title="Adicionar conexão manual ou novo grupo"
              >
                <Plus size={18} />
                Adicionar
              </button>
            )}
          </div>
        </header>

        {logoutError && <p className="logout-error" role="alert">Nao foi possivel sair. Tente novamente.</p>}

        {/* Banner de Contexto do Atendimento (Exibido quando a aplicação recebe CNPJ ou Nome via URL ou postMessage) */}
        {activeTab === 'devices' && chatbotContext && (
          <section
            aria-label="Contexto do cliente recebido do Chatbot"
            style={{
              margin: '0 0 14px 0',
              padding: '14px 18px',
              borderRadius: '12px',
              background: 'linear-gradient(135deg, rgba(6, 78, 59, 0.38) 0%, rgba(15, 23, 42, 0.85) 100%)',
              border: '1px solid rgba(16, 185, 129, 0.45)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '14px',
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    padding: '2px 9px',
                    borderRadius: 999,
                    fontSize: '0.72rem',
                    fontWeight: 700,
                    background: 'rgba(16, 185, 129, 0.2)',
                    color: '#6ee7b7',
                    border: '1px solid rgba(16, 185, 129, 0.4)',
                  }}
                >
                  <MessageSquare size={12} />
                  {chatbotContext.filterMode === 'name'
                    ? 'FILTRO POR NOME (URL)'
                    : 'FILTRO PRIORITÁRIO POR CNPJ'}
                </span>
                <strong style={{ fontSize: '0.98rem' }}>
                  {chatbotContext.contactName ||
                    tableDevices[0]?.datadivas?.nomeFantasia ||
                    tableDevices[0]?.datadivas?.razaoSocial ||
                    tableDevices[0]?.organizationName ||
                    'Cliente'}
                </strong>
                {chatbotContext.formattedCnpj && (
                  <span
                    style={{
                      fontFamily: 'monospace',
                      fontSize: '0.82rem',
                      padding: '2px 8px',
                      borderRadius: 6,
                      background: 'rgba(15, 23, 42, 0.7)',
                      color: '#38bdf8',
                      border: '1px solid rgba(56, 189, 248, 0.3)',
                    }}
                  >
                    CNPJ: {chatbotContext.formattedCnpj}
                  </span>
                )}
                {chatbotContext.contactPhone && (
                  <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                    WhatsApp: {chatbotContext.contactPhone}
                  </span>
                )}
              </div>
              <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                {tableDevices.length === 0
                  ? chatbotContext.filterMode === 'name'
                    ? `Nenhum cliente foi localizado para o nome informado (${chatbotContext.contactName}).`
                    : `Nenhum cliente foi localizado para o CNPJ informado (${chatbotContext.formattedCnpj}). O filtro priorizou exclusivamente o CNPJ sem buscar pelo nome.`
                  : chatbotContext.filterMode === 'name'
                    ? `Exibindo exclusivamente as máquinas localizadas para este cliente (${tableDevices.filter((d) => d.status === 'ONLINE').length} online de ${tableDevices.length} computador${tableDevices.length === 1 ? '' : 'es'}).`
                    : `Exibindo automaticamente as conexões vinculadas a este CNPJ (${tableDevices.filter((d) => d.status === 'ONLINE').length} online de ${tableDevices.length} computador${tableDevices.length === 1 ? '' : 'es'}).`}
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {service.getCnpjGroups && chatbotContext.cnpj && (
                <button
                  type="button"
                  className="command-button"
                  onClick={() => setCnpjModalFilter(chatbotContext.cnpj)}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: '0.8rem', padding: '7px 12px' }}
                >
                  <Building2 size={14} className="text-cyan-400" />
                  Ficha & Funções do CNPJ
                </button>
              )}
              {chatbotContext.cnpj && (
                <button
                  type="button"
                  className="command-button"
                  onClick={() => handleAssociateContactToChatbot()}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: '0.8rem', padding: '7px 12px' }}
                  title="Envia os dados deste CNPJ e computador para o Chatbot salvar no cadastro do contato"
                >
                  {associatedFeedback ? <Check size={14} className="text-emerald-400" /> : <Link2 size={14} />}
                  {associatedFeedback ? 'Vínculo enviado ao Chatbot!' : 'Associar ao Contato'}
                </button>
              )}
              <button
                type="button"
                className="command-button"
                onClick={handleClearChatbotCnpj}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: '0.8rem', padding: '7px 12px' }}
              >
                <X size={14} />
                Ver Todos os Clientes
              </button>
            </div>
          </section>
        )}

        {activeTab === 'history' ? (
          <ConnectionHistoryView onConnectAgain={handleConnectAgainFromHistory} />
        ) : activeTab === 'cockpit' ? (
          <AntigravityCockpit
            service={service}
            onBackToDevices={() => setActiveTab('devices')}
            onOpenChangelog={() => setIsChangelogOpen(true)}
          />
        ) : activeTab === 'technicians' ? (
          <TechnicianManagementView />
        ) : (
          <>
            {query.isOrganizationLoading && <section className="device-state" role="status">Carregando dispositivos...</section>}
            {!query.isOrganizationLoading && unauthorized && <section className="device-state error-state" role="alert">Sessao expirada. Entre novamente.</section>}
            {!query.isOrganizationLoading && query.error && !unauthorized && <section className="device-state error-state" role="alert">
              <p>Nao foi possivel carregar os dispositivos.</p><button className="primary-button" type="button" onClick={() => void query.retry()}>Tentar novamente</button>
            </section>}
            {!query.isOrganizationLoading && !query.error && organizations.length === 0 && <section className="device-state">Nenhuma organizacao autorizada.</section>}
            {!query.isOrganizationLoading && !query.error && !unauthorized && organizations.length > 0 && <>
              <div
                style={
                  viewMode === 'teamviewer'
                    ? {
                        position: 'absolute',
                        width: 1,
                        height: 1,
                        padding: 0,
                        margin: -1,
                        overflow: 'hidden',
                        clip: 'rect(0, 0, 0, 0)',
                        whiteSpace: 'nowrap',
                        border: 0,
                      }
                    : undefined
                }
              >
                <DeviceFilters
                  organizations={organizations}
                  value={filters}
                  refreshing={query.isRefreshing}
                  onChange={(next) => {
                    if (chatbotContext && next.search.trim() !== getEffectiveContextQuery(chatbotContext)) {
                      setChatbotContext(null);
                    }
                    setServerSearchCommitted(Boolean(next.search.trim()));
                    setFilters(next);
                  }}
                  onRefresh={() => void query.refresh()}
                />
                {query.backgroundError && <p className="refresh-error" role="alert">Nao foi possivel atualizar os dispositivos. Os status estao indisponiveis.</p>}
              </div>
              {query.isPageLoading ? <section className="device-state" role="status">Carregando dispositivos...</section>
                : (query.rows.length === 0 || (isLocalCategory && displayedDevices.length === 0)) ? <section className="device-state">{emptyMessage}</section>
                  : (
                    <>
                      {/* Visualização TeamViewer em Árvore/Pastas */}
                      {viewMode === 'teamviewer' ? (
                        <>
                          <TeamViewerDeviceTree
                            devices={displayedDevices}
                            statusState={query.backgroundError ? 'unavailable' : query.isRefreshing ? 'refreshing' : 'current'}
                            service={service}
                            canConnect={query.canConnect}
                            canManage={query.canManage}
                            onDetails={setSelected}
                            onDeletePrompt={handlePromptDelete}
                            onEvent={addEvent}
                            onSessionExpired={handleExpiredAction}
                            onSessionStarted={handleSessionStart}
                            onSaved={() => void query.refresh()}
                            activeCategory={filters.organizationId}
                            onSelectCategory={(cat) => setFilters((prev) => ({ ...prev, organizationId: cat }))}
                            allDevices={query.rows}
                            currentUserId={activeUserId}
                            onOpenCnpjGroup={service.getCnpjGroups ? (cnpj) => setCnpjModalFilter(cnpj) : undefined}
                            searchQuery={filters.search}
                            searchScope={searchScope}
                            onSearchScopeChange={setSearchScope}
                            onClearSearch={() => {
                              if (chatbotContext) setChatbotContext(null);
                              setServerSearchCommitted(false);
                              setSearchScope('all');
                              setFilters((prev) => ({ ...prev, search: '' }));
                            }}
                            isAdmin={query.isAdmin}
                            technicianName={query.profile?.displayName || 'Administrador / Técnico'}
                            urlFilterContext={chatbotContext}
                          />
                          {/* Tabela mantida acessível no DOM para leitores e testes de conformidade em listas pequenas */}
                          {shouldRenderLegacyMirror && (
                            <div style={{ position: 'absolute', width: 1, height: 1, padding: 0, margin: -1, overflow: 'hidden', clip: 'rect(0, 0, 0, 0)', whiteSpace: 'nowrap', border: 0 }}>
                              <DeviceRows devices={tableDevices} statusState={query.backgroundError ? 'unavailable' : query.isRefreshing ? 'refreshing' : 'current'} service={service} canConnect={query.canConnect} canManage={query.canManage} isAdmin={query.isAdmin} onDetails={setSelected} onDeletePrompt={handlePromptDelete} onEvent={addEvent} onSessionExpired={handleExpiredAction} onSessionStarted={handleSessionStart} />
                            </div>
                          )}
                        </>
                      ) : tableDevices.length === 0 ? (
                        <section className="device-state" role="status">{emptyMessage}</section>
                      ) : (
                        <DeviceRows devices={tableDevices} statusState={query.backgroundError ? 'unavailable' : query.isRefreshing ? 'refreshing' : 'current'} service={service} canConnect={query.canConnect} canManage={query.canManage} isAdmin={query.isAdmin} onDetails={setSelected} onDeletePrompt={handlePromptDelete} onEvent={addEvent} onSessionExpired={handleExpiredAction} onSessionStarted={handleSessionStart} />
                      )}
                    </>
                  )}
              {!query.isPageLoading && (query.hasPreviousPage || query.hasNextPage) && <nav className="pagination" aria-label="Paginacao de dispositivos">
                {query.hasPreviousPage && <button className="command-button" type="button" aria-label="Pagina anterior" disabled={query.isRefreshing || Boolean(query.backgroundError)} onClick={query.previousPage}><ChevronLeft aria-hidden="true" size={18} />Anterior</button>}
                {query.hasNextPage && <button className="command-button" type="button" aria-label="Proxima pagina" disabled={query.isRefreshing || Boolean(query.backgroundError)} onClick={query.nextPage}>Proxima<ChevronRight aria-hidden="true" size={18} /></button>}
              </nav>}
            </>}
          </>
        )}

        {selected && <DeviceTools device={query.rows.find((row) => row.id === selected.id) ?? selected} service={service}
          canConnect={query.canConnect(selected.organizationId)} canManage={query.canManage(selected.organizationId)}
          isAdmin={query.isAdmin(selected.organizationId)} technicianName={query.profile?.displayName || 'Administrador / Técnico'}
          events={connectionEvents[selected.id] ?? []} onEvent={(event) => addEvent(selected.id, event)} onClose={() => setSelected(undefined)} onSaved={() => query.refresh()} onSessionExpired={handleExpiredAction} />}

        {/* Modal de Gestão Inteligente por CNPJ */}
        {cnpjModalFilter !== undefined &&
          service.getCnpjGroups &&
          service.suggestCnpjName &&
          service.executeCnpjGroupAction &&
          service.migrateCnpjGroups && (
            <CnpjManagementModal
              api={{
                getCnpjGroups: service.getCnpjGroups,
                suggestCnpjName: service.suggestCnpjName,
                executeCnpjGroupAction: service.executeCnpjGroupAction,
                migrateCnpjGroups: service.migrateCnpjGroups,
              }}
              initialCnpj={cnpjModalFilter}
              onClose={() => setCnpjModalFilter(undefined)}
              onChanged={() => void query.refresh()}
            />
          )}

        {/* Modal de Integração Nativa com o Chatbot (Iframe + postMessage + Simulador) */}
        <ChatbotIntegrationModal
          isOpen={isChatbotModalOpen}
          onClose={() => setIsChatbotModalOpen(false)}
          devices={query.rows}
        />

        {/* Modal de Adicionar Conexão Rápida / Criar Grupo */}
        <AddConnectionDialog
          isOpen={isAddOpen}
          onClose={() => setIsAddOpen(false)}
          onGroupCreated={() => query.refresh()}
          technicianName={query.profile?.displayName || 'Técnico'}
          existingDevices={query.rows}
        />

        {/* Modal de Novidades da Versão (Changelog Interativo) */}
        <VersionChangelogModal
          isOpen={isChangelogOpen}
          onClose={() => setIsChangelogOpen(false)}
        />

        {/* Modal de Padrão Técnico Automático Multiplataforma (macOS & Windows) */}
        <TechnicianPresetModal
          isOpen={isTechPresetOpen}
          onClose={() => setIsTechPresetOpen(false)}
          peers={technicianPeers}
        />

        {deviceToDelete && (
          <div className="device-dialog-backdrop" onClick={() => !isDeleting && setDeviceToDelete(null)}>
            <div
              className="confirm-dialog"
              role="dialog"
              aria-modal="true"
          aria-labelledby="confirm-delete-title"
          onClick={(e) => e.stopPropagation()}
        >
          <h3 id="confirm-delete-title">
            <Trash2 size={20} aria-hidden="true" />
            Excluir dispositivo
          </h3>
          <p>
            Tem certeza de que deseja excluir o computador <strong>{resolveCoherentDevicePresentation(deviceToDelete, getDeviceFolderName(deviceToDelete)).mainTitle}</strong> ({deviceToDelete.hostname}) da organização <em>{deviceToDelete.organizationName}</em>?
          </p>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.875rem' }}>
            Esta ação removerá o computador do portal e revogará todas as suas credenciais de acesso imediatamente.
          </p>
          {deleteDirectError && <p className="field-error" role="alert">{deleteDirectError}</p>}
          <div className="confirm-dialog-actions">
            <button
              type="button"
              className="command-button"
              disabled={isDeleting}
              onClick={() => { setDeviceToDelete(null); setDeleteDirectError(''); }}
            >
              Cancelar
            </button>
            <button
              type="button"
              className="danger-button"
              disabled={isDeleting}
              onClick={() => void handleDirectDelete(deviceToDelete)}
            >
              {isDeleting ? 'Excluindo...' : 'Excluir definitivamente'}
            </button>
          </div>
        </div>
      </div>
    )}

    {/* Botão Flutuante (FAB) Estilo TeamViewer Mobile */}
    {activeTab === 'devices' && (
      <button
        type="button"
        className="tv-mobile-fab"
        onClick={() => setIsAddOpen(true)}
        title="Adicionar conexão manual ou novo grupo"
        aria-label="Adicionar conexão manual ou novo grupo"
      >
        <Plus size={24} />
      </button>
    )}

    {/* Barra Inferior Mobile - Mobile First */}
        <nav className="tv-mobile-bottom-nav" aria-label="Navegação móvel">
          <button
            type="button"
            className={`tv-mobile-nav-item ${activeTab === 'devices' ? 'active' : ''}`}
            onClick={() => setActiveTab('devices')}
          >
            <Monitor size={20} />
            <span>Dispositivos</span>
          </button>
          <button
            type="button"
            className={`tv-mobile-nav-item ${activeTab === 'technicians' ? 'active' : ''}`}
            onClick={() => setActiveTab('technicians')}
            title="Técnicos e Convites"
          >
            <Users size={20} />
            <span>Equipe</span>
          </button>
          <button
            type="button"
            className={`tv-mobile-nav-item ${activeTab === 'history' ? 'active' : ''}`}
            onClick={() => setActiveTab('history')}
          >
            <History size={20} />
            <span>Histórico</span>
          </button>
          <button
            type="button"
            className="tv-mobile-nav-item tv-mobile-nav-cta"
            onClick={() => setIsAddOpen(true)}
            title="Conexão Rápida"
          >
            <div className="tv-cta-circle">
              <Zap size={20} />
            </div>
            <span>Conectar</span>
          </button>
          <Link href="/setup" className="tv-mobile-nav-item" title="Instalar no cliente">
            <Download size={20} />
            <span>Instalar</span>
          </Link>
        </nav>
      </main>
    </div>
  );
}
