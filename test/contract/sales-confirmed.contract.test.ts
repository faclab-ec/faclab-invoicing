import { DOMParser } from '@xmldom/xmldom';
import { describe, expect, it } from 'vitest';

import { toReceivedSale } from '#/modules/invoice/app/handlers/sale-confirmed.handler';
import { Invoice } from '#/modules/invoice/domain/invoice';
import { SaleConfirmedMessageSchema } from '#/modules/invoice/infra/messaging/schemas';

import {
  InMemoryInvoiceRepository,
  makeCertificate,
  makeConfig,
  prepareCommand,
  readinessStub,
} from '../helpers';
import { loadExamples } from './contracts';

// What faclab-core publishes, as the examples of its contract show it
const examples = loadExamples('sales.confirmed');
// The company of the examples and its RUC: its issuer invoices them
const EXAMPLES_TENANT = '6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f';
const EXAMPLES_RUC = '1799999990001';

type XmlDocument = ReturnType<DOMParser['parseFromString']>;

async function invoiceOf(example: unknown): Promise<Invoice> {
  const message = SaleConfirmedMessageSchema.parse(example);
  const { point, sale, requestedAt } = toReceivedSale(message);
  const repo = new InMemoryInvoiceRepository();
  const invoice = Invoice.receive('inv-1', point, sale, new Date(), requestedAt);
  await repo.createInvoice(invoice);
  const ready = readinessStub({
    [EXAMPLES_TENANT]: {
      config: makeConfig({ tenantId: EXAMPLES_TENANT, taxId: EXAMPLES_RUC }),
      certificate: makeCertificate({ tenantId: EXAMPLES_TENANT, taxIds: [EXAMPLES_RUC] }),
    },
  });

  // With the real XSD: every example has to build an invoice the SRI's schema accepts
  await prepareCommand(ready, repo).execute(invoice);
  return invoice;
}

async function invoiceXml(example: unknown): Promise<XmlDocument> {
  const invoice = await invoiceOf(example);
  return new DOMParser().parseFromString(invoice.requireXml(), 'text/xml');
}

function texts(doc: XmlDocument, tag: string): string[] {
  return Array.from(doc.getElementsByTagName(tag)).map((node) => node.textContent ?? '');
}

/** Elements without content: the SRI schema rejects every one of them */
function emptyElements(doc: XmlDocument): string[] {
  return Array.from(doc.getElementsByTagName('*'))
    .filter((node) => !node.textContent?.trim())
    .map((node) => node.nodeName);
}

const itemsOf = (example: Record<string, unknown>) =>
  (example.payload as { items: Record<string, unknown>[] }).items;

const payloadOf = (example: Record<string, unknown>) => example.payload as Record<string, unknown>;

