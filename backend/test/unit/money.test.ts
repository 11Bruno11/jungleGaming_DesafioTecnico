import { describe, expect, test } from 'bun:test';

import { DomainError } from '../../src/domain/errors.js';
import { Money } from '../../src/domain/money.js';

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof DomainError ? error.code : 'ERRO_INESPERADO';
  }
  return undefined;
}

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
const usd = (amount: string) => Money.from({ amount, currency: 'USD' });

describe('Money.from', () => {
  test('aceita valor com 2 casas', () => {
    expect(brl('25.00').toString()).toBe('25.00');
  });

  test('normaliza para 2 casas', () => {
    expect(brl('25').toString()).toBe('25.00');
    expect(brl('25.5').toString()).toBe('25.50');
  });

  test('aceita o maior valor que cabe em numeric(19,2)', () => {
    expect(brl('99999999999999999.99').toString()).toBe('99999999999999999.99');
  });

  test.each([
    '25.005', '1e3', '1E3', 'NaN', 'Infinity', '', ' ', 'abc',
    '1,50', '.5', '5.', '-5.00', '+5.00', '100000000000000000.00',
  ])('rejeita amount inválido: %p', (amount) => {
    expect(codeOf(() => brl(amount))).toBe('INVALID_AMOUNT');
  });

  test('rejeita amount que não é string', () => {
    const entrada = { amount: 25 as unknown as string, currency: 'BRL' };
    expect(codeOf(() => Money.from(entrada))).toBe('INVALID_AMOUNT');
  });

  test.each(['brl', 'BR', 'BRLL', '', 'B1L'])('rejeita moeda inválida: %p', (currency) => {
    expect(codeOf(() => Money.from({ amount: '1.00', currency }))).toBe('INVALID_CURRENCY');
  });
});

describe('Money aritmética', () => {
  test('soma é exata (0.10 + 0.20 = 0.30)', () => {
    expect(brl('0.10').add(brl('0.20')).toString()).toBe('0.30');
  });

  test('subtração', () => {
    expect(brl('100.00').subtract(brl('80.00')).toString()).toBe('20.00');
  });

  test('subtração pode ficar negativa internamente', () => {
    const result = brl('10.00').subtract(brl('25.00'));
    expect(result.isNegative()).toBe(true);
    expect(result.toString()).toBe('-15.00');
  });

  test('negate inverte o sinal', () => {
    expect(brl('25.00').negate().toString()).toBe('-25.00');
  });

  test('zero negado continua 0.00 (sem -0.00)', () => {
    expect(Money.zero('BRL').negate().toString()).toBe('0.00');
  });

  test('é imutável: operações retornam nova instância', () => {
    const original = brl('10.00');
    const result = original.add(brl('5.00'));
    expect(original.toString()).toBe('10.00');
    expect(result).not.toBe(original);
  });

  test('moedas diferentes lançam CURRENCY_MISMATCH', () => {
    expect(codeOf(() => brl('1.00').add(usd('1.00')))).toBe('CURRENCY_MISMATCH');
    expect(codeOf(() => brl('1.00').subtract(usd('1.00')))).toBe('CURRENCY_MISMATCH');
    expect(codeOf(() => brl('1.00').isLessThan(usd('1.00')))).toBe('CURRENCY_MISMATCH');
  });
});

describe('Money comparações', () => {
  test('isZero, isPositive, isNegative', () => {
    expect(Money.zero('BRL').isZero()).toBe(true);
    expect(brl('0.01').isPositive()).toBe(true);
    expect(brl('0.00').isPositive()).toBe(false);
    expect(brl('1.00').negate().isNegative()).toBe(true);
  });

  test('isLessThan', () => {
    expect(brl('79.99').isLessThan(brl('80.00'))).toBe(true);
    expect(brl('80.00').isLessThan(brl('80.00'))).toBe(false);
  });

  test('equals considera valor e moeda', () => {
    expect(brl('10.00').equals(brl('10'))).toBe(true);
    expect(brl('10.00').equals(usd('10.00'))).toBe(false);
  });
});

describe('Money serialização', () => {
  test('toJSON devolve MoneyProps com amount em string', () => {
    expect(brl('25').toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
    expect(JSON.stringify({ money: brl('25') })).toBe('{"money":{"amount":"25.00","currency":"BRL"}}');
  });

  test('zero', () => {
    expect(Money.zero('BRL').toJSON()).toEqual({ amount: '0.00', currency: 'BRL' });
  });
});