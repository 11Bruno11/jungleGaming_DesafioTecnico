import Decimal from 'decimal.js';

import { DomainError } from './errors.js';

export interface MoneyProps {
  amount: string; // decimal em string, ex.: "25.00"
  currency: string; // ISO-4217
}

// Sem sinal: valores negativos são rejeitados na entrada.
// Até 17 dígitos inteiros + 2 casas = cabe em numeric(19,2).
const AMOUNT_PATTERN = /^(0|[1-9]\d{0,16})(\.\d{1,2})?$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;

// Precisão larga para que nenhuma operação entre valores de numeric(19,2) arredonde.
const D = Decimal.clone({ precision: 40 });

export class Money {
  private constructor(
    private readonly value: Decimal,
    public readonly currency: string,
  ) {}

  static from({ amount, currency }: MoneyProps): Money {
    if (typeof amount !== 'string' || !AMOUNT_PATTERN.test(amount)) {
      throw new DomainError(
        'INVALID_AMOUNT',
        'amount deve ser decimal sem sinal, com até 2 casas e até 17 dígitos inteiros',
      );
    }
    if (typeof currency !== 'string' || !CURRENCY_PATTERN.test(currency)) {
      throw new DomainError('INVALID_CURRENCY', 'currency deve ser ISO-4217 (3 letras maiúsculas)');
    }
    return new Money(new D(amount), currency);
  }

  static zero(currency: string): Money {
    return Money.from({ amount: '0.00', currency });
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return this.create(this.value.plus(other.value));
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return this.create(this.value.minus(other.value));
  }

  negate(): Money {
    return this.create(this.value.negated());
  }

  isZero(): boolean {
    return this.value.isZero();
  }

  isPositive(): boolean {
    return this.value.gt(0);
  }

  isNegative(): boolean {
    return this.value.lt(0);
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.value.lt(other.value);
  }

  equals(other: Money): boolean {
    return this.currency === other.currency && this.value.eq(other.value);
  }

  toJSON(): MoneyProps {
    return { amount: this.toString(), currency: this.currency };
  }

  toString(): string {
    return this.value.toFixed(2);
  }

  // Nova instância sempre: Money é imutável.
  // Zero é normalizado para positivo, para não existir -0.00.
  private create(value: Decimal): Money {
    return new Money(value.isZero() ? new D(0) : value, this.currency);
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new DomainError('CURRENCY_MISMATCH', 'operação entre moedas diferentes');
    }
  }
}