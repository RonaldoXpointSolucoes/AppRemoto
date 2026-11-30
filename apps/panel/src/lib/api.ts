import { ApiErrorSchema, DeviceViewSchema, type DeviceListQuery, type DeviceView } from '@appremoto/contracts';
import { CreateEnrollmentTokenResponseSchema, EnrollmentStatusResponseSchema, ConnectDeviceLaunchResponseSchema, DeviceDetailsResponseSchema, UpdateDeviceResponseSchema, DeleteDeviceResponseSchema, ConnectionHistoryResponseSchema, RecordConnectionEventResponseSchema, type ConnectionMode, type ConnectionEventInput } from '@appremoto/contracts';
import { GenericInstallerListResponseSchema, CreateGenericInstallerResponseSchema, GenericInstallerPackageResponseSchema, RevokeGenericInstallerResponseSchema } from '@appremoto/contracts';
import { CnpjGroupsListResponseSchema, SuggestNameResponseSchema, CnpjCompanyGroupViewSchema, CnpjMigrationResponseSchema, type SuggestNameRequest, type AdminCnpjNamingActionRequest, type CnpjMigrationRequest } from '@appremoto/contracts';
import { AppwriteException } from 'appwrite';
import { z, type ZodType } from 'zod';

export interface OrganizationView {
  id: string;
  name: string;
  slug: string;
}

export interface OrganizationAuthorization {
  organizationId: string;
  role: string;
  canView: boolean;
  canConnect: boolean;
  canManageDevices: boolean;
}

export interface TechnicianView {
  id: string;
  displayName: string;
  globalRole: string | null;
  authorization: OrganizationAuthorization[];
}

export interface DevicePage {
  devices: DeviceView[];
  nextCursor: string | null;
}

const OrganizationViewSchema = z.object({
  id: z.string().min(1).max(36),
  name: z.string().min(1).max(128),
  slug: z.string().min(1).max(128),
}).strip();

const OrganizationAuthorizationSchema = z.object({
  organizationId: z.string().min(1).max(36),
  role: z.string().min(1).max(64),
  canView: z.boolean(),
  canConnect: z.boolean(),
  canManageDevices: z.boolean(),
}).strip();

const TechnicianViewSchema = z.object({
  id: z.string().min(1).max(36),
  displayName: z.string().min(1).max(128),
  globalRole: z.string().min(1).max(64).nullable(),
  authorization: z.array(OrganizationAuthorizationSchema),
}).strip();

const OrganizationsResponseSchema = z.object({
  organizations: z.array(OrganizationViewSchema),
}).strip();

const DevicePageSchema = z.object({
  devices: z.array(DeviceViewSchema),
  nextCursor: z.string().min(1).max(1024).nullable(),
}).strip();

