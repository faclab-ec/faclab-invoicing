import { READINESS_ERROR_CODES } from '#/modules/company-config/domain/readiness';
import { VoucherType } from '#/modules/company-config/domain/sequence';
import {
  errorResponseSchema,
  paginatedSchema,
  successSchema,
} from '#/shared/infra/http/shared-schemas';

import { InvoiceStatus } from '../../domain/invoice';
import { INVALID_ISSUE_CODES } from '../../domain/issue';

export const ISSUE_CODES = [
  ...READINESS_ERROR_CODES,
  ...INVALID_ISSUE_CODES,
  'SRI_UNAVAILABLE',
  'SRI_PROCESSING',
  'STORAGE_UNAVAILABLE',
  'UNEXPECTED_ERROR',
];

const statusHistorySchema = {
  type: 'object',
  description: 'A single status transition recorded on the invoice audit trail.',
  properties: {
    name: {
      type: 'string',
      description: 'Status name at the time of the transition.',
      example: 'signed',
    },
    statusDate: {
      type: 'string',
      format: 'date-time',
      description: 'ISO 8601 timestamp when the transition occurred.',
    },
    description: {
      type: 'string',
      description: 'Optional message from SRI or internal notes attached to the transition.',
    },
  },
} as const;

const issueSchema = {
  type: ['object', 'null'],
  description:
    'Why the last attempt could not move the invoice forward. Null once it moves. Issuer codes (`CONFIG_*`, `CERTIFICATE_*`) wait until the config is fixed; `XML_SCHEMA_INVALID` and `INVOICE_DATA_INVALID` (the invoice itself is wrong) wait for a manual retry; the rest are retried automatically.',
  properties: {
    code: { type: 'string', enum: ISSUE_CODES },
    message: { type: 'string' },
    at: { type: 'string', format: 'date-time' },
  },
} as const;

const invoiceSummaryProperties = {
  id: { type: 'string', format: 'uuid', description: 'Unique invoice identifier.' },
  docType: {
    type: 'string',
    enum: Object.values(VoucherType),
    description: 'SRI code of the document: 01 invoice, 04 credit note.',
  },
  saleId: { type: 'string', description: 'Identifier of the originating sale.' },
  sourceInvoiceId: {
    type: ['string', 'null'],
    format: 'uuid',
    description: 'The invoice a credit note modifies. Null in an invoice.',
  },
  accessCode: {
    type: ['string', 'null'],
    description:
      '49-digit SRI access code that uniquely identifies the voucher. Null while the invoice is `pending`.',
    example: '2412202401179214100100120010010000000011234567811',
  },
  status: {
    type: 'string',
    description:
      'Current lifecycle status. `pending` waits for the issuer to be ready; `authorized` and `rejected` are final.',
    enum: Object.values(InvoiceStatus),
    example: 'authorized',
  },
  signatureId: {
    type: ['string', 'null'],
    format: 'uuid',
    description: 'ID of the certificate selected when the XML was built. Null while `pending`.',
  },
  statusHistory: {
    type: 'array',
    description: 'Ordered list of all status transitions the invoice has gone through.',
    items: statusHistorySchema,
  },
  authorizationNumber: {
    type: ['string', 'null'],
    description:
      'Authorization number the SRI gave the invoice (in the offline scheme, its access code). Null until `authorized`, and in invoices authorized before it was kept.',
  },
  authorizedAt: {
    type: ['string', 'null'],
    format: 'date-time',
    description: 'When the SRI authorized it. Null until `authorized`.',
  },
  buyerEmail: {
    type: ['string', 'null'],
    description:
      "The buyer's email of the sale: where the invoice goes, and the only address a resend uses. Null for the final consumer or a sale without a valid email.",
  },
  issue: issueSchema,
  attempts: {
    type: 'number',
    description: 'Failed attempts in the current status.',
  },
  nextAttemptAt: {
    type: ['string', 'null'],
    format: 'date-time',
    description:
      'When the worker takes it next: its next step, or a retry after an issue. Null if it waits for the issuer, reached the automatic limit or is done.',
  },
  createdAt: { type: 'string', format: 'date-time' },
  updatedAt: { type: 'string', format: 'date-time' },
} as const;

const invoiceDetailProperties = {
  ...invoiceSummaryProperties,
  xml: {
    type: ['string', 'null'],
    description: 'Invoice XML in SRI format (signed from `signed` on). Null while `pending`.',
  },
} as const;

const invoiceSummaryObjectSchema = {
  type: 'object',
  properties: invoiceSummaryProperties,
} as const;

const invoiceDetailObjectSchema = {
  type: 'object',
  properties: invoiceDetailProperties,
} as const;

