import {
  EventoIntegracao,
  type PropriedadesEventoIntegracao,
} from './evento-integracao.js';

export interface WagerTransactionRejectedData {
  transactionId: string;
  walletId: string;
  playerId: string;
  failureCode: string;
  rejectedAt: string;
}

export class WagerTransactionRejected extends EventoIntegracao<WagerTransactionRejectedData> {
  readonly eventType = 'WagerTransactionRejected';
  readonly version = 1;

  constructor(
    propriedades: PropriedadesEventoIntegracao<WagerTransactionRejectedData>,
  ) {
    super(propriedades);
  }
}