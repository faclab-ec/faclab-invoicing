import { IvaCode } from './sri-catalogs';

/**
 * `SaleData.source` of the test invoice of the onboarding (S8.5): it goes through the whole
 * pipeline against the SRI's test environment but isn't a sale of faclab-core, so its result is
 * not published and it is forgotten when the company goes to production.
 */
export const ONBOARDING_SALE_SOURCE = 'onboarding';

/**
 * Who issues the invoice of a sale and from where, as `sales.confirmed` says: the company
 * (faclab-core tenant), its RUC and the establishment and emission point of the sale.
 */
export interface IssuingPoint {
  tenantId: string;
  // The RUC of the company in faclab-core; null only in documents stored from messages before
  // S2.8, which didn't say it
  issuerRuc: string | null;
  establishment: string;
  emissionPoint: string;
  // dirEstablecimiento; null when the branch has no address
  establishmentAddress: string | null;
  // The branch's id in faclab-core (S6.3): the public API filters by it. Every message carries it;
  // documents stored before S6.3 don't
  branchId?: number | null;
}

/**
 * The confirmed sale as faclab-core sends it in `sales.confirmed` (the payload of the contracts in
 * contracts/events/sales.confirmed/, without the issuing point). The invoice keeps it until its XML
 * is built, so it can wait for the issuer to be ready.
 */
export interface SaleData {
  sale_id: number;
  source: string;
  subtotal: string;
  total_discount: string;
  total: string;
  customer: {
    id: number;
    name: string;
    tax_id: string;
    tax_type: 'RUC' | 'NATIONAL_ID' | 'PASSPORT' | 'FOREIGN_ID';
    email: string | null;
    phone: string | null;
    address: string | null;
  } | null;
  items: {
    product_id: number;
    sku: string | null;
    construction_material_code?: string | null;
    product_name: string | null;
    // Decimal text in every message; invoices stored before S5.1 keep a number
    quantity: number | string;
    unit_price: string;
    discount: string;
    tax_code: IvaCode;
    tax_amount: string;
    subtotal: string;
    invoice_discount: string;
    invoice_base: string;
    invoice_tax: string;
  }[];
  payments: {
    method: 'CASH' | 'CREDIT_CARD' | 'DEBIT_CARD' | 'TRANSFER' | 'OTHER' | 'CREDIT';
    amount: string;
    // Days the customer has to pay a CREDIT payment: the pago's plazo (S5.5)
    term_days?: number;
  }[];
}
