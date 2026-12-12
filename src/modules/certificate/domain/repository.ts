import { Certificate } from './certificate';

/** The certificate a company's issuer signs with */
export interface SelectedCertificate {
  tenantId: string;
  certificateId: string;
  validTo: Date;
}

/** The certificates the issuers sign with, across companies (the expiry report) */
export interface SigningCertificates {
  listSelected(): Promise<SelectedCertificate[]>;
}

/** A company's certificates: another company's id is not found */
export interface CertificateRepository {
  save(certificate: Certificate): Promise<Certificate>;
  /**
   * Saves a new certificate and, in the same transaction, makes it the one its company's issuer
   * signs with, as long as the issuer still has `previousId` (null: none). Returns whether it was
   * selected: a profile saved meanwhile keeps its own choice.
   */
  saveAndSelect(certificate: Certificate, previousId: string | null): Promise<boolean>;
  findById(tenantId: string, id: string): Promise<Certificate | null>;
  findAll(tenantId: string): Promise<Certificate[]>;
  delete(tenantId: string, id: string): Promise<void>;
}
