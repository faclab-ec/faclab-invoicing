import { Pool, PoolClient } from 'pg';
import { validate as isUuid } from 'uuid';

import { withTransaction } from '#/shared/infra/database';

import { Certificate } from '../../domain/certificate';
import {
  CertificateRepository,
  SelectedCertificate,
  SigningCertificates,
} from '../../domain/repository';
import { CertificateRow, fromCertificateRow, toCertificateRow } from './certificate.mapper';

// Every query names the company: a certificate of another one is never read nor deleted. Only
// listSelected, for the expiry report, reads every company's
export class PgCertificateRepository implements CertificateRepository, SigningCertificates {
  constructor(private readonly pool: Pool) {}

  async listSelected(): Promise<SelectedCertificate[]> {
    // One per company at most: the one its issuer selected (fk_issuers_signing_cert_tenant)
    const result = await this.pool.query<{
      tenant_id: string;
      certificate_id: string;
      valid_to: Date;
    }>(
      `SELECT i.tenant_id, c.id AS certificate_id, c.valid_to
       FROM issuers i
       JOIN certificates c ON c.tenant_id = i.tenant_id AND c.id = i.signing_cert_id
       ORDER BY c.valid_to, i.tenant_id`,
    );
    return result.rows.map((row) => ({
      tenantId: row.tenant_id,
      certificateId: row.certificate_id,
      validTo: row.valid_to,
    }));
  }

  async save(certificate: Certificate): Promise<Certificate> {
    await upsertCertificate(this.pool, certificate);
    return certificate;
  }

  async saveAndSelect(certificate: Certificate, previousId: string | null): Promise<boolean> {
    return withTransaction(this.pool, async (client) => {
      // The certificate first: the issuer's foreign key points at it
      await upsertCertificate(client, certificate);
      const result = await client.query(
        `UPDATE issuers SET signing_cert_id = $2, updated_at = now()
         WHERE tenant_id = $1 AND signing_cert_id IS NOT DISTINCT FROM $3`,
        [certificate.tenantId, certificate.id, previousId],
      );
      return result.rowCount === 1;
    });
  }

  async findById(tenantId: string, id: string): Promise<Certificate | null> {
    // Not a uuid: no certificate has it (and the query would fail on the cast)
    if (!isUuid(id)) return null;
    const result = await this.pool.query<CertificateRow>(
      'SELECT * FROM certificates WHERE tenant_id = $1 AND id = $2',
      [tenantId, id],
    );
    return result.rows[0] ? fromCertificateRow(result.rows[0]) : null;
  }

  async findAll(tenantId: string): Promise<Certificate[]> {
    const result = await this.pool.query<CertificateRow>(
      'SELECT * FROM certificates WHERE tenant_id = $1 ORDER BY uploaded_at DESC, id',
      [tenantId],
    );
    return result.rows.map(fromCertificateRow);
  }

  async delete(tenantId: string, id: string): Promise<void> {
    if (!isUuid(id)) return;
    await this.pool.query('DELETE FROM certificates WHERE tenant_id = $1 AND id = $2', [
      tenantId,
      id,
    ]);
  }
}

async function upsertCertificate(db: Pool | PoolClient, certificate: Certificate): Promise<void> {
  const row = toCertificateRow(certificate);
  // The company of a certificate never changes: an update only applies within it
  await db.query(
    `INSERT INTO certificates (
       id, tenant_id, serial_number, subject, issuer, tax_ids, valid_from, valid_to, file_name,
       p12_ciphertext, password_ciphertext, uploaded_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (id) DO UPDATE SET
       serial_number = EXCLUDED.serial_number,
       subject = EXCLUDED.subject,
       issuer = EXCLUDED.issuer,
       tax_ids = EXCLUDED.tax_ids,
       valid_from = EXCLUDED.valid_from,
       valid_to = EXCLUDED.valid_to,
       file_name = EXCLUDED.file_name,
       p12_ciphertext = EXCLUDED.p12_ciphertext,
       password_ciphertext = EXCLUDED.password_ciphertext,
       uploaded_at = EXCLUDED.uploaded_at
     WHERE certificates.tenant_id = EXCLUDED.tenant_id`,
    [
      row.id,
      row.tenant_id,
      row.serial_number,
      row.subject,
      row.issuer,
      row.tax_ids,
      row.valid_from,
      row.valid_to,
      row.file_name,
      row.p12_ciphertext,
      row.password_ciphertext,
      row.uploaded_at,
    ],
  );
}
