import { DomainError } from './errors.js';
import { Money } from './money.js';

export type LedgerDirection = 'DEBIT' | 'CREDIT';

export interface LedgerEntryProps {
  id: string;
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  createdAt: Date;
}

// Lançamento imutável do ledger. Só existe se a aritmética fecha:
// balanceBefore ± money === balanceAfter.
export class LedgerEntry {
  private constructor(
    public readonly id: string,
    public readonly walletId: string,
    public readonly transactionId: string,
    public readonly direction: LedgerDirection,
    public readonly money: Money,
    public readonly balanceBefore: Money,
    public readonly balanceAfter: Money,
    public readonly createdAt: Date,
  ) {}

  static create(props: LedgerEntryProps): LedgerEntry {
    const { money, balanceBefore, balanceAfter, direction } = props;

    if (money.currency !== balanceBefore.currency || money.currency !== balanceAfter.currency) {
      throw new DomainError('CURRENCY_MISMATCH', 'lançamento com moedas diferentes');
    }
    if (!money.isPositive()) {
      throw new DomainError('INVALID_AMOUNT', 'lançamento precisa ter valor positivo');
    }

    const esperado =
      direction === 'DEBIT' ? balanceBefore.subtract(money) : balanceBefore.add(money);
    if (!esperado.equals(balanceAfter)) {
      throw new DomainError('LEDGER_ARITHMETIC_MISMATCH', 'before ± valor não resulta em after');
    }

    return new LedgerEntry(
      props.id,
      props.walletId,
      props.transactionId,
      direction,
      money,
      balanceBefore,
      balanceAfter,
      props.createdAt,
    );
  }
}