import { describe, expect, test } from 'bun:test';

import { WalletBalanceChanged } from '../../src/domain/eventos/wallet-balance-changed.js';

const propriedadesBase = {
  eventId: 'evento-1',
  aggregateId: 'carteira-1',
  correlationId: 'correlacao-1',
  occurredAt: new Date('2026-12-02T12:00:00.000Z'),
  data: {
    walletId: 'carteira-1',
    transactionId: 'transacao-1',
    direction: 'DEBIT' as const,
    money: { amount: '25.00', currency: 'BRL' },
    balanceBefore: { amount: '100.00', currency: 'BRL' },
    balanceAfter: { amount: '75.00', currency: 'BRL' },
    walletVersion: 2,
  },
};

describe('WalletBalanceChanged', () => {
  test('usa o tipo e a versão definidos no contrato', () => {
    const evento = new WalletBalanceChanged(propriedadesBase);

    expect(evento.eventType).toBe('WalletBalanceChanged');
    expect(evento.version).toBe(1);
  });

  test('preserva os dados da alteração de saldo', () => {
    const evento = new WalletBalanceChanged(propriedadesBase);

    expect(evento.data).toEqual(propriedadesBase.data);
  });

  test('serializa o envelope com os campos esperados', () => {
    const evento = new WalletBalanceChanged(propriedadesBase);

    expect(evento.toJSON()).toEqual({
      eventId: 'evento-1',
      eventType: 'WalletBalanceChanged',
      aggregateId: 'carteira-1',
      correlationId: 'correlacao-1',
      occurredAt: '2026-12-02T12:00:00.000Z',
      version: 1,
      data: propriedadesBase.data,
    });
  });

  test('aceita a direção CREDIT', () => {
    const evento = new WalletBalanceChanged({
      ...propriedadesBase,
      data: {
        ...propriedadesBase.data,
        direction: 'CREDIT',
      },
    });

    expect(evento.data.direction).toBe('CREDIT');
  });
});