export const listInvoicesSchema = {
  tags: ['Invoices'],
  summary: 'List invoices',
  description:
    'Returns one page of invoice summaries, without the XML, most recently created first, and `meta.pagination` with the total. With `attention=true`, only unfinished invoices that are pending or whose last attempt failed, most recently updated first.',
  querystring: {
    type: 'object',
    properties: {
      attention: { type: 'boolean', description: 'Only invoices that need attention.' },
      status: {
        type: 'string',
        enum: Object.values(InvoiceStatus),
        description: 'Only invoices in this status.',
      },
      docType: {
        type: 'string',
        enum: Object.values(VoucherType),
        description: 'Only documents of this type: 01 invoices, 04 credit notes.',
      },
      fromDate: {
        type: 'string',
        format: 'date',
        description: 'Created on or after this day (America/Guayaquil).',
      },
      toDate: {
        type: 'string',
        format: 'date',
        description: 'Created on or before this day (America/Guayaquil).',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 1000,
        default: 100,
        description: 'Maximum number of invoices to return (1-1000).',
      },
      offset: {
        type: 'integer',
        minimum: 0,
        default: 0,
        description: 'Number of invoices to skip.',
      },
    },
  },
  response: {
    200: paginatedSchema(invoiceSummaryObjectSchema),
  },
} as const;

export const findBySaleIdSchema = {
  tags: ['Invoices'],
  summary: 'Find the documents of a sale',
  description: 'Returns all documents of the given sale ID: its invoices and its credit notes.',
  params: {
    type: 'object',
    properties: { saleId: { type: 'string', description: 'Sale ID.' } },
    required: ['saleId'],
  },
  response: {
    200: successSchema({ type: 'array', items: invoiceSummaryObjectSchema }),
  },
} as const;

export const getInvoiceSchema = {
  tags: ['Invoices'],
  summary: 'Get an invoice by ID',
  description: 'Returns full invoice detail including the XML and complete status history.',
  params: {
    type: 'object',
    properties: { id: { type: 'string', format: 'uuid', description: 'Invoice UUID.' } },
    required: ['id'],
  },
  response: {
    200: successSchema(invoiceDetailObjectSchema),
    404: { ...errorResponseSchema, description: 'No invoice found with the given ID.' },
  },
} as const;

export const getAuthorizedXmlSchema = {
  tags: ['Invoices'],
  summary: 'Download the authorized XML',
  description:
    'The authorized invoice as the SRI returned it (`autorizacion`: status, authorization number and date, environment and the signed voucher), kept in the object storage. It is the file the buyer receives. Answers `application/xml` as an attachment named after the access code.',
  params: {
    type: 'object',
    properties: { id: { type: 'string', format: 'uuid', description: 'Invoice UUID.' } },
    required: ['id'],
  },
  produces: ['application/xml'],
  response: {
    200: {
      description: 'The authorized XML.',
      content: { 'application/xml': { schema: { type: 'string' } } },
    },
    404: {
      ...errorResponseSchema,
      description:
        'No invoice with the given ID, not authorized yet, or authorized before its XML was kept.',
    },
  },
} as const;

export const getRideSchema = {
  tags: ['Invoices'],
  summary: 'Download the RIDE (PDF)',
  description:
    "The RIDE (Representación Impresa del Documento Electrónico) of an authorized invoice: the printable PDF the buyer receives with the authorized XML, with the access code as a barcode and the issuer's logo. Generated from the authorized XML and kept next to it; an invoice authorized before S4.4 gets it the first time it is asked for. Answers `application/pdf` as an attachment named after the access code.",
  params: {
    type: 'object',
    properties: { id: { type: 'string', format: 'uuid', description: 'Invoice UUID.' } },
    required: ['id'],
  },
  produces: ['application/pdf'],
  response: {
    200: {
      description: 'The RIDE.',
      content: { 'application/pdf': { schema: { type: 'string', format: 'binary' } } },
    },
    404: {
      ...errorResponseSchema,
      description: 'No invoice with the given ID, not authorized yet, or authorized before S4.1.',
    },
    503: {
      ...errorResponseSchema,
      description: '`STORAGE_UNAVAILABLE`: the document storage failed; try again later.',
    },
  },
} as const;

