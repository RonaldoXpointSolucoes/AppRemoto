// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DeviceView } from '@appremoto/contracts';
import { describe, expect, it, vi } from 'vitest';

import type { OrganizationView } from '../../lib/api';
import { ApiClientError } from '../../lib/api';
import { DeviceDirectory, type DeviceDirectoryService } from './device-table';
import {
  getRecentConnections,
  getCustomMetadataMap,
  getDeviceFolderMap,
  getFavoriteDeviceIds,
} from './teamviewer-storage';
import { resolveCoherentDevicePresentation } from './teamviewer-device-tree';
import { LoginForm } from '../auth/login-form';

const organizations: OrganizationView[] = [
  { id: 'org-a', name: 'Operacao Norte', slug: 'operacao-norte' },
  { id: 'org-b', name: 'Operacao Sul', slug: 'operacao-sul' },
];

function deriveRustDeskIdFromDeviceId(id: string): string {
  if (id === 'device-1') return '123456789';
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  return String(100000000 + (hash % 899999999));
}

function device(overrides: Partial<DeviceView> = {}): DeviceView {
  const effectiveId = overrides.id ?? 'device-1';
  return {
    id: effectiveId, organizationId: 'org-a', organizationName: 'Operacao Norte',
    deviceUuid: '00000000-0000-4000-8000-000000000001', displayName: 'Recepcao 01',
    hostname: 'RECEPCAO-01', operatingSystem: 'Windows', osVersion: '11 Pro',
    rustdeskId: overrides.rustdeskId ?? deriveRustDeskIdFromDeviceId(effectiveId),
    agentVersion: '1.0.0', rustdeskVersion: '1.4.0',
    lastSeenAt: '2026-09-30T18:00:00.000Z', enabled: true, status: 'ONLINE', ...overrides,
  };
}

function service(overrides: Partial<DeviceDirectoryService> = {}): DeviceDirectoryService {
  return {
    getOrganizations: vi.fn().mockResolvedValue(organizations),
    getDevices: vi.fn().mockResolvedValue({ devices: [device()], nextCursor: null }),
    expireSession: vi.fn().mockResolvedValue(undefined), ...overrides,
  };
}

function renderDirectory(directoryService: DeviceDirectoryService, onSessionExpired = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
  return { ...render(<QueryClientProvider client={queryClient}>
    <DeviceDirectory service={directoryService} onSessionExpired={onSessionExpired} />
  </QueryClientProvider>), queryClient };
}