describe('sales.confirmed contract', () => {
  it('has the edge cases faclab-core must be able to send', () => {
    expect(Object.keys(examples)).toEqual(
      expect.arrayContaining([
        'full-customer',
        'customer-without-contact',
        'final-consumer',
        'product-without-sku',
        'branch-without-address',
        'construction-material',
        'decimal-quantity',
        'credit-sale',
        'api-sale',
      ]),
    );
  });

  it.each(Object.keys(examples))('%s is accepted and builds a complete invoice', async (name) => {
    const doc = await invoiceXml(examples[name]);

    expect(emptyElements(doc)).toEqual([]);
    expect(Array.from(doc.getElementsByTagName('*')).map((node) => node.textContent)).not.toEqual(
      expect.arrayContaining(['null', 'undefined']),
    );
    for (const tag of [
      'tipoIdentificacionComprador',
      'razonSocialComprador',
      'identificacionComprador',
    ]) {
      expect(texts(doc, tag)).toHaveLength(1);
    }
    expect(texts(doc, 'descripcion')).toHaveLength(itemsOf(examples[name]).length);
  });

  it('puts the contact data the customer has in infoAdicional', async () => {
    const doc = await invoiceXml(examples['full-customer']);

    const fields = Array.from(doc.getElementsByTagName('campoAdicional')).map((node) =>
      node.getAttribute('nombre'),
    );
    expect(fields).toEqual(['Dirección', 'Telefono', 'Email']);
  });

  it('invoices a customer without email, phone or address', async () => {
    const doc = await invoiceXml(examples['customer-without-contact']);

    expect(texts(doc, 'razonSocialComprador')).toEqual(['María Quishpe']);
    expect(texts(doc, 'identificacionComprador')).toEqual(['1710034065']);
    // An empty infoAdicional breaks the SRI schema: it must not be there at all
    expect(doc.getElementsByTagName('infoAdicional')).toHaveLength(0);
  });

  it('invoices a final consumer with the values the SRI requires', async () => {
    const doc = await invoiceXml(examples['final-consumer']);

    expect(texts(doc, 'tipoIdentificacionComprador')).toEqual(['07']);
    expect(texts(doc, 'identificacionComprador')).toEqual(['9999999999999']);
    expect(texts(doc, 'razonSocialComprador')).toEqual(['CONSUMIDOR FINAL']);
    expect(doc.getElementsByTagName('infoAdicional')).toHaveLength(0);
  });

  it('leaves out codigoAuxiliar without a SKU and names a product that no longer exists', async () => {
    const doc = await invoiceXml(examples['product-without-sku']);

    expect(doc.getElementsByTagName('codigoAuxiliar')).toHaveLength(0);
    expect(texts(doc, 'descripcion')).toEqual(['Corte de tubo PVC a medida', 'Producto 106']);
    expect(texts(doc, 'campoAdicional')).toEqual(['ventas@eltornillo.ec']);
  });
});

describe('sales.confirmed: who issues and from where', () => {
  it.each(Object.keys(examples))(
    '%s is invoiced by its company, at the establishment and emission point of the message',
    async (name) => {
      const payload = payloadOf(examples[name]) as Record<string, string | null>;
      const invoice = await invoiceOf(examples[name]);
      const doc = new DOMParser().parseFromString(invoice.requireXml(), 'text/xml');

      expect(invoice.tenantId).toBe(examples[name].tenant_id);
      expect(texts(doc, 'ruc')).toEqual([payload.issuer_ruc]);
      expect(texts(doc, 'estab')).toEqual([payload.establishment_code]);
      expect(texts(doc, 'ptoEmi')).toEqual([payload.emission_point_code]);
      expect(texts(doc, 'dirEstablecimiento')).toEqual(
        payload.establishment_address === null ? [] : [payload.establishment_address],
      );
      // The access code carries the same RUC, establishment and emission point
      const code = invoice.requireAccessCode().value;
      expect(code.slice(10, 23)).toBe(payload.issuer_ruc);
      expect(code.slice(24, 30)).toBe(
        `${payload.establishment_code}${payload.emission_point_code}`,
      );
    },
  );

  it('rejects a message without its company', () => {
    const { tenant_id: _, ...withoutTenant } = examples['full-customer'];

    expect(SaleConfirmedMessageSchema.safeParse(withoutTenant).success).toBe(false);
  });
});

describe('sales.confirmed: construction materials', () => {
  it('writes the code of a material in codigoAuxiliar and the SKU of the rest', async () => {
    const doc = await invoiceXml(examples['construction-material']);

    expect(texts(doc, 'codigoAuxiliar')).toEqual(['F010401', 'MART-16OZ']);
    expect(texts(doc, 'codigoPrincipal')).toEqual(['104', '101']);
  });

  it('writes the SKU of a line whose code is null', async () => {
    expect(itemsOf(examples['customer-without-contact'])[0].construction_material_code).toBeNull();

    const doc = await invoiceXml(examples['customer-without-contact']);

    expect(texts(doc, 'codigoAuxiliar')).toEqual(['CEM-GU-50']);
  });

  it('copies a code it does not know: the SRI may add one before faclab-core is here', async () => {
    const example = structuredClone(examples['construction-material']);
    itemsOf(example)[0].construction_material_code = 'F010999';

    const doc = await invoiceXml(example);

    expect(texts(doc, 'codigoAuxiliar')).toEqual(['F010999', 'MART-16OZ']);
  });

  it('rejects a line without the field', () => {
    const example = structuredClone(examples['full-customer']);
    delete itemsOf(example)[0].construction_material_code;

    expect(SaleConfirmedMessageSchema.safeParse(example).success).toBe(false);
  });
});