const deliveryObjectSchema = {
  type: 'object',
  description:
    'One delivery of the invoice to its buyer: the authorization starts one, each resend another.',
  properties: {
    id: { type: 'string', format: 'uuid' },
    invoiceId: { type: 'string', format: 'uuid' },
    kind: {
      type: 'string',
      enum: ['authorization', 'resend'],
      description: '`authorization`: started when the SRI authorized it; `resend`: asked for.',
    },
    recipient: {
      type: ['string', 'null'],
      description: "The buyer's email it goes to. Null when the sale has none.",
    },
    status: {
      type: 'string',
      enum: ['pending', 'sent', 'bounced', 'failed', 'no_recipient', 'disabled'],
      description:
        '`pending` (to send, or retried later), `sent` (the mail server accepted it), `bounced` (the mail server refused the address), `failed` (still failing after every retry), `no_recipient` (the buyer has no email: only the RIDE was kept), `disabled` (sending is off).',
    },
    attempts: { type: 'number', description: 'Failed attempts.' },
    nextAttemptAt: { type: ['string', 'null'], format: 'date-time' },
    lastError: {
      type: ['string', 'null'],
      description: 'Why the last attempt failed.',
    },
    smtpResponse: {
      type: ['string', 'null'],
      description: 'What the mail server answered: accepted (250), or why it refused it.',
    },
    sentAt: { type: ['string', 'null'], format: 'date-time' },
    requestedBy: {
      type: ['string', 'null'],
      description: 'Who asked for a resend (the username of the token).',
    },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
} as const;

const invoiceIdParams = {
  type: 'object',
  properties: { id: { type: 'string', format: 'uuid', description: 'Invoice UUID.' } },
  required: ['id'],
} as const;

export const resendInvoiceEmailSchema = {
  tags: ['Invoices'],
  summary: 'Send the invoice to its buyer again',
  description:
    "Queues a new delivery of an authorized invoice: its RIDE and authorized XML go again to the buyer's email of the sale (never to another address; the request has no body). While a delivery of the invoice is pending, answers that one instead of queuing another.",
  params: invoiceIdParams,
  response: {
    202: { ...successSchema(deliveryObjectSchema), description: 'Delivery queued.' },
    404: { ...errorResponseSchema, description: 'No invoice of the company with the given ID.' },
    409: {
      ...errorResponseSchema,
      description:
        '`INVOICE_NOT_AUTHORIZED`: not authorized (yet); `EMAIL_DISABLED`: sending by email is off; `BUYER_EMAIL_MISSING`: the buyer of the sale has no valid email.',
    },
  },
} as const;

export const listInvoiceDeliveriesSchema = {
  tags: ['Invoices'],
  summary: 'Send log of an invoice',
  description: 'Every delivery of the invoice to its buyer, latest first.',
  params: invoiceIdParams,
  response: {
    200: successSchema({ type: 'array', items: deliveryObjectSchema }),
    404: { ...errorResponseSchema, description: 'No invoice of the company with the given ID.' },
  },
} as const;

export const retryInvoiceSchema = {
  tags: ['Invoices'],
  summary: 'Retry an invoice',
  description:
    'Runs the next step of an unfinished invoice now (build the XML, sign, send or ask for the authorization), ignoring its retry schedule. Returns the invoice after that step; if it fails, `issue` says why. The worker goes on with the next steps and tells faclab-core the result.',
  params: {
    type: 'object',
    properties: { id: { type: 'string', format: 'uuid', description: 'Invoice UUID.' } },
    required: ['id'],
  },
  response: {
    200: successSchema(invoiceSummaryObjectSchema),
    404: { ...errorResponseSchema, description: 'No invoice found with the given ID.' },
    409: {
      ...errorResponseSchema,
      description:
        '`INVOICE_NOT_RETRYABLE`: the invoice is already authorized or rejected. `INVOICE_IN_PROGRESS`: a worker is running one of its steps right now.',
    },
  },
} as const;

export const retryInvoicesSchema = {
  tags: ['Invoices'],
  summary: 'Retry every invoice that needs attention',
  description:
    'Puts back in the queue every unfinished invoice whose last attempt failed, also those waiting for their next attempt or past the automatic limit; the worker processes them. Invoices waiting for the issuer are skipped while it is not ready.',
  response: {
    202: successSchema({
      type: 'object',
      properties: { queued: { type: 'number', description: 'Invoices put back in the queue.' } },
    }),
  },
} as const;

export const invoicingStatusSchema = {
  tags: ['Invoices'],
  summary: 'Whether the issuer can invoice',
  description:
    'Checks the company config and the selected certificate (present, not expired, readable with its password). Errors stop invoicing: new invoices wait as `pending` until they are fixed. Warnings do not. Also counts the unfinished invoices.',
  response: {
    200: successSchema({
      type: 'object',
      properties: {
        ready: { type: 'boolean', description: 'False if there is any error issue.' },
        environment: {
          type: ['number', 'null'],
          enum: [1, 2, null],
          description: 'SRI environment from the config: `1` testing, `2` production.',
        },
        certificate: {
          type: ['object', 'null'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            subject: { type: 'string' },
            validTo: { type: 'string', format: 'date-time' },
          },
        },
        issues: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              code: {
                type: 'string',
                enum: [...READINESS_ERROR_CODES, 'CERTIFICATE_EXPIRING_SOON', 'TEST_ENVIRONMENT'],
              },
              severity: { type: 'string', enum: ['error', 'warning'] },
              message: { type: 'string' },
            },
          },
        },
        pendingInvoices: {
          type: 'number',
          description: 'Invoices not yet authorized or rejected.',
        },
        invoicesWithIssues: {
          type: 'number',
          description: 'Unfinished invoices whose last attempt failed.',
        },
      },
    }),
  },
} as const;