const DiagnosticsTelemetryResponseSchema = z.object({
  timestamp: z.string(),
  version: z.string(),
  selfHealing: z.object({
    status: z.enum(['active', 'degraded']),
    autoHealedEventsCount: z.number(),
    orphanGuardsPurged: z.number(),
    cacheEvictionsCount: z.number(),
    dbFallbackActivations: z.number(),
    devicesHealedCount: z.number(),
    lastSelfHealAt: z.string().nullable(),
  }).strip(),
  api: z.object({
    status: z.enum(['online', 'degraded', 'offline']),
    uptimeSeconds: z.number(),
    heapUsedMb: z.number(),
    heapTotalMb: z.number(),
    rssMb: z.number(),
    heartbeatRatePerMinute: z.number(),
    recentHeartbeatsSuccess: z.number(),
    recentHeartbeatsFailed: z.number(),
    avgHeartbeatLatencyMs: z.number(),
    cacheStats: z.object({
      deviceSnapshots: z.number(),
      tokenSnapshots: z.number(),
      jwtEntries: z.number(),
      hbbsPeers: z.number(),
      activeGuards: z.number(),
    }).strip(),
  }).strip(),
  rustdesk: z.object({
    status: z.enum(['online', 'degraded', 'offline']),
    host: z.string(),
    hbbsPort: z.number(),
    hbbrPort: z.number(),
    natPort: z.number(),
    latencyMs: z.number(),
    ports: z.array(z.object({
      port: z.number(),
      name: z.string(),
      reachable: z.boolean(),
      latencyMs: z.number(),
    }).strip()),
    registeredPeersCount: z.number(),
    onlinePeersCount: z.number(),
  }).strip(),
  appwrite: z.object({
    status: z.enum(['online', 'degraded', 'offline']),
    latencyMs: z.number(),
    database: z.string(),
    activeGuardsCount: z.number(),
    totalDevicesCount: z.number(),
    onlineDevicesCount: z.number(),
  }).strip(),
  host: z.object({
    cpuCores: z.number(),
    loadAvg1m: z.number(),
    memoryTotalMb: z.number(),
    memoryFreeMb: z.number(),
    memoryUsagePercent: z.number(),
    uptimeHours: z.number(),
  }).strip(),
  events: z.array(z.object({
    id: z.string(),
    timestamp: z.string(),
    level: z.enum(['info', 'warn', 'error', 'success']),
    component: z.enum(['SERVIDOR NODE.JS', 'RUSTDESK SERVER', 'APPWRITE DB', 'HOST VPS', 'AGENTE WINDOWS', 'TRAEFIK PROXY']),
    operation: z.string(),
    message: z.string(),
    rootCause: z.string().optional(),
    autoRemediation: z.string().optional(),
    details: z.record(z.string(), z.unknown()),
  }).strip()),
}).strip();

export type DiagnosticsTelemetryResponse = z.infer<typeof DiagnosticsTelemetryResponseSchema>;

const SelfHealExecutionResponseSchema = z.object({
  executedAt: z.string(),
  durationMs: z.number(),
  overallStatus: z.enum(['healthy', 'remediated', 'attention']),
  actions: z.array(z.object({
    action: z.string(),
    component: z.enum(['SERVIDOR NODE.JS', 'RUSTDESK SERVER', 'APPWRITE DB', 'HOST VPS', 'AGENTE WINDOWS', 'TRAEFIK PROXY']),
    status: z.enum(['healed', 'verified', 'warning']),
    summary: z.string(),
    metrics: z.record(z.string(), z.union([z.number(), z.string(), z.boolean()])).optional(),
  }).strip()),
  telemetry: DiagnosticsTelemetryResponseSchema,
}).strip();

export type SelfHealExecutionResponse = z.infer<typeof SelfHealExecutionResponseSchema>;

const GDriveMirrorArtifactSchema = z.object({
  arch: z.string(),
  label: z.string(),
  version: z.string(),
  fileName: z.string(),
  fileId: z.string(),
  bytes: z.number(),
  sha256: z.string(),
  public: z.boolean(),
  webViewLink: z.string(),
  webContentLink: z.string(),
  directDownloadUrl: z.string(),
}).strip();

const GDriveStatusResponseSchema = z.object({
  connected: z.boolean(),
  mode: z.enum(['oauth2_connected', 'mcp_mirrors_only', 'unconfigured']),
  configuredInEnv: z.boolean(),
  account: z.object({
    displayName: z.string().optional(),
    emailAddress: z.string().optional(),
  }).strip().nullable(),
  storageQuota: z.object({
    totalGb: z.number().nullable(),
    usedGb: z.number(),
    freeGb: z.number().nullable(),
    unlimited: z.boolean(),
  }).strip().nullable(),
  folders: z.record(z.string(), z.string()).nullable(),
  links: z.object({
    rootFolderUrl: z.string().nullable(),
    publicInstallersFolderUrl: z.string().nullable(),
  }).strip(),
  files: z.array(z.object({
    id: z.string(),
    name: z.string(),
    mimeType: z.string(),
    isFolder: z.boolean(),
    size: z.number(),
    modifiedTime: z.string().nullable(),
    isPublic: z.boolean(),
    webViewLink: z.string().nullable(),
    webContentLink: z.string().optional(),
    directDownloadUrl: z.string().optional(),
  }).strip()),
  mirrors: z.object({
    schemaVersion: z.number(),
    updatedAt: z.string().nullable(),
    provider: z.string(),
    rootFolderId: z.string().nullable(),
    rootFolderUrl: z.string().nullable(),
    publicInstallersFolderId: z.string().nullable(),
    publicInstallersFolderUrl: z.string().nullable(),
    installers: z.record(z.string(), GDriveMirrorArtifactSchema),
  }).strip().nullable(),
  error: z.string().optional(),
}).strip();

