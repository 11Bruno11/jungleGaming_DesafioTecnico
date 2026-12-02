import {
  EventoIntegracao,
  type PropriedadesEventoIntegracao,
} from './evento-integracao.js';

export interface WagerTransactionPendingReferenceData {
  transactionId: string;
  walletId: string;
  playerId: string;
  externalReferenceId: string;
  pendingAt: string;
}

export class WagerTransactionPendingReference extends EventoIntegracao<WagerTransactionPendingReferenceData> {
  readonly eventType = 'WagerTransactionPendingReference';
  readonly version = 1;

  constructor(
    propriedades: PropriedadesEventoIntegracao<WagerTransactionPendingReferenceData>,
  ) {
    super(propriedades);
  }
}