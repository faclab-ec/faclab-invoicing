import { errorResponseSchema, successSchema } from '#/shared/infra/http/shared-schemas';

const certificateResponseProperties = {
  id: {
    type: 'string',
    format: 'uuid',
    description:
      'Unique certificate identifier. Set this value as the `signingCertId` in the company configuration (PUT /api/company-config).',
  },
  serialNumber: {
    type: 'string',
    description: 'Serial number extracted from the X.509 certificate inside the .p12 file.',
  },
  subject: {
    type: 'string',
    description: 'Distinguished Name (DN) of the certificate subject in RFC 4514 format.',
    example: 'CN=JUAN PEREZ, O=BCE, C=EC',
  },
  issuer: {
    type: 'string',
    description:
      'Distinguished Name (DN) of the Certificate Authority that issued this certificate.',
    example: 'CN=BCE ENTIDAD CERTIFICADORA, O=BCE, C=EC',
  },
  taxIds: {
    type: 'array',
    items: { type: 'string' },
    description:
      "RUCs and cédulas the certificate names. One of them is the issuer's RUC (or its cédula, for a natural person).",
    example: ['1792141001001'],
  },
  validFrom: {
    type: 'string',
    format: 'date-time',
    description: 'Certificate validity start date (ISO 8601).',
  },
  validTo: {
    type: 'string',
    format: 'date-time',
    description: 'Certificate expiry date (ISO 8601). Invoices cannot be signed after this date.',
  },
  fileName: {
    type: 'string',
    description: 'Original filename of the uploaded .p12 file.',
    example: 'firma_electronica.p12',
  },
  uploadedAt: {
    type: 'string',
    format: 'date-time',
    description: 'Timestamp when the certificate was uploaded (ISO 8601).',
  },
} as const;

const certificateObjectSchema = {
  type: 'object',
  properties: certificateResponseProperties,
} as const;

export const uploadCertificateSchema = {
  tags: ['Certificates'],
  summary: 'Upload a .p12 digital signature certificate',
  description:
    "Accepts a PKCS#12 (.p12) file and its password for the caller's company. The company fiscal profile must be saved first: the certificate has to name the issuer's RUC (or, for a natural person, its cédula). The service stores the metadata with the file and its password, both encrypted. When the company has no certificate in force (none selected, or the selected one expired) the new one becomes its `signingCertId` right away and `selected` is true; otherwise the company keeps signing with the one it has until the profile selects the new one (PUT /api/company-config).",
  multipartBody: {
    type: 'object',
    required: ['file', 'password'],
    properties: {
      file: {
        type: 'string',
        format: 'binary',
        description:
          'PKCS#12 (.p12) certificate file issued by a trusted CA (e.g. BCE, Security Data, ANF).',
      },
      password: {
        type: 'string',
        description: 'Password that protects the .p12 file. Required to extract the private key.',
      },
    },
  },
  response: {
    201: {
      ...successSchema({
        type: 'object',
        properties: {
          ...certificateResponseProperties,
          selected: {
            type: 'boolean',
            description:
              'Whether the company signs with it from now on: it had no certificate in force.',
          },
        },
      }),
      description: 'Certificate uploaded and parsed successfully.',
    },
    400: {
      ...errorResponseSchema,
      description:
        'No file (`CERTIFICATE_FILE_REQUIRED`), a file that is not a .p12 (`CERTIFICATE_FILE_TYPE_INVALID`) or one larger than 64 KB (`CERTIFICATE_FILE_TOO_LARGE`).',
    },
    409: {
      ...errorResponseSchema,
      description: '`ISSUER_NOT_CONFIGURED`: the company fiscal profile has not been saved yet.',
    },
    422: {
      ...errorResponseSchema,
      description:
        'The password does not open the file (`CERTIFICATE_PASSWORD_INVALID`), the file is not a certificate with its private key (`CERTIFICATE_FILE_INVALID`), it expired (`CERTIFICATE_EXPIRED`), it names no RUC or cédula (`CERTIFICATE_RUC_UNKNOWN`) or it belongs to another RUC (`CERTIFICATE_RUC_MISMATCH`).',
    },
  },
} as const;

export const listCertificatesSchema = {
  tags: ['Certificates'],
  summary: 'List the certificates',
  description: "Returns the certificates of the caller's company.",
  response: {
    200: successSchema({ type: 'array', items: certificateObjectSchema }),
  },
} as const;

export const getCertificateSchema = {
  tags: ['Certificates'],
  summary: 'Get a certificate by ID',
  description: 'Returns the metadata for a single certificate.',
  params: {
    type: 'object',
    properties: { id: { type: 'string', format: 'uuid', description: 'Certificate UUID.' } },
    required: ['id'],
  },
  response: {
    200: successSchema(certificateObjectSchema),
    404: {
      ...errorResponseSchema,
      description: "No certificate of the caller's company with the given ID.",
    },
  },
} as const;

export const deleteCertificateSchema = {
  tags: ['Certificates'],
  summary: 'Delete a certificate',
  description:
    'Deletes the certificate, its file and its password. If this certificate is currently set as the `signingCertId` in company configuration, invoice signing will fail until a new certificate is configured.',
  params: {
    type: 'object',
    properties: { id: { type: 'string', format: 'uuid', description: 'Certificate UUID.' } },
    required: ['id'],
  },
  response: {
    204: { type: 'null', description: 'Certificate deleted successfully.' },
    404: { ...errorResponseSchema, description: 'No certificate found with the given ID.' },
  },
} as const;
