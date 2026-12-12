import { FastifyInstance } from 'fastify';

import { BadRequestError, NotFoundError } from '#/shared/errors/app-error';
import { Authorize, tenantOf } from '#/shared/infra/http/auth';
import { logger } from '#/shared/logger';

import {
  DeleteCertificateCommand,
  GetCertificateCommand,
  ListCertificatesCommand,
  UploadCertificateCommand,
} from '../../app/certificate.commands';
import { toResponse } from './certificate.mapper';
import {
  deleteCertificateSchema,
  getCertificateSchema,
  listCertificatesSchema,
  uploadCertificateSchema,
} from './certificate.schemas';

/** A .p12 is a few KB (the key and its chain); the multipart limit (10 MiB) is far above (S9.3) */
export const MAX_CERTIFICATE_BYTES = 64 * 1024;

export interface CertificateCommands {
  upload: UploadCertificateCommand;
  get: GetCertificateCommand;
  list: ListCertificatesCommand;
  delete: DeleteCertificateCommand;
}

export function registerCertificateRoutes(
  app: FastifyInstance,
  commands: CertificateCommands,
  authorize: Authorize,
): void {
  // Signing certificates are company settings: same permission as in faclab-web. Each company
  // only sees and uses its own
  const preHandler = authorize('user:manage');

  // POST /api/certificates — upload .p12
  app.post(
    '/api/certificates',
    { schema: uploadCertificateSchema, preHandler },
    async (request, reply) => {
      const data = await request.file({ limits: { fileSize: MAX_CERTIFICATE_BYTES } });
      if (!data) {
        throw new BadRequestError('No file uploaded', 'CERTIFICATE_FILE_REQUIRED');
      }

      // FIRMA.P12 too: Windows shows extensions in capitals
      if (!data.filename.toLowerCase().endsWith('.p12')) {
        throw new BadRequestError('Only .p12 files are accepted', 'CERTIFICATE_FILE_TYPE_INVALID');
      }

      const tooLarge = new BadRequestError(
        `The certificate file is larger than ${MAX_CERTIFICATE_BYTES / 1024} KB`,
        'CERTIFICATE_FILE_TOO_LARGE',
      );
      const chunks: Buffer[] = [];
      try {
        for await (const chunk of data.file) {
          chunks.push(chunk);
        }
      } catch (error) {
        if ((error as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw tooLarge;
        throw error;
      }
      // Over the request's limit the stream ends cut, without an error
      if (data.file.truncated) throw tooLarge;
      const fileBuffer = Buffer.concat(chunks);

      const passwordField = data.fields['password'];
      const password =
        passwordField && 'value' in passwordField ? (passwordField.value as string) : '';

      // Every refusal has its own code (wrong password, not a certificate, another RUC...); what
      // else fails is the service's
      const { certificate, selected } = await commands.upload.execute(tenantOf(request), {
        fileBuffer,
        fileName: data.filename,
        password,
      });

      logger.info(
        { 'event.name': 'certificate.uploaded', certificateId: certificate.id, selected },
        'Certificate uploaded',
      );
      reply.code(201);
      return reply.success({ ...toResponse(certificate), selected });
    },
  );

  // GET /api/certificates — list all
  app.get(
    '/api/certificates',
    { schema: listCertificatesSchema, preHandler },
    async (request, reply) => {
      const certificates = await commands.list.execute(tenantOf(request));
      return reply.success(certificates.map(toResponse));
    },
  );

  // GET /api/certificates/:id — get by ID
  app.get<{ Params: { id: string } }>(
    '/api/certificates/:id',
    { schema: getCertificateSchema, preHandler },
    async (request, reply) => {
      const certificate = await commands.get.execute(tenantOf(request), request.params.id);
      if (!certificate) {
        throw new NotFoundError('Certificate not found');
      }
      return reply.success(toResponse(certificate));
    },
  );

  // DELETE /api/certificates/:id — delete
  app.delete<{ Params: { id: string } }>(
    '/api/certificates/:id',
    { schema: deleteCertificateSchema, preHandler },
    async (request, reply) => {
      await commands.delete.execute(tenantOf(request), request.params.id);
      return reply.code(204).send();
    },
  );
}
