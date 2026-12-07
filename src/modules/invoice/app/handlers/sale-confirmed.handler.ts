import { SaleConfirmedMessage } from '../../infra/messaging/schemas';
import { ReceivedSale, ReceiveSaleCommand } from '../commands/receive-sale';

/** The sale and who issues it: the company, its RUC and the sale's establishment and emission point */
export function toReceivedSale(message: SaleConfirmedMessage): ReceivedSale {
  const {
    sale_number: _number,
    branch_id,
    issuer_ruc,
    establishment_code,
    establishment_address,
    emission_point_code,
    ...sale
  } = message.payload;
  return {
    eventId: message.event_id,
    requestedAt: message.occurred_at,
    point: {
      tenantId: message.tenant_id.toLowerCase(),
      issuerRuc: issuer_ruc,
      establishment: establishment_code,
      emissionPoint: emission_point_code,
      establishmentAddress: establishment_address,
      branchId: branch_id,
    },
    sale,
  };
}

/** Stores the sale for invoicing; the offset is committed once it is saved */
export class SaleConfirmedHandler {
  constructor(private receiveSaleCommand: ReceiveSaleCommand) {}

  async handle(message: SaleConfirmedMessage): Promise<void> {
    await this.receiveSaleCommand.execute(toReceivedSale(message));
  }
}