export type GDriveStatusResponse = z.infer<typeof GDriveStatusResponseSchema>;

const GDriveEnsureFoldersResponseSchema = z.object({
  ok: z.boolean(),
  folders: z.record(z.string(), z.string()),
  links: z.object({
    rootFolderUrl: z.string(),
    publicInstallersFolderUrl: z.string(),
  }).strip(),
}).strip();

const GDriveBackupResponseSchema = z.object({
  fileId: z.string(),
  name: z.string(),
  folderId: z.string(),
  webViewLink: z.string(),
}).strip();

interface ApiClientOptions {
  baseUrl: string;
  getJwt: (() => Promise<string>) & { refresh?: (rejectedJwt: string) => Promise<string> };
  fetch?: typeof globalThis.fetch;
}

export class ApiClientError extends Error {
  readonly code: string;
  readonly status: number;
  readonly requestId?: string;

  constructor(input: { code: string; message: string; status: number; requestId?: string }) {
    super(input.message);
    this.name = 'ApiClientError';
    this.code = input.code;
    this.status = input.status;
    this.requestId = input.requestId;
  }
}

function normalizedError(body: unknown, status: number): ApiClientError {
  const candidate = typeof body === 'object' && body !== null && 'error' in body
    ? (body as { error?: unknown }).error
    : body;
  const safeCandidate = typeof candidate === 'object' && candidate !== null
    ? {
        code: (candidate as { code?: unknown }).code,
        message: (candidate as { message?: unknown }).message,
        requestId: (candidate as { requestId?: unknown }).requestId,
      }
    : candidate;
  const parsed = ApiErrorSchema.safeParse(safeCandidate);
  if (parsed.success) return new ApiClientError({ ...parsed.data, status });
  return new ApiClientError({
    code: 'REQUEST_FAILED',
    message: 'Nao foi possivel concluir a solicitacao.',
    status,
  });
}

function invalidApiResponse(): ApiClientError {
  return new ApiClientError({
    code: 'INVALID_API_RESPONSE',
    message: 'O servico retornou uma resposta invalida.',
    status: 502,
  });
}

async function responseBody(response: Response): Promise<unknown> {
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) return undefined;
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

