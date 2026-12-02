import { DomainError } from './errors.js';
import { LedgerEntry } from './ledger-entry.js';
import { Money } from './money.js';

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface MovementProps {
  transactionId: string;
  entryId: string;
  amount: Money;
  now: Date;
}

// Aggregate root. Não fala com banco: devolve o lançamento, e quem persiste
// grava saldo, ledger e transação juntos, numa única transação SQL.
export class Wallet {
  private constructor(
    public readonly id: string,
    public readonly playerId: string,
    public readonly currency: string,
    private _balance: Money,
    private _version: number,
    public readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  static open(props: { id: string; playerId: string; initialBalance: Money; now?: Date }): Wallet {
    if (props.initialBalance.isNegative()) {
      throw new DomainError('INVALID_AMOUNT', 'saldo inicial não pode ser negativo');
    }
    const now = props.now ?? new Date();
    return new Wallet(
      props.id,
      props.playerId,
      props.initialBalance.currency,
      props.initialBalance,
      1,
      now,
      now,
    );
  }

  // Reconstrói o estado persistido sem revalidar regras de movimentação.
  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  debit(movimento: MovementProps): LedgerEntry {
    this.assertMovimento(movimento.amount);
    if (this._balance.isLessThan(movimento.amount)) {
      throw new DomainError('INSUFFICIENT_FUNDS', 'saldo insuficiente');
    }
    return this.aplicar('DEBIT', movimento, this._balance.subtract(movimento.amount));
  }

  credit(movimento: MovementProps): LedgerEntry {
    this.assertMovimento(movimento.amount);
    return this.aplicar('CREDIT', movimento, this._balance.add(movimento.amount));
  }

  // Cria o lançamento antes de mudar o estado: se a aritmética falhar,
  // a wallet continua intacta.
  private aplicar(
    direction: 'DEBIT' | 'CREDIT',
    movimento: MovementProps,
    novoSaldo: Money,
  ): LedgerEntry {
    const lancamento = LedgerEntry.create({
      id: movimento.entryId,
      walletId: this.id,
      transactionId: movimento.transactionId,
      direction,
      money: movimento.amount,
      balanceBefore: this._balance,
      balanceAfter: novoSaldo,
      createdAt: movimento.now,
    });

    this._balance = novoSaldo;
    this._version += 1; // só incrementa quando o saldo muda
    this._updatedAt = movimento.now;
    return lancamento;
  }

  private assertMovimento(amount: Money): void {
    if (amount.currency !== this.currency) {
      throw new DomainError('CURRENCY_MISMATCH', 'moeda da operação diferente da wallet');
    }
    if (!amount.isPositive()) {
      throw new DomainError('INVALID_AMOUNT', 'movimentação precisa ter valor positivo');
    }
  }
}