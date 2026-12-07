import { z } from 'zod';

import { IVA_CODE_KEYS } from '../../domain/sri-catalogs';

// --- Kafka Message Schemas ---
// The contracts are the JSON Schemas in contracts/events/, copied from faclab-core (see
// contracts/README.md): test/contract checks these schemas against their examples. Every message
// is v1; one without schema_version or with another version is kept as a dead letter.
// `sales.confirmed` and `credit_notes.requested` come in; `invoices` and `credit_notes.results` go
// out to faclab-core.

const SaleConfirmedCustomerSchema = z.object({
  id: z.number(),
  name: z.string(),
  tax_id: z.string(),
  tax_type: z.enum(['RUC', 'NATIONAL_ID', 'PASSPORT', 'FOREIGN_ID']),
  // Customers may have no contact data; the SRI doesn't require it
  email: z.string().nullable(),
  phone: z.string().nullable(),
  address: z.string().nullable(),
});

// A quantity: decimal text with at most six decimals, what `cantidad` takes in the SRI's schema
const QuantityTextSchema = z.string().regex(/^\d+(\.\d{1,6})?$/);

// UTC with the Z suffix, as faclab-core writes it (microseconds allowed)
const TimestampSchema = z.iso.datetime().transform((s) => new Date(s));

// Establishment and emission point codes: three digits, 001 to 999
const SriCodeSchema = z.string().regex(/^(00[1-9]|0[1-9]\d|[1-9]\d{2})$/);

const SaleConfirmedItemSchema = z.object({
  product_id: z.number(),
  // null when the product has no SKU or no longer exists
  sku: z.string().nullable(),
  // Anexo 23 of the technical sheet; null when the product isn't a construction material. Any
  // text: a new code of the SRI must not stop an invoice
  construction_material_code: z.string().nullable(),
  product_name: z.string().nullable(),
  quantity: QuantityTextSchema,
  unit_price: z.string(),
  discount: z.string(),
  tax_code: z.enum(IVA_CODE_KEYS),
  tax_amount: z.string(),
  subtotal: z.string(),
  // Invoice amounts: rounded to cents, with the sale discount prorated
  invoice_discount: z.string(),
  invoice_base: z.string(),
  invoice_tax: z.string(),
});

const SaleConfirmedPaymentSchema = z.object({
  // CREDIT (S5.5): what the customer owes on its account, with its terms in days
  method: z.enum(['CASH', 'CREDIT_CARD', 'DEBIT_CARD', 'TRANSFER', 'OTHER', 'CREDIT']),
  amount: z.string(),
  term_days: z.number().int().min(0).optional(),
});

// The company that issues, its RUC and the sale's establishment and emission point
export const SaleConfirmedMessageSchema = z.object({
  event_id: z.string().uuid(),
  event_type: z.literal('SaleConfirmed'),
  schema_version: z.literal(1),
  tenant_id: z.string().uuid(),
  aggregate_id: z.number(),
  occurred_at: TimestampSchema,
  payload: z.object({
    sale_id: z.number(),
    sale_number: z.string().nullable(),
    // The branch in faclab-core: /api/v1/invoices filters by it
    branch_id: z.number().int().positive(),
    source: z.string(),
    issuer_ruc: z.string().regex(/^\d{13}$/),
    establishment_code: SriCodeSchema,
    establishment_address: z.string().nullable(),
    emission_point_code: SriCodeSchema,
    subtotal: z.string(),
    total_discount: z.string(),
    total: z.string(),
    customer: SaleConfirmedCustomerSchema.nullable(),
    items: z.array(SaleConfirmedItemSchema),
    payments: z.array(SaleConfirmedPaymentSchema),
  }),
});

export type SaleConfirmedMessage = z.infer<typeof SaleConfirmedMessageSchema>;

const CreditNoteItemSchema = z.object({
  product_id: z.number(),
  sku: z.string().nullable(),
  construction_material_code: z.string().nullable(),
  product_name: z.string().nullable(),
  quantity: QuantityTextSchema,
  unit_price: z.string(),
  tax_code: z.enum(IVA_CODE_KEYS),
  invoice_discount: z.string(),
  invoice_base: z.string(),
  invoice_tax: z.string(),
});

// What to credit and from where; the buyer and the invoice's number come from the invoice
export const CreditNoteRequestedMessageSchema = z.object({
  event_id: z.string().uuid(),
  event_type: z.literal('CreditNoteRequested'),
  schema_version: z.literal(1),
  tenant_id: z.string().uuid(),
  aggregate_id: z.number(),
  occurred_at: TimestampSchema,
  payload: z.object({
    credit_note_id: z.number(),
    sale_id: z.number(),
    invoice_id: z.string().uuid(),
    refund_id: z.number().nullable(),
    refund_number: z.string().nullable(),
    // The sale's branch in faclab-core: /api/v1/invoices filters by it
    branch_id: z.number().int().positive(),
    issuer_ruc: z.string().regex(/^\d{13}$/),
    establishment_code: SriCodeSchema,
    establishment_address: z.string().nullable(),
    emission_point_code: SriCodeSchema,
    reason: z.string().min(1),
    subtotal: z.string(),
    tax: z.string(),
    total: z.string(),
    items: z.array(CreditNoteItemSchema).min(1),
  }),
});

export type CreditNoteRequestedMessage = z.infer<typeof CreditNoteRequestedMessageSchema>;
