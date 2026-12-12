import { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DeleteCertificateCommand,
  GetCertificateCommand,
  ListCertificatesCommand,
  UploadCertificateCommand,
} from '#/modules/certificate/app/certificate.commands';
import {
  MAX_CERTIFICATE_BYTES,
  registerCertificateRoutes,
} from '#/modules/certificate/infra/http/certificate.routes';
import { createHttpServer } from '#/shared/infra/http-server';

import { authorizeAs, makeCertificate, multipartFile, TENANT_A } from '../helpers';

/** The upload route's limits (S9.3): a .p12 is a few KB */
describe('POST /api/certificates', () => {
  let app: FastifyInstance;
  const upload = { execute: vi.fn() };

  beforeAll(async () => {
    app = await createHttpServer({
      port: 0,
      host: '127.0.0.1',
      corsOrigins: [],
      serviceName: 'test',
      serviceVersion: 'test',
    });
    registerCertificateRoutes(
      app,
      {
        upload: upload as unknown as UploadCertificateCommand,
        get: vi.fn() as unknown as GetCertificateCommand,
        list: vi.fn() as unknown as ListCertificatesCommand,
        delete: vi.fn() as unknown as DeleteCertificateCommand,
      },
      authorizeAs(TENANT_A),
    );
  });

  afterAll(async () => app.close());
  beforeEach(() => upload.execute.mockReset());

  const post = (file: { payload: Buffer; headers: Record<string, string> }) =>
    app.inject({
      method: 'POST',
      url: '/api/certificates',
      headers: file.headers,
      payload: file.payload,
    });

  it('refuses a file larger than a certificate without parsing it', async () => {
    const file = multipartFile(
      Buffer.alloc(MAX_CERTIFICATE_BYTES + 1),
      'firma.p12',
      'application/x-pkcs12',
    );

    const response = await app.inject({
      method: 'POST',
      url: '/api/certificates',
      headers: file.headers,
      payload: file.payload,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().errors[0]).toMatchObject({ code: 'CERTIFICATE_FILE_TOO_LARGE' });
    expect(response.json().errors[0].message).toContain('larger than 64 KB');
    expect(upload.execute).not.toHaveBeenCalled();
  });

  it('refuses a file that is not a .p12 with its own code', async () => {
    const response = await post(multipartFile(Buffer.from('%PDF'), 'firma.pdf', 'application/pdf'));

    expect(response.statusCode).toBe(400);
    expect(response.json().errors[0]).toMatchObject({ code: 'CERTIFICATE_FILE_TYPE_INVALID' });
    expect(upload.execute).not.toHaveBeenCalled();
  });

  it('asks for the file when only the password came', async () => {
    const boundary = '----faclab-test';
    const response = await post({
      payload: Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="password"\r\n\r\nclave\r\n` +
          `--${boundary}--\r\n`,
      ),
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().errors[0]).toMatchObject({ code: 'CERTIFICATE_FILE_REQUIRED' });
  });

  it('takes FIRMA.P12 with its password and says whether the company signs with it', async () => {
    const certificate = makeCertificate({ id: '5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b01' });
    upload.execute.mockResolvedValue({ certificate, selected: true });

    const response = await post(
      multipartFile(Buffer.from('p12'), 'FIRMA.P12', 'application/x-pkcs12', {
        password: 'clave',
      }),
    );

    expect(response.statusCode).toBe(201);
    expect(response.json().data).toMatchObject({ id: certificate.id, selected: true });
    expect(upload.execute).toHaveBeenCalledWith(TENANT_A, {
      fileBuffer: Buffer.from('p12'),
      fileName: 'FIRMA.P12',
      password: 'clave',
    });
  });
});
