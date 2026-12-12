import { IssuerChangeListener } from '#/modules/company-config/domain/readiness';
import { CompanyConfigRepository } from '#/modules/company-config/domain/repository';
import { ConflictError, NotFoundError, UnprocessableError } from '#/shared/errors/app-error';

import { Certificate, taxIdsMatch } from '../domain/certificate';
import { P12ParserPort, SecretCipherPort } from '../domain/ports';
import { CertificateRepository } from '../domain/repository';

export interface UploadCertificateInput {
  fileBuffer: Buffer;
  fileName: string;
  password: string;
}

export interface UploadedCertificate {
  certificate: Certificate;
  // Whether the issuer signs with it from now on: it had none in force (QA FQA-H-12)
  selected: boolean;
}

/** The password doesn't open the .p12 (the one the certification authority gave with the file) */
export function certificatePasswordInvalid(): UnprocessableError {
  return new UnprocessableError(
    'CERTIFICATE_PASSWORD_INVALID',
    "The password doesn't open the certificate",
  );
}

/** The file isn't a PKCS#12 certificate with its private key, or it is damaged */
export function certificateFileInvalid(): UnprocessableError {
  return new UnprocessableError(
    'CERTIFICATE_FILE_INVALID',
    'The file is not a valid .p12 certificate with its private key',
  );
}

/** The certificate names no RUC or cédula: it can't be checked against the issuer */
export function certificateRucUnknown(): UnprocessableError {
  return new UnprocessableError(
    'CERTIFICATE_RUC_UNKNOWN',
    "The certificate doesn't name a RUC or a cédula, so it can't be checked against the issuer's RUC",
  );
}

/** The certificate is of another taxpayer: the SRI would reject what it signs */
export function certificateRucMismatch(taxIds: readonly string[], ruc: string): UnprocessableError {
  return new UnprocessableError(
    'CERTIFICATE_RUC_MISMATCH',
    `The certificate belongs to ${taxIds.join(', ')}, not to the issuer's RUC ${ruc}`,
  );
}

export class UploadCertificateCommand {
  constructor(
    private readonly p12Parser: P12ParserPort,
    private readonly certificateRepository: CertificateRepository,
    private readonly companyConfigRepository: CompanyConfigRepository,
    private readonly cipher: SecretCipherPort,
    private readonly issuerListener: IssuerChangeListener,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(tenantId: string, input: UploadCertificateInput): Promise<UploadedCertificate> {
    // The certificate is checked against the issuer's RUC: the profile comes first
    const config = await this.companyConfigRepository.find(tenantId);
    if (!config) {
      throw new ConflictError(
        'ISSUER_NOT_CONFIGURED',
        'Save the company fiscal profile (PUT /api/company-config) before uploading its certificate',
      );
    }

    // Also checks the password: a wrong one can't open the file
    const metadata = this.p12Parser.parse(input.fileBuffer, input.password);
    const now = this.now();
    if (metadata.validTo.getTime() <= now.getTime()) {
      throw new UnprocessableError(
        'CERTIFICATE_EXPIRED',
        `The certificate expired on ${metadata.validTo.toISOString()}`,
      );
    }
    if (metadata.taxIds.length === 0) throw certificateRucUnknown();
    if (!taxIdsMatch(metadata.taxIds, config.taxId)) {
      throw certificateRucMismatch(metadata.taxIds, config.taxId);
    }

    // The file and its password are saved together, both encrypted
    const certificate = Certificate.create({
      tenantId,
      serialNumber: metadata.serialNumber,
      subject: metadata.subject,
      issuer: metadata.issuer,
      taxIds: metadata.taxIds,
      validFrom: metadata.validFrom,
      validTo: metadata.validTo,
      fileName: input.fileName,
      p12Ciphertext: this.cipher.encryptBytes(input.fileBuffer),
      passwordCiphertext: this.cipher.encrypt(input.password),
    });

    // A company without a certificate in force signs with this one right away; replacing one that
    // still works stays a choice made in the fiscal profile
    const current = config.signingCertId
      ? await this.certificateRepository.findById(tenantId, config.signingCertId)
      : null;
    let selected = false;
    if (!current || current.isExpired(now)) {
      selected = await this.certificateRepository.saveAndSelect(certificate, config.signingCertId);
    } else {
      await this.certificateRepository.save(certificate);
    }
    this.issuerListener.issuerChanged(tenantId);
    return { certificate, selected };
  }
}

export class GetCertificateCommand {
  constructor(private readonly certificateRepository: CertificateRepository) {}

  async execute(tenantId: string, id: string): Promise<Certificate | null> {
    return this.certificateRepository.findById(tenantId, id);
  }
}

export class ListCertificatesCommand {
  constructor(private readonly certificateRepository: CertificateRepository) {}

  async execute(tenantId: string): Promise<Certificate[]> {
    return this.certificateRepository.findAll(tenantId);
  }
}

export class DeleteCertificateCommand {
  constructor(
    private readonly certificateRepository: CertificateRepository,
    private readonly companyConfigRepository: CompanyConfigRepository,
    private readonly issuerListener: IssuerChangeListener,
  ) {}

  async execute(tenantId: string, id: string): Promise<void> {
    const certificate = await this.certificateRepository.findById(tenantId, id);
    if (!certificate) {
      throw new NotFoundError(`Certificate with id ${id} not found`);
    }

    const config = await this.companyConfigRepository.find(tenantId);
    if (config?.signingCertId === id) {
      throw new ConflictError(
        'CERTIFICATE_IN_USE',
        'The certificate is selected in the company config: choose another one first',
      );
    }

    await this.certificateRepository.delete(tenantId, id);
    this.issuerListener.issuerChanged(tenantId);
  }
}
