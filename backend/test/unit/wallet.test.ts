import { describe, expect, test } from 'bun:test';

import { DomainError } from '../../src/domain/errors.js';
import { Money } from '../../src/domain/money.js';
import { Wallet } from '../../src/domain/wallet.js';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
const usd = (amount: string) => Money.from({ amount, currency: 'USD' });

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof DomainError ? error.code : 'ERRO_INESPERADO';
  }
  return undefined;
}

const novaWallet = (saldo = '100.00') =>
  Wallet.open({ id: 'w-1', playerId: 'p-1', initialBalance: brl(saldo) });

describe('Wallet.open', () => {
  test('começa com version 1 e o saldo inicial', () => {
    const wallet = novaWallet('100.00');
    expect(wallet.version).toBe(1);
    expect(wallet.balance.toString()).toBe('100.00');
  });

  test('saldo inicial negativo é rejeitado', () => {
    // Money.from já recusa sinal, então o teste confirma que a Wallet nem é criada
    expect(codeOf(() => brl('-1.00'))).toBe('INVALID_AMOUNT');
  });
});

describe('Wallet.debit', () => {
  test('reduz o saldo, incrementa version e devolve o lançamento', () => {
    const wallet = novaWallet('100.00');
    const lancamento = wallet.debit({ transactionId: 't-1', entryId: 'e-1', amount: brl('30.00'), now: new Date() });

    expect(wallet.balance.toString()).toBe('70.00');
    expect(wallet.version).toBe(2);
    expect(lancamento.direction).toBe('DEBIT');
    expect(lancamento.balanceBefore.toString()).toBe('100.00');
    expect(lancamento.balanceAfter.toString()).toBe('70.00');
  });

  test('saldo insuficiente lança INSUFFICIENT_FUNDS e não altera nada', () => {
    const wallet = novaWallet('10.00');
    const erro = codeOf(() =>
      wallet.debit({ transactionId: 't-1', entryId: 'e-1', amount: brl('25.00'), now: new Date() }),
    );

    expect(erro).toBe('INSUFFICIENT_FUNDS');
    expect(wallet.balance.toString()).toBe('10.00');
    expect(wallet.version).toBe(1);
  });

  test('saldo exatamente igual ao valor é permitido e zera a conta', () => {
    const wallet = novaWallet('80.00');
    wallet.debit({ transactionId: 't-1', entryId: 'e-1', amount: brl('80.00'), now: new Date() });
    expect(wallet.balance.toString()).toBe('0.00');
  });

  test('moeda diferente da wallet lança CURRENCY_MISMATCH', () => {
    const wallet = novaWallet('100.00');
    expect(codeOf(() =>
      wallet.debit({ transactionId: 't-1', entryId: 'e-1', amount: usd('1.00'), now: new Date() }),
    )).toBe('CURRENCY_MISMATCH');
  });
});

describe('Wallet.credit', () => {
  test('aumenta o saldo, incrementa version e devolve o lançamento', () => {
    const wallet = novaWallet('100.00');
    const lancamento = wallet.credit({ transactionId: 't-2', entryId: 'e-2', amount: brl('25.00'), now: new Date() });

    expect(wallet.balance.toString()).toBe('125.00');
    expect(wallet.version).toBe(2);
    expect(lancamento.direction).toBe('CREDIT');
  });
});

describe('Wallet.rehydrate', () => {
  test('reconstrói sem alterar version nem saldo', () => {
    const wallet = Wallet.rehydrate({
      id: 'w-1',
      playerId: 'p-1',
      currency: 'BRL',
      balance: brl('42.00'),
      version: 7,
      createdAt: new Date('2026-01-01'),
      updatedAt: new Date('2026-01-02'),
    });
    expect(wallet.balance.toString()).toBe('42.00');
    expect(wallet.version).toBe(7);
  });
});