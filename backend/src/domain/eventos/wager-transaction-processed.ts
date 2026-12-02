import type { DinheiroProps } from '../dinheiro.js';
import { TipoAposta } from '../transacao-aposta.js';
import {
  EventoIntegracao,
  type PropriedadesEventoIntegracao,
} from './evento-integracao.js';

export interface WagerTransactionProcessedData {
  transactionId: string;
  walletId: string;
  playerId: string;
  type: TipoAposta;
  amount: DinheiroProps;
  processedAt: string;
}

export class WagerTransactionProcessed extends EventoIntegracao<WagerTransactionProcessedData> {
  readonly eventType = 'WagerTransactionProcessed';
  readonly version = 1;

  constructor(
    propriedades: PropriedadesEventoIntegracao<WagerTransactionProcessedData>,
  ) {
    super(propriedades);
  }
}