describe('DeviceDirectory', () => {
  it('offers connection only for current organization permissions and keeps offline devices disabled', async () => {
    renderDirectory(service({
      getMe: vi.fn().mockResolvedValue({ id: 'tech-1', displayName: 'Tech', globalRole: null,
        authorization: [{ organizationId: 'org-a', canView: true, canConnect: true, canManageDevices: false, role: 'technician' }] }),
      connectDevice: vi.fn().mockRejectedValue(new Error('private failure')),
      getDevices: vi.fn().mockResolvedValue({ devices: [device({ status: 'OFFLINE' }), device({ id: 'device-2', organizationId: 'org-b' })], nextCursor: null }),
    }));
    const table = await screen.findByRole('table');
    await waitFor(() => expect(within(table).getAllByRole('button', { name: 'Conectar' })).toHaveLength(1));
    expect(within(table).getByRole('button', { name: 'Conectar' })).toBeDisabled();
  });

  it('sends only the chosen device id and presents safe connection failures', async () => {
    const connectDevice = vi.fn().mockRejectedValue(new Error('private credential provider failure'));
    renderDirectory(service({ connectDevice, getMe: vi.fn().mockResolvedValue({ id: 'tech-1', displayName: 'Tech', globalRole: 'super_admin', authorization: [] }) }));
    const table = await screen.findByRole('table');
    await userEvent.click(await within(table).findByRole('button', { name: 'Conectar' }));
    expect(connectDevice).toHaveBeenCalledWith('device-1', { mode: 'automatic', attemptId: expect.any(String) });
    await waitFor(() => expect(within(table).getByRole('status')).toHaveTextContent('Não foi possível iniciar o acesso.'));
    expect(document.body).not.toHaveTextContent('private credential provider failure');
    expect(document.querySelector('a[href^="rustdesk:"]')).toBeNull();
  });

  it('awaits one remote logout before clearing the session cache and redirecting', async () => {
    let finishLogout!: () => void;
    const expireSession = vi.fn(() => new Promise<void>((resolve) => { finishLogout = resolve; }));
    const onSessionExpired = vi.fn();
    const { queryClient } = renderDirectory(service({ expireSession }), onSessionExpired);
    queryClient.setQueryData(['private-session-state'], { retained: true });
    const logout = await screen.findByRole('button', { name: 'Sair da conta' });

    await userEvent.click(logout);
    await userEvent.click(logout);

    expect(logout).toBeDisabled();
    expect(expireSession).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(['private-session-state'])).toEqual({ retained: true });

    await act(async () => finishLogout());
    await waitFor(() => expect(onSessionExpired).toHaveBeenCalledTimes(1));
    expect(queryClient.getQueryData(['private-session-state'])).toBeUndefined();
  });

  it('keeps the active session and shows a safe accessible error when logout fails', async () => {
    const expireSession = vi.fn().mockRejectedValue(new Error('private Appwrite failure'));
    const onSessionExpired = vi.fn();
    const { queryClient } = renderDirectory(service({ expireSession }), onSessionExpired);
    queryClient.setQueryData(['private-session-state'], { retained: true });

    await userEvent.click(await screen.findByRole('button', { name: 'Sair da conta' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Nao foi possivel sair. Tente novamente.');
    expect(screen.getByRole('button', { name: 'Sair da conta' })).toBeEnabled();
    expect(expireSession).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(['private-session-state'])).toEqual({ retained: true });
    expect(document.body).not.toHaveTextContent('private Appwrite failure');
  });

  it('starts a fresh snapshot without the old cursor when refreshing a filtered second page', async () => {
    const getDevices = vi.fn().mockImplementation(async (query) => ({
      devices: [device({ displayName: query.cursor ? 'Pagina dois antiga' : 'Snapshot novo' })],
      nextCursor: query.cursor ? null : 'snapshot-old-page-2',
    }));
    renderDirectory(service({ getDevices }));
    await userEvent.selectOptions(await screen.findByLabelText('Organizacao'), 'org-b');
    await userEvent.click(await screen.findByRole('button', { name: 'Proxima pagina' }));
    await screen.findAllByText('Pagina dois antiga');
    await userEvent.click(screen.getByRole('button', { name: 'Atualizar dispositivos' }));
    await waitFor(() => expect(getDevices).toHaveBeenLastCalledWith({ organizationId: 'org-b', limit: 25 }));
    expect(await screen.findAllByText('Snapshot novo')).not.toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Pagina anterior' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Organizacao')).toHaveValue('org-b');
  });

  it('polls fresh snapshots through five minutes, masks failures and recovers without overlapping requests', async () => {
    const getDevices = vi.fn().mockResolvedValue({ devices: [device()], nextCursor: 'old-cursor' });
    vi.useFakeTimers();
    try {
      renderDirectory(service({ getDevices }));
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(screen.getAllByText('ONLINE')).not.toHaveLength(0);
      for (let tick = 1; tick <= 10; tick += 1) {
        getDevices.mockResolvedValue({ devices: [device({ status: tick >= 4 ? 'OFFLINE' : 'ONLINE' })], nextCursor: null });
        await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(getDevices).toHaveBeenCalledTimes(tick + 1);
        expect(getDevices).toHaveBeenLastCalledWith({ limit: 25 });
      }
      expect(screen.getAllByText('OFFLINE')).not.toHaveLength(0);
      let rejectSlow!: (reason: Error) => void;
      getDevices.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSlow = reject; }));
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(screen.queryByText('OFFLINE')).not.toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(getDevices).toHaveBeenCalledTimes(12);
      await act(async () => { rejectSlow(new Error('temporary')); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(screen.getAllByText('Indisponivel')).not.toHaveLength(0);
      getDevices.mockResolvedValue({ devices: [device()], nextCursor: null });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(screen.getAllByText('ONLINE')).not.toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it.each(['cached', 'deferred'])('does not let a %s session A 401 expire session B after login', async (kind) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const expired = new ApiClientError({ status: 401, code: 'UNAUTHENTICATED', message: 'expired A' });
    let rejectOld!: (error: Error) => void;
    const oldService = service({ getOrganizations: vi.fn(() => new Promise<OrganizationView[]>((_resolve, reject) => { rejectOld = reject; })) });
    const removed = vi.fn();
    const old = render(<QueryClientProvider client={client}><DeviceDirectory service={oldService} onSessionExpired={removed} /></QueryClientProvider>);
    if (kind === 'cached') {
      await act(async () => rejectOld(expired));
      await waitFor(() => expect(removed).toHaveBeenCalledOnce());
    }
    old.unmount();
    const auth = { createSession: vi.fn().mockResolvedValue(undefined), verifyProfile: vi.fn().mockResolvedValue(undefined), removeSession: vi.fn() };
    const signedIn = vi.fn();
    const login = render(<QueryClientProvider client={client}><LoginForm service={auth} onAuthenticated={signedIn} /></QueryClientProvider>);
    fireEvent.change(screen.getByLabelText('E-mail'), { target: { value: 'b@example.com' } });
    fireEvent.change(screen.getByLabelText('Senha'), { target: { value: 'password-b' } });
    await userEvent.click(screen.getByRole('button', { name: 'Entrar' }));
    await waitFor(() => expect(signedIn).toHaveBeenCalledOnce());
    login.unmount();
    const newService = service({ getDevices: vi.fn().mockResolvedValue({ devices: [device({ displayName: 'Sessao B' })], nextCursor: null }) });
    render(<QueryClientProvider client={client}><DeviceDirectory service={newService} onSessionExpired={vi.fn()} /></QueryClientProvider>);
    if (kind === 'deferred') await act(async () => rejectOld(expired));
    expect(await screen.findAllByText('Sessao B')).not.toHaveLength(0);
    expect(newService.expireSession).not.toHaveBeenCalled();
    expect(oldService.expireSession).toHaveBeenCalledTimes(kind === 'cached' ? 1 : 0);
  });
  it('renders only the safe device projection in the desktop hierarchy', async () => {
    renderDirectory(service());
    const table = await screen.findByRole('table', { name: 'Dispositivos remotos' });
    for (const heading of ['Dispositivo', 'Organizacao', 'Hostname', 'Sistema operacional', 'RustDesk ID', 'Status', 'Ultima atividade']) {
      expect(within(table).getByRole('columnheader', { name: heading })).toBeInTheDocument();
    }
    for (const value of ['Recepcao 01', 'Operacao Norte', 'RECEPCAO-01', 'Windows 11 Pro', '123456789', 'ONLINE']) {
      expect(within(table).getByText(value)).toBeInTheDocument();
    }
    expect(document.body).not.toHaveTextContent(/token|senha|password|192\.168\./i);
  });

  it('preserves the same field hierarchy in the mobile record', async () => {
    renderDirectory(service());
    const record = await screen.findByRole('article', { name: 'Recepcao 01' });
    for (const label of ['Organizacao', 'Hostname', 'Sistema operacional', 'RustDesk ID', 'Status', 'Ultima atividade']) {
      expect(within(record).getByText(label)).toBeInTheDocument();
    }
    expect(within(record).getByText('Operacao Norte')).toBeInTheDocument();
    expect(within(record).getByText('ONLINE')).toBeInTheDocument();
  });

  it('keeps long safe values available without using them as layout dimensions', async () => {
    const longName = 'Unidade operacional com identificador extremamente longo ' + 'X'.repeat(80);
    renderDirectory(service({ getDevices: vi.fn().mockResolvedValue({
      devices: [device({ displayName: longName, hostname: 'HOST-' + 'Y'.repeat(120) })], nextCursor: null,
    }) }));
    const record = await screen.findByRole('article', { name: longName });
    expect(within(record).getByText(longName)).toHaveClass('device-value');
    expect(within(record).getByText('HOST-' + 'Y'.repeat(120))).toHaveClass('device-value');
  });

  it('shows loading before either authorized collection is available', () => {
    renderDirectory(service({ getOrganizations: vi.fn(() => new Promise<OrganizationView[]>(() => undefined)) }));
    expect(screen.getByRole('status')).toHaveTextContent('Carregando dispositivos...');
    expect(screen.queryByText('ONLINE')).not.toBeInTheDocument();
  });

  it('distinguishes no authorized organizations from an organization with no devices', async () => {
    const emptyOrganizations = service({ getOrganizations: vi.fn().mockResolvedValue([]) });
    const { unmount } = renderDirectory(emptyOrganizations);
    expect(await screen.findByText('Nenhuma organizacao autorizada.')).toBeInTheDocument();
    expect(emptyOrganizations.getDevices).not.toHaveBeenCalled();
    unmount();
    const emptyDevices = service({ getDevices: vi.fn().mockResolvedValue({ devices: [], nextCursor: null }) });
    renderDirectory(emptyDevices);
    await userEvent.selectOptions(await screen.findByLabelText('Organizacao'), 'org-a');
    expect(await screen.findByText('Esta organizacao ainda nao possui dispositivos.')).toBeInTheDocument();
  });

  it('shows a specific no-results state for search and status filters', async () => {
    renderDirectory(service({ getDevices: vi.fn().mockResolvedValue({ devices: [], nextCursor: null }) }));
    await screen.findByLabelText('Buscar dispositivos');
    await userEvent.type(screen.getByLabelText('Buscar dispositivos'), 'financeiro');
    await userEvent.click(screen.getByRole('button', { name: 'Buscar' }));
    expect(await screen.findByText('Nenhum dispositivo corresponde aos filtros.')).toBeInTheDocument();
  });

  it('expires an unauthorized session without exposing the server response', async () => {
    const expired = vi.fn();
    renderDirectory(service({ getOrganizations: vi.fn().mockRejectedValue(new ApiClientError({
      code: 'UNAUTHENTICATED', message: 'private upstream detail', status: 401,
    })) }), expired);
    expect(await screen.findByRole('alert')).toHaveTextContent('Sessao expirada. Entre novamente.');
    await waitFor(() => expect(expired).toHaveBeenCalledTimes(1));
    expect(document.body).not.toHaveTextContent('private upstream detail');
  });

  it('offers a recoverable retry and never renders private error details', async () => {
    const getOrganizations = vi.fn()
      .mockRejectedValueOnce(new ApiClientError({ code: 'NETWORK_ERROR', message: 'private network detail', status: 0 }))
      .mockResolvedValueOnce(organizations);
    renderDirectory(service({ getOrganizations }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Nao foi possivel carregar os dispositivos.');
    expect(document.body).not.toHaveTextContent('private network detail');
    await userEvent.click(screen.getByRole('button', { name: 'Tentar novamente' }));
    expect(await screen.findAllByText('Recepcao 01')).not.toHaveLength(0);
  });

  it('does not represent cached online state as current while refresh is pending or after it fails', async () => {
    let failRefresh: ((reason: Error) => void) | undefined;
    const getDevices = vi.fn().mockResolvedValueOnce({ devices: [device()], nextCursor: null })
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { failRefresh = reject; }));
    renderDirectory(service({ getDevices }));
    await screen.findAllByText('ONLINE');
    await userEvent.click(screen.getByRole('button', { name: 'Atualizar dispositivos' }));
    expect(screen.getByRole('button', { name: 'Atualizando dispositivos' })).toBeDisabled();
    expect(screen.queryByText('ONLINE')).not.toBeInTheDocument();
    expect(screen.getAllByText('Atualizando')).not.toHaveLength(0);
    await act(async () => failRefresh?.(new Error('private refresh detail')));
    expect(await screen.findByRole('alert')).toHaveTextContent('Nao foi possivel atualizar os dispositivos.');
    expect(screen.getByLabelText('Organizacao')).toHaveValue('');
    expect(screen.getByLabelText('Status')).toHaveValue('');
    expect(screen.getByLabelText('Buscar dispositivos')).toHaveValue('');
    expect(screen.queryByText('ONLINE')).not.toBeInTheDocument();
    expect(screen.getAllByText('Indisponivel')).not.toHaveLength(0);
    expect(document.body).not.toHaveTextContent('private refresh detail');
  });

  it('shows one keyset page at a time and returns to a known previous cursor', async () => {
    const first = device({ id: 'device-page-1', displayName: 'Pagina um' });
    const second = device({ id: 'device-page-2', displayName: 'Pagina dois' });
    const getDevices = vi.fn().mockImplementation(async (query) => query.cursor
      ? { devices: [second], nextCursor: null }
      : { devices: [first], nextCursor: 'cursor-page-2' });
    renderDirectory(service({ getDevices }));
    await screen.findAllByText('Pagina um');
    await userEvent.click(screen.getByRole('button', { name: 'Proxima pagina' }));
    await waitFor(() => expect(getDevices).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'cursor-page-2' })));
    expect(await screen.findAllByText('Pagina dois')).not.toHaveLength(0);
    expect(screen.queryByText('Pagina um')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Pagina anterior' }));
    expect(await screen.findAllByText('Pagina um')).not.toHaveLength(0);
    expect(screen.queryByText('Pagina dois')).not.toBeInTheDocument();
    expect(getDevices).toHaveBeenLastCalledWith({ limit: 25 });
  });

  it('resets pagination when filters compose and ignores an older page response', async () => {
    let resolveOldPage: ((value: { devices: DeviceView[]; nextCursor: null }) => void) | undefined;
    let resolveFiltered: ((value: { devices: DeviceView[]; nextCursor: null }) => void) | undefined;
    const pageOne = device({ id: 'device-page-1', displayName: 'Pagina antiga um' });
    const pageTwo = device({ id: 'device-page-2', displayName: 'Pagina antiga dois' });
    const filtered = device({ id: 'device-filtered', organizationId: 'org-b', organizationName: 'Operacao Sul', displayName: 'Caixa filtrado', status: 'OFFLINE' });
    const getDevices = vi.fn().mockImplementation((query) => {
      if (query.cursor) return new Promise((resolve) => { resolveOldPage = resolve; });
      if (query.organizationId === 'org-b' && query.status === 'OFFLINE' && query.search === 'caixa 02') {
        return new Promise((resolve) => { resolveFiltered = resolve; });
      }
      if (query.organizationId === 'org-b') return Promise.resolve({ devices: [], nextCursor: null });
      return Promise.resolve({ devices: [pageOne], nextCursor: 'cursor-page-2' });
    });
    renderDirectory(service({ getDevices }));
    await screen.findAllByText('Pagina antiga um');
    await userEvent.click(screen.getByRole('button', { name: 'Proxima pagina' }));
    await waitFor(() => expect(getDevices).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'cursor-page-2' })));
    await userEvent.selectOptions(screen.getByLabelText('Organizacao'), 'org-b');
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'OFFLINE');
    await userEvent.type(screen.getByLabelText('Buscar dispositivos'), 'caixa 02');
    await userEvent.click(screen.getByRole('button', { name: 'Buscar' }));
    await waitFor(() => expect(getDevices).toHaveBeenLastCalledWith({
      organizationId: 'org-b', status: 'OFFLINE', search: 'caixa 02', limit: 25,
    }));
    expect(screen.queryByText('Pagina antiga um')).not.toBeInTheDocument();
    expect(screen.queryByText('Pagina antiga dois')).not.toBeInTheDocument();
    await act(async () => resolveFiltered?.({ devices: [filtered], nextCursor: null }));
    expect(await screen.findAllByText('Caixa filtrado')).not.toHaveLength(0);
    await act(async () => resolveOldPage?.({ devices: [pageTwo], nextCursor: null }));
    expect(screen.getAllByText('Caixa filtrado')).not.toHaveLength(0);
    expect(screen.queryByText('Pagina antiga dois')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Organizacao')).toHaveValue('org-b');
    expect(screen.getByLabelText('Status')).toHaveValue('OFFLINE');
    expect(screen.getByLabelText('Buscar dispositivos')).toHaveValue('caixa 02');
    expect(screen.queryByRole('button', { name: 'Pagina anterior' })).not.toBeInTheDocument();
  });

  it('opens the release notes modal when clicking the version number button', async () => {
    renderDirectory(service());
    await screen.findAllByText('Recepcao 01');
    const versionButtons = screen.getAllByRole('button', { name: /Ver novidades da versão v\d+\.\d+\.\d+/i });
    expect(versionButtons.length).toBeGreaterThan(0);
    await userEvent.click(versionButtons[0]);
    const dialog = await screen.findByRole('dialog', { name: /Novidades da Plataforma/i });
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByText('Gestão Inteligente de Computadores por CNPJ, Nomenclatura Sequencial & Renomeação Real do Windows (EXE v1.3.0)')).toBeInTheDocument();
    expect(within(dialog).getByText('Integração Nativa C:\\DataDivas\\config.ini no Instalador EXE v1.2.8 & Ficha Cadastral no Painel')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Entendi, voltar ao painel' }));
    expect(screen.queryByRole('dialog', { name: /Novidades da Plataforma/i })).not.toBeInTheDocument();
  });

  it('concatenates the coherent anchor brand from nomeFantasia and razaoSocial with the machine name (e.g. PANAMBY - SERVIDOR)', () => {
    const panamby = device({
      displayName: 'Servidor',
      hostname: 'SERVIDOR',
      organizationName: 'BBQ PANAMBY BAR E RESTAURANTE LTDA',
      datadivas: {
        nomeFantasia: 'PENOSA E RABICO PANAMBY',
        razaoSocial: 'BBQ PANAMBY BAR E RESTAURANTE LTDA',
        funcao: 'SERVIDOR',
      },
    });
    const result = resolveCoherentDevicePresentation(panamby, 'Clientes');
    expect(result.mainTitle).toBe('PANAMBY - SERVIDOR');
    expect(result.anchorBrand).toBe('PANAMBY');
    expect(result.subtitlePrimary).toBe('Penosa e Rabico Panamby');
    expect(result.roleIncludedInTitle).toBe(true);

    const sistemaDemo = device({
      displayName: 'CAIXA-01',
      hostname: 'DESKTOP-3U5D0O2',
      organizationName: 'SISTEMA DEMO',
      datadivas: {
        nomeFantasia: 'SISTEMA DEMONSTRAÇÃO',
        razaoSocial: 'SISTEMA DEMO',
        funcao: 'CAIXA',
      },
    });
    const demoResult = resolveCoherentDevicePresentation(sistemaDemo, 'Clientes');
    expect(demoResult.mainTitle).toBe('SISTEMA DEMO - CAIXA-01');
    expect(demoResult.subtitlePrimary).toBe('Sistema Demonstração');

    const marcosXpoint = device({
      displayName: 'Marcos X-Point',
      hostname: 'PC-MARCOS',
      organizationName: 'Geral / Triagem',
      datadivas: {
        nomeFantasia: 'SISTEMA DEMONSTRAÇÃO',
        razaoSocial: 'JOAO MARCOS',
        nomeMaq: 'PC-MARCOS',
        ipMaq: '192.168.0.125',
      },
    });
    const marcosResult = resolveCoherentDevicePresentation(marcosXpoint, 'Geral / Triagem');
    expect(marcosResult.mainTitle).toBe('Marcos X-Point');
  });

  it('persists and restores chosen filters separately for each authenticated user when returning to the application', async () => {
    localStorage.clear();
    try {
      const ronaldoService = service({
        getMe: vi.fn().mockResolvedValue({
          id: 'user-ronaldo',
          displayName: 'Ronaldo',
          globalRole: 'super_admin',
          authorization: [],
        }),
      });

      const firstSession = renderDirectory(ronaldoService);
      await screen.findAllByText('Recepcao 01');
      await waitFor(() => expect(ronaldoService.getMe).toHaveBeenCalled());

      // Ronaldo digita um termo no filtro de busca e seleciona organização/status antes de fechar o sistema
      const quickInput = screen.getByLabelText('Pesquisar e conectar dispositivo');
      fireEvent.change(quickInput, { target: { value: 'burguer' } });
      expect(quickInput).toHaveValue('burguer');
      await userEvent.selectOptions(screen.getByLabelText('Organizacao'), 'org-b');
      await userEvent.selectOptions(screen.getByLabelText('Status'), 'ONLINE');
      expect(screen.getByLabelText('Organizacao')).toHaveValue('org-b');
      expect(screen.getByLabelText('Status')).toHaveValue('ONLINE');
      firstSession.unmount();

      // Outro usuário (Arthur) entra na aplicação e vê seus próprios filtros padrão
      const arthurService = service({
        getMe: vi.fn().mockResolvedValue({
          id: 'user-arthur',
          displayName: 'Arthur',
          globalRole: 'super_admin',
          authorization: [],
        }),
      });
      const secondSession = renderDirectory(arthurService);
      await screen.findAllByText('Recepcao 01');
      await waitFor(() => expect(screen.getByLabelText('Organizacao')).toHaveValue(''));
      expect(screen.getByLabelText('Status')).toHaveValue('');
      expect(screen.getByLabelText('Pesquisar e conectar dispositivo')).toHaveValue('');
      await userEvent.selectOptions(screen.getByLabelText('Organizacao'), 'org-a');
      secondSession.unmount();

      // Ronaldo volta para a aplicação: o filtro de busca vem 100% limpo ao reabrir o sistema
      const returnSession = renderDirectory(ronaldoService);
      await screen.findAllByText('Recepcao 01');
      await waitFor(() => expect(screen.getByLabelText('Organizacao')).toHaveValue('org-b'));
      expect(screen.getByLabelText('Status')).toHaveValue('ONLINE');
      expect(screen.getByLabelText('Pesquisar e conectar dispositivo')).toHaveValue('');
      returnSession.unmount();
    } finally {
      localStorage.clear();
    }
  });

  it('locks background scroll when the edit device modal opens and only closes via explicit close buttons (never on backdrop click)', async () => {
    renderDirectory(
      service({
        getMe: vi.fn().mockResolvedValue({
          id: 'tech-admin',
          displayName: 'Admin',
          globalRole: 'super_admin',
          authorization: [],
        }),
      })
    );

    await screen.findAllByText('Recepcao 01');
    const editButtons = screen.getAllByTitle('Editar nome, pasta e observações');
    expect(editButtons.length).toBeGreaterThan(0);

    await userEvent.click(editButtons[0]);

    const dialog = await screen.findByRole('dialog', { name: /Editar Computador/i });
    expect(dialog).toBeInTheDocument();
    expect(document.body.style.overflow).toBe('hidden');

    // Clicar fora do card (no backdrop) NÃO deve fechar o modal
    const backdrop = dialog.parentElement as HTMLElement;
    expect(backdrop).toHaveClass('tv-edit-modal-backdrop');
    fireEvent.click(backdrop);
    expect(screen.getByRole('dialog', { name: /Editar Computador/i })).toBeInTheDocument();

    // Só deve fechar ao clicar explicitamente no botão Fechar
    const closeBtn = within(dialog).getByRole('button', { name: 'Fechar' });
    await userEvent.click(closeBtn);
    expect(screen.queryByRole('dialog', { name: /Editar Computador/i })).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe('');
  });

  it('keeps IP Local and IP Público badges inside Ver detalhes to keep the main row clean', async () => {
    renderDirectory(
      service({
        getDevices: vi.fn().mockResolvedValue({
          devices: [
            device({
              id: 'dev-both',
              displayName: 'GABRIEL-X-POINT',
              osVersion: '24H2 (Build 26100) · IP 192.168.0.240',
              publicIp: '179.199.142.157',
            }),
            device({
              id: 'dev-none',
              displayName: 'MARCENARIA',
              osVersion: '10.0.19045',
            }),
          ],
          nextCursor: null,
        }),
      })
    );

    await screen.findAllByText('GABRIEL-X-POINT');
    // Ocultos na linha principal recolhida
    expect(screen.queryByText('IP Local: 192.168.0.240')).not.toBeInTheDocument();
    expect(screen.queryByText('IP Público: 179.199.142.157')).not.toBeInTheDocument();

    // Exibidos ao expandir "Ver detalhes"
    const detailButtons = screen.getAllByRole('button', { name: /Ver detalhes de/i });
    for (const btn of detailButtons) {
      await userEvent.click(btn);
    }

    expect((await screen.findAllByText('IP Local: 192.168.0.240')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('IP Público: 179.199.142.157').length).toBeGreaterThan(0);
    expect(screen.getAllByText('IP Local: N/D').length).toBeGreaterThan(0);
    expect(screen.getAllByText('IP Público: N/D').length).toBeGreaterThan(0);
  });

  it('starts and documents an active remote session automatically in background without showing a manual popup', async () => {
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      const connectDevice = vi.fn().mockImplementation(async (_id, opts) => ({
        launchUri: 'rustdesk://connect/123456789@179.199.142.157:21116?key=public%2Bkey&password=ephemeral-secret',
        attemptId: opts.attemptId,
        mode: opts.mode,
      }));
      renderDirectory(
        service({
          connectDevice,
          getMe: vi.fn().mockResolvedValue({
            id: 'tech-1',
            displayName: 'Ronaldo',
            globalRole: 'super_admin',
            authorization: [],
          }),
        })
      );

      const table = await screen.findByRole('table');
      await userEvent.click(await within(table).findByRole('button', { name: 'Conectar' }));

      await waitFor(() => expect(connectDevice).toHaveBeenCalledTimes(1));

      // Não exibe tela/modal flutuante de documentação manual
      expect(
        screen.queryByRole('button', { name: 'Encerrar e salvar telemetria automaticamente' })
      ).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Documentar/i })).not.toBeInTheDocument();

      // A documentação já foi registrada 100% automaticamente em background
      const recents = getRecentConnections();
      expect(recents).toHaveLength(1);
      expect(recents[0].displayName).toBe('Recepcao 01');
      expect(recents[0].resolutionStatus).toBe('resolved');
      expect(recents[0].protocolNumber).toMatch(/^XP-\d{8}-\d{4}$/);
      expect(recents[0].executedActions?.length).toBeGreaterThan(0);
    } finally {
      clickSpy.mockRestore();
      localStorage.clear();
    }
  });

  it('documents 3 simultaneous active sessions automatically in background without requiring manual clicks', async () => {
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    try {
      const threeDevices = [
        device({ id: 'dev-1', displayName: 'Burguer Plus Servidor', hostname: 'SRV-01', rustdeskId: '111222333' }),
        device({ id: 'dev-2', displayName: 'Burguer Plus Caixa 01', hostname: 'CX-01', rustdeskId: '444555666' }),
        device({ id: 'dev-3', displayName: 'Burguer Plus Totem Balcão', hostname: 'TOTEM-01', rustdeskId: '1987892321' }),
      ];
      const connectDevice = vi.fn().mockImplementation(async (_id, opts) => ({
        launchUri: 'rustdesk://connect/1987892321@179.199.142.157:21116?key=public%2Bkey&password=ephemeral-secret',
        attemptId: opts.attemptId,
        mode: opts.mode,
      }));
      renderDirectory(
        service({
          getDevices: vi.fn().mockResolvedValue({ devices: threeDevices, nextCursor: null }),
          connectDevice,
          getMe: vi.fn().mockResolvedValue({
            id: 'tech-1',
            displayName: 'Ronaldo',
            globalRole: 'super_admin',
            authorization: [],
          }),
        })
      );

      const table = await screen.findByRole('table');
      const connectButtons = await within(table).findAllByRole('button', { name: 'Conectar' });
      expect(connectButtons).toHaveLength(3);

      // Conecta nas 3 máquinas seguidas
      await userEvent.click(connectButtons[0]);
      await userEvent.click(connectButtons[1]);
      await userEvent.click(connectButtons[2]);

      await waitFor(() => expect(connectDevice).toHaveBeenCalledTimes(3));

      // Nenhum popup de documentação manual apareceu
      expect(screen.queryByRole('button', { name: /Documentar/i })).not.toBeInTheDocument();

      // Todas as 3 máquinas foram documentadas automaticamente no histórico
      const recents = getRecentConnections();
      expect(recents).toHaveLength(3);
      expect(recents.map((r) => r.deviceId)).toEqual(['dev-3', 'dev-2', 'dev-1']);
      for (const entry of recents) {
        expect(entry.resolutionStatus).toBe('resolved');
        expect(entry.protocolNumber).toMatch(/^XP-\d{8}-\d{4}$/);
        expect(entry.timelineEvents?.length).toBeGreaterThanOrEqual(3);
      }
    } finally {
      clickSpy.mockRestore();
      localStorage.clear();
    }
  });

  it('filters devices instantaneously in memory by name, IP, razao social, multi-term AND, and comma OR without triggering blocking server refetches', async () => {
    const getDevices = vi.fn().mockResolvedValue({
      devices: [
        device({
          id: 'dev-tbk',
          displayName: 'TBK (Servidor)',
          hostname: 'TBK-SRV',
          osVersion: '10.0.19045 · IP 192.168.7.130',
          publicIp: '177.55.10.20',
          datadivas: {
            nomeFantasia: 'TBK LANCHES',
            razaoSocial: 'ACAI E CIA COMERCIO DE ALIMENTOS LTDA',
            ipMaq: '192.168.7.130',
          },
        }),
        device({
          id: 'dev-marcos',
          displayName: 'Marcos X-Point',
          hostname: 'PC-MARCOS',
          osVersion: '10.0.22631 · IP 192.168.0.125',
          publicIp: '200.100.50.25',
          datadivas: {
            nomeFantasia: 'SISTEMA DEMONSTRAÇÃO',
            razaoSocial: 'JOÃO MARCOS SOLUÇÕES LTDA',
            ipMaq: '192.168.0.125',
          },
        }),
      ],
      nextCursor: null,
    });

    renderDirectory(service({ getDevices }));
    await screen.findAllByText('TBK (Servidor)');
    expect(getDevices).toHaveBeenCalledTimes(1);

    const quickInput = screen.getByLabelText('Pesquisar e conectar dispositivo');

    // 1. Filtra por IP Local extraído do osVersion
    fireEvent.change(quickInput, { target: { value: '192.168.7.130' } });
    expect(screen.getAllByText('TBK (Servidor)').length).toBeGreaterThan(0);
    expect(screen.queryByText('Marcos X-Point')).not.toBeInTheDocument();
    // Nenhum refetch de servidor bloqueante disparado ao digitar!
    expect(getDevices).toHaveBeenCalledTimes(1);

    // 2. Filtra por Razão Social sem acento e múltiplos termos (AND)
    fireEvent.change(quickInput, { target: { value: 'acai servidor' } });
    expect(screen.getAllByText('TBK (Servidor)').length).toBeGreaterThan(0);
    expect(screen.queryByText('Marcos X-Point')).not.toBeInTheDocument();

    // 3. Filtra múltiplos alvos separados por vírgula (OR: IP de um + Razão do outro)
    fireEvent.change(quickInput, { target: { value: '192.168.7.130, joao marcos' } });
    expect(screen.getAllByText('TBK (Servidor)').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Marcos X-Point').length).toBeGreaterThan(0);
    expect(getDevices).toHaveBeenCalledTimes(1);
  });

  it('ranks devices whose Name starts with or contains the search filter first, before secondary matches in razaoSocial', async () => {
    const getDevices = vi.fn().mockResolvedValue({
      devices: [
        device({
          id: 'dev-caktus',
          createdAt: '2026-10-22T15:00:00.000Z',
          displayName: 'CAKTUS - SERVIDOR',
          hostname: 'SERVIDOR',
          organizationName: 'Caktus Restaurante',
          status: 'ONLINE',
          datadivas: {
            nomeFantasia: 'Caktus Restaurante',
            razaoSocial: 'CAKTUS RESTAURANTE E HAMBURGUERIA LTDA',
          },
        }),
        device({
          id: 'dev-server-note',
          createdAt: '2026-10-22T14:00:00.000Z',
          displayName: 'SERVER-NOTE HOME',
          hostname: 'ServerNoteHome',
          organizationName: 'Burguer Plus Hamburgueria LTDA',
          status: 'ONLINE',
          datadivas: {
            razaoSocial: 'Burguer Plus Hamburgueria LTDA',
            funcao: 'CAIXA',
          },
        }),
        device({
          id: 'dev-burguer-srv',
          createdAt: '2026-10-20T10:00:00.000Z',
          displayName: 'BURGUER PLUS - SERVIDOR',
          hostname: 'SERVER',
          organizationName: 'Burguer Plus Hamburgueria LTDA',
          status: 'ONLINE',
          datadivas: {
            razaoSocial: 'Burguer Plus Hamburgueria LTDA',
          },
        }),
        device({
          id: 'dev-totem-parede',
          createdAt: '2026-10-19T10:00:00.000Z',
          displayName: 'Burguer Plus Totem Parede',
          hostname: 'DESKTOP-3UEJ5RT',
          organizationName: 'X-Point Soluções',
          status: 'ONLINE',
        }),
        device({
          id: 'dev-totem-balcao',
          createdAt: '2026-10-18T10:00:00.000Z',
          displayName: 'Burguer Plus Totem Balcão',
          hostname: 'DESKTOP-S7VUVBE',
          organizationName: 'X-Point Soluções',
          status: 'ONLINE',
        }),
        device({
          id: 'dev-edilza',
          createdAt: '2026-10-21T10:00:00.000Z',
          displayName: 'EDILZA',
          hostname: 'EDILZA-PC',
          organizationName: 'Burguer Plus Hamburgueria LTDA',
          status: 'OFFLINE',
          lastSeenAt: '2026-09-01T00:00:00.000Z',
          datadivas: {
            razaoSocial: 'Burguer Plus Hamburgueria LTDA',
            funcao: 'CAIXA',
          },
        }),
        device({
          id: 'dev-campeao',
          createdAt: '2026-10-15T10:00:00.000Z',
          displayName: 'HAMBURGUER CAMPEÃO - SERVIDOR',
          hostname: 'SERVIDOR',
          organizationName: 'Vieiras Restaurante Pizzaria e Hamburgueria',
          status: 'OFFLINE',
          lastSeenAt: '2026-09-01T00:00:00.000Z',
        }),
      ],
      nextCursor: null,
    });

    renderDirectory(service({ getDevices }));
    await screen.findAllByText('BURGUER PLUS - SERVIDOR');

    const quickInput = screen.getByLabelText('Pesquisar e conectar dispositivo');
    fireEvent.change(quickInput, { target: { value: 'burguer' } });

    const renderedTitles = Array.from(document.querySelectorAll('.tv-display-name')).map((el) =>
      el.textContent?.trim()
    );

    expect(renderedTitles.slice(0, 3)).toEqual([
      'BURGUER PLUS - SERVIDOR',
      'Burguer Plus Totem Parede',
      'Burguer Plus Totem Balcão',
    ]);
    expect(renderedTitles[3]).toBe('HAMBURGUER CAMPEÃO - SERVIDOR');
    expect(renderedTitles.indexOf('BURGUER PLUS - SERVIDOR')).toBeLessThan(
      renderedTitles.indexOf('SERVER-NOTE HOME')
    );
    expect(renderedTitles.indexOf('SERVER-NOTE HOME')).toBeLessThan(
      renderedTitles.indexOf('CAKTUS - SERVIDOR')
    );
  });

  it('maintains referential stability on storage getters and omits redundant offscreen DOM mirrors for large fleets (> 15 devices)', async () => {
    localStorage.clear();
    expect(getCustomMetadataMap()).toBe(getCustomMetadataMap());
    expect(getRecentConnections()).toBe(getRecentConnections());
    expect(getDeviceFolderMap()).toBe(getDeviceFolderMap());
    expect(getFavoriteDeviceIds()).toBe(getFavoriteDeviceIds());

    const largeFleet = Array.from({ length: 20 }, (_, i) =>
      device({
        id: `dev-fleet-${i + 1}`,
        displayName: i === 14 ? 'MARCENARIA - SERVIDOR' : `Estacao Operacional ${i + 1}`,
        hostname: `HOST-${i + 1}`,
        rustdeskId: String(400000000 + i),
        status: 'ONLINE',
      })
    );

    renderDirectory(
      service({
        getDevices: vi.fn().mockResolvedValue({ devices: largeFleet, nextCursor: null }),
      })
    );

    await screen.findByText('MARCENARIA - SERVIDOR');
    // Com 20 máquinas em modo Pastas (teamviewer), a tabela espelho oculta não é montada no DOM, economizando memória do Chrome
    expect(document.querySelector('table.device-table')).toBeNull();

    // O filtro rápido no topo responde instantaneamente em memória
    const quickInput = screen.getByLabelText('Pesquisar e conectar dispositivo');
    fireEvent.change(quickInput, { target: { value: 'marcenaria' } });
    const renderedTitles = Array.from(document.querySelectorAll('.tv-display-name')).map((el) =>
      el.textContent?.trim()
    );
    expect(renderedTitles).toEqual(['MARCENARIA - SERVIDOR']);
  });

  it('filters automatically by CNPJ (priority 1) over divergent nome in URL, blocks fallback to nome when CNPJ is not found, and supports nome-only URL filter', async () => {
    const originalUrl = window.location.href;
    const fleet = [
      device({
        id: 'dev-cnpj-real',
        displayName: 'PADARIA CENTRAL - SERVIDOR',
        hostname: 'SRV-PADARIA',
        organizationName: 'Padaria Central LTDA',
        rustdeskId: '111222333',
        status: 'ONLINE',
        datadivas: {
          cnpj: '12.345.678/0001-90',
          razaoSocial: 'Padaria Central LTDA',
          nomeFantasia: 'Padaria Central',
          funcao: 'SERVIDOR',
        },
      }),
      device({
        id: 'dev-cliente-xyz',
        displayName: 'CLIENTE XYZ - CAIXA 01',
        hostname: 'CAIXA-XYZ',
        organizationName: 'Cliente XYZ Comercio',
        rustdeskId: '444555666',
        status: 'ONLINE',
        datadivas: {
          cnpj: '98.765.432/0001-10',
          razaoSocial: 'Cliente XYZ Comercio LTDA',
          nomeFantasia: 'Cliente XYZ',
          funcao: 'CAIXA',
        },
      }),
    ];

    try {
      // 1. Ambos nome e CNPJ na URL (?nome=ClienteXYZ&cnpj=12345678000190): CNPJ prevalece mesmo com nome divergente
      window.history.replaceState({}, '', '/maquinas?nome=ClienteXYZ&cnpj=12345678000190');
      const firstRender = renderDirectory(
        service({ getDevices: vi.fn().mockResolvedValue({ devices: fleet, nextCursor: null }) })
      );

      await screen.findAllByText('CENTRAL - SERVIDOR');
      const titlesWithBoth = Array.from(document.querySelectorAll('.tv-display-name')).map((el) =>
        el.textContent?.trim()
      );
      expect(titlesWithBoth).toEqual(['CENTRAL - SERVIDOR']);
      firstRender.unmount();

      // 2. CNPJ não encontrado (?nome=ClienteXYZ&cnpj=55555555000155): exibe mensagem de CNPJ não localizado sem buscar pelo nome
      window.history.replaceState({}, '', '/maquinas?nome=ClienteXYZ&cnpj=55555555000155');
      const secondRender = renderDirectory(
        service({ getDevices: vi.fn().mockResolvedValue({ devices: fleet, nextCursor: null }) })
      );

      const notFoundMessages = await screen.findAllByText(
        /Nenhum cliente foi localizado para o CNPJ informado \(55\.555\.555\/0001-55\)\./i
      );
      expect(notFoundMessages.length).toBeGreaterThan(0);
      expect(document.querySelectorAll('.tv-display-name')).toHaveLength(0);

      // Permite limpar o filtro manualmente após o carregamento
      await userEvent.click(screen.getByRole('button', { name: 'Ver Todos os Clientes' }));
      await waitFor(() =>
        expect(document.querySelectorAll('.tv-display-name')).toHaveLength(2)
      );
      secondRender.unmount();

      // 3. Apenas nome na URL (?nome=ClienteXYZ): utiliza o nome como prioridade secundária
      window.history.replaceState({}, '', '/maquinas?nome=ClienteXYZ');
      const thirdRender = renderDirectory(
        service({ getDevices: vi.fn().mockResolvedValue({ devices: fleet, nextCursor: null }) })
      );

      await screen.findAllByText('CLIENTE XYZ - CAIXA 01');
      const titlesWithNameOnly = Array.from(document.querySelectorAll('.tv-display-name')).map(
        (el) => el.textContent?.trim()
      );
      expect(titlesWithNameOnly).toEqual(['CLIENTE XYZ - CAIXA 01']);
      thirdRender.unmount();
    } finally {
      window.history.replaceState({}, '', originalUrl);
    }
  });

  it('deduplicates multiple registrations with the same RustDesk ID (e.g. 372313956) into a single consolidated row', async () => {
    const duplicateFleet = [
      device({
        id: 'dup-marcos-1',
        displayName: 'MARCOS - PC',
        hostname: 'PC-MarcosCalixto',
        rustdeskId: '372313956',
        operatingSystem: 'Windows 10 Pro',
        status: 'ONLINE',
        notes: '[pasta:X-Point Soluções]',
        lastSeenAt: '2026-10-20T10:00:00.000Z',
      }),
      device({
        id: 'dup-marcos-2',
        displayName: 'Marcos X-Point',
        hostname: 'PC-MARCOS',
        organizationName: 'Joao Marcos',
        rustdeskId: '372 313 956',
        operatingSystem: 'Windows 10 Pro',
        status: 'ONLINE',
        lastSeenAt: '2026-10-21T10:00:00.000Z',
        datadivas: {
          funcao: 'CAIXA',
          nomeFantasia: 'X-Point Soluções',
        },
      }),
      device({
        id: 'dup-marcos-3',
        displayName: 'MARCOS-X-POINT',
        customDisplayName: true,
        hostname: 'MARCOS-X-POINT',
        organizationName: 'Joao Marcos',
        rustdeskId: '372313956',
        operatingSystem: 'Windows 10 Pro',
        status: 'ONLINE',
        notes: '[pasta:X-Point Soluções]',
        lastSeenAt: '2026-10-22T10:00:00.000Z',
        datadivas: {
          funcao: 'CAIXA',
        },
      }),
    ];

    renderDirectory(
      service({ getDevices: vi.fn().mockResolvedValue({ devices: duplicateFleet, nextCursor: null }) })
    );

    const searchInput = await screen.findByLabelText('Pesquisar e conectar dispositivo');
    fireEvent.change(searchInput, { target: { value: '372313956' } });

    await screen.findAllByText('372 313 956');
    const renderedTitles = Array.from(document.querySelectorAll('.tv-display-name')).map((el) =>
      el.textContent?.trim()
    );
    expect(renderedTitles).toHaveLength(1);
    expect(document.querySelectorAll('.tv-id-text')).toHaveLength(1);
    expect(screen.getAllByText(/Joao Marcos/i).length).toBeGreaterThan(0);
  });

  it('shows warning status Sem RustDesk instead of pure green Online when agent is online but rustdeskOnline is false', async () => {
    renderDirectory(
      service({
        getDevices: vi.fn().mockResolvedValue({
          devices: [
            device({
              id: 'dev-luilson',
              displayName: 'LUILSON',
              hostname: 'MarketingEditor',
              rustdeskId: '108757888',
              status: 'ONLINE',
              rustdeskOnline: false,
            }),
          ],
          nextCursor: null,
        }),
      }),
    );

    await screen.findAllByText('LUILSON');
    expect(screen.getByText('Sem RustDesk')).toBeInTheDocument();
  });

  it('displays BURGUER PLUS - SERVIDOR in Tabela mode and keeps branded name over generic SERVIDOR duplicates even with [nome_editado:1]', async () => {
    renderDirectory(
      service({
        getDevices: vi.fn().mockResolvedValue({
          devices: [
            device({
              id: 'burguer-branded',
              createdAt: '2026-10-18T16:22:28.000Z',
              lastSeenAt: '2026-10-29T01:50:12.000Z',
              displayName: 'BURGUER PLUS - SERVIDOR',
              customDisplayName: true,
              hostname: 'SERVER',
              organizationName: 'BURGUER PLUS HAMBURGUERIA LTDA',
              rustdeskId: '124728515',
              status: 'OFFLINE',
              datadivas: {
                nomeFantasia: 'BURGUER PLUS',
                razaoSocial: 'BURGUER PLUS HAMBURGUERIA LTDA',
                funcao: 'SERVIDOR',
              },
            }),
            device({
              id: 'burguer-generic-online',
              createdAt: '2026-12-10T09:00:00.000Z',
              lastSeenAt: '2026-12-10T12:00:00.000Z',
              displayName: 'SERVIDOR',
              customDisplayName: true,
              hostname: 'SERVER',
              organizationName: 'BURGUER PLUS HAMBURGUERIA LTDA',
              rustdeskId: '124728515',
              status: 'ONLINE',
              notes: '[nome_editado:1]',
            }),
            device({
              id: 'other-generic-server',
              displayName: 'SERVIDOR',
              customDisplayName: true,
              hostname: 'SERVER',
              organizationName: 'OUTRA EMPRESA LTDA',
              rustdeskId: '998877665',
              status: 'ONLINE',
              notes: '[nome_editado:1]',
              datadivas: {
                nomeFantasia: 'OUTRA EMPRESA',
                razaoSocial: 'OUTRA EMPRESA LTDA',
                funcao: 'SERVIDOR',
              },
            }),
          ],
          nextCursor: null,
        }),
      }),
    );

    const tabelaBtn = await screen.findByRole('button', { name: /Tabela/i });
    await userEvent.click(tabelaBtn);

    const table = await screen.findByRole('table', { name: 'Dispositivos remotos' });
    await waitFor(() => {
      expect(within(table).getByText('BURGUER PLUS - SERVIDOR')).toBeInTheDocument();
      expect(within(table).getByText('OUTRA EMPRESA - SERVIDOR')).toBeInTheDocument();
    });
    expect(within(table).queryByText(/^SERVIDOR$/i)).not.toBeInTheDocument();
    expect(within(table).getAllByText('124728515')).toHaveLength(1);
    expect(within(table).getAllByText('ONLINE').length).toBeGreaterThanOrEqual(2);
  });
});