describe('sales.confirmed: decimal quantities', () => {
  it('writes 2.5 m of cable and 1.25 kg of nails as decimal text the XSD takes', async () => {
    const doc = await invoiceXml(examples['decimal-quantity']);

    expect(texts(doc, 'cantidad')).toEqual(['2.5', '1.25']);
    expect(texts(doc, 'precioUnitario')).toEqual(['0.85', '3.4']);
    // The amounts are faclab-core's, rounded to cents
    expect(texts(doc, 'precioTotalSinImpuesto')).toEqual(['2.13', '4.25']);
    expect(texts(doc, 'importeTotal')).toEqual(['7.34']);
  });

  it('writes a whole quantity without decimals', async () => {
    const doc = await invoiceXml(examples['full-customer']);

    expect(texts(doc, 'cantidad')).toEqual(['2', '3', '1']);
  });

  it('rejects a quantity sent as a JSON number', () => {
    const example = structuredClone(examples['decimal-quantity']);
    itemsOf(example)[0].quantity = 2.5;

    expect(SaleConfirmedMessageSchema.safeParse(example).success).toBe(false);
  });

  it('rejects more decimals than the SRI takes', () => {
    const example = structuredClone(examples['decimal-quantity']);
    itemsOf(example)[0].quantity = '2.5000001';

    expect(SaleConfirmedMessageSchema.safeParse(example).success).toBe(false);
  });
});

describe('sales.confirmed: sales on credit', () => {
  it('writes what the customer owes as formaPago 20 with its plazo in days', async () => {
    const doc = await invoiceXml(examples['credit-sale']);

    expect(texts(doc, 'formaPago')).toEqual(['01', '20']);
    expect(texts(doc, 'total').slice(-2)).toEqual(['6.79', '20.00']);
    expect(texts(doc, 'plazo')).toEqual(['30']);
    expect(texts(doc, 'unidadTiempo')).toEqual(['dias']);
  });

  it('writes no plazo for the payments that are not on credit', async () => {
    const doc = await invoiceXml(examples['full-customer']);

    expect(texts(doc, 'plazo')).toEqual([]);
  });

  it('rejects terms sent as text', () => {
    const example = structuredClone(examples['credit-sale']);
    (example.payload as { payments: Record<string, unknown>[] }).payments[1].term_days = '30';

    expect(SaleConfirmedMessageSchema.safeParse(example).success).toBe(false);
  });
});

describe('sales.confirmed: the public API (S6.3)', () => {
  it("keeps the sale's branch in faclab-core, apart from the sale", () => {
    const received = toReceivedSale(SaleConfirmedMessageSchema.parse(examples['api-sale']));

    expect(received.point.branchId).toBe(2);
    expect(received.sale).not.toHaveProperty('branch_id');
    // A sale an integration client made through faclab-core's /api/v1/sales
    expect(received.sale.source).toBe('api');
  });

  it.each([
    ['without the branch', undefined],
    ['with a null branch', null],
  ])('rejects a message %s', (_case, branchId) => {
    const example = structuredClone(examples['full-customer']);
    payloadOf(example).branch_id = branchId;

    expect(SaleConfirmedMessageSchema.safeParse(example).success).toBe(false);
  });
});

describe('sales.confirmed versions', () => {
  it('rejects a message without schema_version, so it is kept as a dead letter', () => {
    const { schema_version: _, ...withoutVersion } = examples['full-customer'];

    expect(SaleConfirmedMessageSchema.safeParse(withoutVersion).success).toBe(false);
  });

  it.each([2, 3])('rejects schema_version %s, which it does not know', (version) => {
    const result = SaleConfirmedMessageSchema.safeParse({
      ...examples['full-customer'],
      schema_version: version,
    });

    expect(result.success).toBe(false);
  });

  it('rejects a time without its UTC suffix', () => {
    const result = SaleConfirmedMessageSchema.safeParse({
      ...examples['full-customer'],
      occurred_at: '2026-10-15T15:04:05.123456',
    });

    expect(result.success).toBe(false);
  });
});
