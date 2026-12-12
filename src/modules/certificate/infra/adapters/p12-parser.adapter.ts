import { certificateTaxIds, formatRfc4514, parseP12 } from '#/shared/infra/p12';
import { logger } from '#/shared/logger';

import { certificateFileInvalid, certificatePasswordInvalid } from '../../app/certificate.commands';
import { P12Metadata, P12ParserPort } from '../../domain/ports';

// What node-forge says when the password doesn't open the file: the MAC doesn't match or, in a
// file without a MAC, a bag can't be decrypted
const WRONG_PASSWORD =
  /MAC could not be verified|wrong password|Failed to decrypt PKCS#12 SafeContents/i;

/**
 * Reads an uploaded .p12. node-forge's errors (in English, about ASN.1 and DER) become the two
 * cases a person can act on: the password is wrong, or the file isn't a certificate (QA FQA-H-11)
 */
export class P12ParserAdapter implements P12ParserPort {
  parse(buffer: Buffer, password: string): P12Metadata {
    let certificate;
    try {
      ({ certificate } = parseP12(buffer, password));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.info(
        { 'event.name': 'certificate.upload.unreadable', reason },
        'Uploaded certificate could not be read',
      );
      throw WRONG_PASSWORD.test(reason) ? certificatePasswordInvalid() : certificateFileInvalid();
    }

    return {
      serialNumber: BigInt('0x' + certificate.serialNumber).toString(),
      subject: formatRfc4514(certificate.subject.attributes),
      issuer: formatRfc4514(certificate.issuer.attributes),
      taxIds: certificateTaxIds(certificate),
      validFrom: certificate.validity.notBefore,
      validTo: certificate.validity.notAfter,
    };
  }
}