export function createApiClient(options: ApiClientOptions) {
  const sessionJwt = async (rejectedJwt?: string): Promise<string> => {
    try {
      return await (rejectedJwt !== undefined && options.getJwt.refresh
        ? options.getJwt.refresh(rejectedJwt) : options.getJwt());
    } catch (error) {
      if (error instanceof AppwriteException && error.code === 401) {
        throw new ApiClientError({
          code: 'SESSION_EXPIRED',
          message: 'Sessao expirada.',
          status: 401,
        });
      }
      throw new ApiClientError({
        code: 'NETWORK_ERROR',
        message: 'Nao foi possivel conectar ao servico.',
        status: 0,
      });
    }
  };

  const request = async <T>(path: string, schema: ZodType<T>, payload?: unknown): Promise<T> => {
    let jwt = await sessionJwt();
    for (let attempt = 0; attempt < 2; attempt++) {
      let response: Response;
      const reqInit: RequestInit = {
        headers: { authorization: `Bearer ${jwt}`, accept: 'application/json, application/vnd.xpoint.v2+json', ...(payload !== undefined ? { 'content-type': 'application/json' } : {}) },
        method: payload === undefined ? 'GET' : 'POST',
        cache: 'no-store',
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      };
      const preferSameOrigin =
        !options.fetch &&
        typeof window !== 'undefined' &&
        window.location.protocol === 'https:' &&
        options.baseUrl.includes('.sslip.io') &&
        !window.location.origin.includes('.sslip.io');

      const primaryUrl = preferSameOrigin
        ? `${window.location.origin}${path}`
        : `${options.baseUrl}${path}`;
      const fallbackUrl =
        !options.fetch &&
        typeof window !== 'undefined' &&
        window.location.protocol === 'https:' &&
        options.baseUrl.includes('.sslip.io')
          ? preferSameOrigin
            ? `${options.baseUrl}${path}`
            : `${window.location.origin}${path}`
          : null;

      const execFetch = async (targetUrl: string, timeoutMs: number): Promise<Response> => {
        if (options.fetch) {
          return options.fetch(targetUrl, reqInit);
        }
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
        try {
          return await globalThis.fetch(targetUrl, controller ? { ...reqInit, signal: controller.signal } : reqInit);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };

      try {
        response = await execFetch(primaryUrl, 7_500);
        if (
          fallbackUrl &&
          (response.status === 502 || response.status === 503 || response.status === 504)
        ) {
          try {
            response = await execFetch(fallbackUrl, 6_000);
            if (typeof window !== 'undefined' && response.ok) {
              window.dispatchEvent(
                new CustomEvent('xpoint:client-diagnostic', {
                  detail: {
                    level: 'warn',
                    component: 'TRAEFIK PROXY',
                    operation: 'GATEWAY_FAILOVER_RECOVERED',
                    message: `[GatewayFailover] Oscilação 50x no endpoint primário superada automaticamente via rota alternativa para ${path}.`,
                    rootCause: 'Gateway primário retornou HTTP 502/503/504.',
                    autoRemediation: 'Failover automático para endpoint alternativo concluído com HTTP 200 OK.',
                  },
                })
              );
            }
          } catch {
            // Keep original gateway response if fallback also fails
          }
        }
      } catch {
        if (fallbackUrl) {
          try {
            response = await execFetch(fallbackUrl, 6_000);
            if (typeof window !== 'undefined' && response.ok) {
              window.dispatchEvent(
                new CustomEvent('xpoint:client-diagnostic', {
                  detail: {
                    level: 'warn',
                    component: 'TRAEFIK PROXY',
                    operation: 'NETWORK_FAILOVER_RECOVERED',
                    message: `[NetworkFailover] Timeout no endpoint primário recuperado automaticamente pela rota secundária em ${path}.`,
                    rootCause: 'Interrupção ou timeout de socket no endpoint primário.',
                    autoRemediation: 'Rota secundária acionada automaticamente sem impacto na operação.',
                  },
                })
              );
            }
          } catch {
            throw new ApiClientError({
              code: 'NETWORK_ERROR',
              message: 'Nao foi possivel conectar ao servico.',
              status: 0,
            });
          }
        } else {
          throw new ApiClientError({
            code: 'NETWORK_ERROR',
            message: 'Nao foi possivel conectar ao servico.',
            status: 0,
          });
        }
      }

      const body = await responseBody(response);
      // Another tab may have replaced the shared Appwrite session cookie. Confirm
      // it once before treating an old cached JWT's 401 as a terminal session.
      if (response.status === 401 && attempt === 0 && options.getJwt.refresh) {
        jwt = await sessionJwt(jwt);
        continue;
      }
      if (!response.ok) throw normalizedError(body, response.status);
      const parsed = schema.safeParse(body);
      if (!parsed.success) throw invalidApiResponse();
      return parsed.data;
    }
    throw invalidApiResponse();
  };

  return {
    getMe: () => request('/v1/me', TechnicianViewSchema),
    getGenericInstallers: () => request('/v1/generic-installers', GenericInstallerListResponseSchema),
    createGenericInstaller: (name: string) => request('/v1/generic-installers', CreateGenericInstallerResponseSchema, { name }),
    getGenericInstallerPackage: (installerId: string) => request(`/v1/generic-installers/${encodeURIComponent(installerId)}/package`, GenericInstallerPackageResponseSchema, {}),
    revokeGenericInstaller: (installerId: string) => request(`/v1/generic-installers/${encodeURIComponent(installerId)}/revoke`, RevokeGenericInstallerResponseSchema, {}),
    getOrganizations: async () => (await request('/v1/organizations', OrganizationsResponseSchema)).organizations,
    createEnrollmentToken: (organizationId: string, deviceDisplayName: string) => request('/v1/enrollment-tokens', CreateEnrollmentTokenResponseSchema, { organizationId, deviceDisplayName }),
    getEnrollmentStatus: (enrollmentId: string) => request(`/v1/enrollment-tokens/${encodeURIComponent(enrollmentId)}/status`, EnrollmentStatusResponseSchema),
    connectDevice: (deviceId: string, options: { mode: ConnectionMode; attemptId: string; accessCode?: string; force?: boolean }) => request(`/v1/devices/${encodeURIComponent(deviceId)}/connect`, ConnectDeviceLaunchResponseSchema, options),
    getDeviceDetails: (deviceId: string) => request(`/v1/devices/${encodeURIComponent(deviceId)}/details`, DeviceDetailsResponseSchema),
    updateDevice: (deviceId: string, input: { displayName: string; notes: string }) => request(`/v1/devices/${encodeURIComponent(deviceId)}/update`, UpdateDeviceResponseSchema, input),
    deleteDevice: (deviceId: string) => request(`/v1/devices/${encodeURIComponent(deviceId)}/delete`, DeleteDeviceResponseSchema, {}),
    getConnectionHistory: (deviceId: string) => request(`/v1/devices/${encodeURIComponent(deviceId)}/connection-history`, ConnectionHistoryResponseSchema),
    recordConnectionEvent: (deviceId: string, input: ConnectionEventInput) => request(`/v1/devices/${encodeURIComponent(deviceId)}/connection-events`, RecordConnectionEventResponseSchema, input),
    getDevices: (query: DeviceListQuery = { limit: 50 }) => {
      const params = new URLSearchParams();
      if (query.organizationId) params.set('organizationId', query.organizationId);
      if (query.status) params.set('status', query.status);
      if (query.search) params.set('search', query.search);
      if (query.cursor) params.set('cursor', query.cursor);
      params.set('limit', String(query.cursor ? query.limit : Math.max(query.limit ?? 50, 100)));
      const fetchAll = async (): Promise<DevicePage> => {
        const firstPage = await request(`/v1/devices?${params.toString()}`, DevicePageSchema);
        if (query.cursor || !firstPage.nextCursor) return firstPage;
        const combined = [...firstPage.devices];
        let nextCursor: string | null = firstPage.nextCursor;
        let pages = 1;
        while (nextCursor && pages < 10) {
          const nextParams = new URLSearchParams(params);
          nextParams.set('cursor', nextCursor);
          nextParams.set('limit', '100');
          const nextPage = await request(`/v1/devices?${nextParams.toString()}`, DevicePageSchema);
          combined.push(...nextPage.devices);
          nextCursor = nextPage.nextCursor;
          pages++;
        }
        return { devices: combined, nextCursor };
      };
      return fetchAll();
    },
    getCnpjGroups: (cnpj?: string) => {
      const qs = cnpj ? `?cnpj=${encodeURIComponent(cnpj)}` : '';
      return request(`/v1/cnpj-groups${qs}`, CnpjGroupsListResponseSchema);
    },
    suggestCnpjName: (input: SuggestNameRequest) => request('/v1/cnpj-groups/suggest-name', SuggestNameResponseSchema, input),
    executeCnpjGroupAction: (input: AdminCnpjNamingActionRequest) => request('/v1/cnpj-groups/action', CnpjCompanyGroupViewSchema, input),
    migrateCnpjGroups: (input: CnpjMigrationRequest) => request('/v1/cnpj-groups/migrate', CnpjMigrationResponseSchema, input),
    getDiagnosticsTelemetry: () => request('/v1/diagnostics/telemetry', DiagnosticsTelemetryResponseSchema),
    executeDiagnosticsSelfHeal: () => request('/v1/diagnostics/self-heal', SelfHealExecutionResponseSchema, {}),
    getGDriveStatus: () => request('/v1/storage/gdrive/status', GDriveStatusResponseSchema),
    ensureGDriveFolders: () => request('/v1/storage/gdrive/ensure-folders', GDriveEnsureFoldersResponseSchema, {}),
    backupToGDrive: () => request('/v1/storage/gdrive/backup', GDriveBackupResponseSchema, {}),
  };
}
