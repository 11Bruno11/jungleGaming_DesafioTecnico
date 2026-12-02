import type { DinheiroProps } from '../dinheiro.js';
import type { DirecaoLancamento } from '../lancamento-razao.js';
import {
  EventoIntegracao,
  type PropriedadesEventoIntegracao,
} from './evento-integracao.js';

export interface WalletBalanceChangedData {
  walletId: string;
  transactionId: string;
  direction: DirecaoLancamento;
  money: DinheiroProps;
  balanceBefore: DinheiroProps;
  balanceAfter: DinheiroProps;
  walletVersion: number;
}

export class WalletBalanceChanged extends EventoIntegracao<WalletBalanceChangedData> {
  readonly eventType = 'WalletBalanceChanged';
  readonly version = 1;

  constructor(propriedades: PropriedadesEventoIntegracao<WalletBalanceChangedData>) {
    super(propriedades);
  }
}