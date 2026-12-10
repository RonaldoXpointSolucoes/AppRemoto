import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { GDriveStorageService } from '../services/gdrive-storage.ts';
import type { SystemDiagnosticsService } from '../services/system-diagnostics.ts';

type PreHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

export function registerGDriveRoutes(
  app: FastifyInstance,
  authenticate: PreHandler,
  gdrive: GDriveStorageService,
  diagnostics?: SystemDiagnosticsService,
): void {
  const denied = (reply: FastifyReply) =>
    reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'Operação exclusiva de administrador.' } });

  app.get('/v1/storage/gdrive/status', { preHandler: authenticate }, async (request, reply) => {
    if (!request.technician) {
      return reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } });
    }
    const status = await gdrive.getStatus();
    return reply.header('Cache-Control', 'no-store').code(200).send(status);
  });

  app.post('/v1/storage/gdrive/ensure-folders', { preHandler: authenticate }, async (request, reply) => {
    if (!request.technician) {
      return reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } });
    }
    if (request.technician.globalRole !== 'super_admin') {
      return denied(reply);
    }
    try {
      const result = await gdrive.ensureFolders();
      return reply.header('Cache-Control', 'no-store').code(200).send(result);
    } catch (error) {
      return reply.code(503).send({
        error: {
          code: 'GDRIVE_UNAVAILABLE',
          message: error instanceof Error ? error.message : 'Google Drive indisponível.',
        },
      });
    }
  });

  app.post('/v1/storage/gdrive/files/public', { preHandler: authenticate }, async (request, reply) => {
    if (!request.technician) {
      return reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } });
    }
    if (request.technician.globalRole !== 'super_admin') {
      return denied(reply);
    }
    const body = (request.body ?? {}) as { fileId?: unknown; isPublic?: unknown };
    if (typeof body.fileId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(body.fileId) || typeof body.isPublic !== 'boolean') {
      return reply.code(400).send({ error: { code: 'INVALID_REQUEST', message: 'Parâmetros fileId e isPublic são obrigatórios.' } });
    }
    try {
      const result = await gdrive.setFilePublic(body.fileId, body.isPublic);
      return reply.header('Cache-Control', 'no-store').code(200).send(result);
    } catch (error) {
      return reply.code(503).send({
        error: {
          code: 'GDRIVE_UNAVAILABLE',
          message: error instanceof Error ? error.message : 'Falha ao atualizar visibilidade no Google Drive.',
        },
      });
    }
  });

  app.post('/v1/storage/gdrive/backup', { preHandler: authenticate }, async (request, reply) => {
    if (!request.technician) {
      return reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } });
    }
    if (request.technician.globalRole !== 'super_admin') {
      return denied(reply);
    }
    try {
      const telemetry = diagnostics ? await diagnostics.getTelemetry() : null;
      const backupPayload = {
        exportedAt: new Date().toISOString(),
        exportedBy: request.technician.displayName,
        platformVersion: 'v1.9.1',
        organizationsCount: request.technician.organizations.length,
        telemetrySummary: telemetry
          ? {
              selfHealing: telemetry.selfHealing,
              apiStatus: telemetry.api.status,
              rustdeskStatus: telemetry.rustdesk.status,
              appwriteStatus: telemetry.appwrite.status,
              totalDevices: telemetry.appwrite.totalDevicesCount,
              onlineDevices: telemetry.appwrite.onlineDevicesCount,
              recentEvents: telemetry.events.slice(0, 20),
            }
          : null,
      };
      const uploaded = await gdrive.uploadDiagnosticBackup(backupPayload);
      return reply.header('Cache-Control', 'no-store').code(200).send(uploaded);
    } catch (error) {
      return reply.code(503).send({
        error: {
          code: 'GDRIVE_UNAVAILABLE',
          message: error instanceof Error ? error.message : 'Falha ao salvar backup no Google Drive.',
        },
      });
    }
  });
}
