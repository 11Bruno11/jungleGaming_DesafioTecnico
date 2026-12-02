import { describe, expect, test } from 'bun:test';

import { WagerTransactionRejected } from '../../src/domain/eventos/wager-transaction-rejected.js';

const propriedades = {
  eventId: 'evento-2',
  aggregateId: 'carteira-1',
  correlationId: 'correlacao-1',
  occurredAt: new Date('2026-12-02T12:00:00.000Z'),
  data: {
    transactionId: 'transacao-2',
    walletId: 'carteira-1',
    playerId: 'jogador-1',
    failureCode: 'INSUFFICIENT_FUNDS',
    rejectedAt: '2026-12-02T12:00:00.000Z',
  },
};

describe('WagerTransactionRejected', () => {
  test('usa o tipo e a versão definidos', () => {
    const evento = new WagerTransactionRejected(propriedades);

    expect(evento.eventType).toBe('WagerTransactionRejected');
    expect(evento.version).toBe(1);
  });

  test('preserva o código de rejeição', () => {
    const evento = new WagerTransactionRejected(propriedades);

    expect(evento.data.failureCode).toBe('INSUFFICIENT_FUNDS');
  });

  test('serializa corretamente o envelope', () => {
    const evento = new WagerTransactionRejected(propriedades);

    expect(evento.toJSON()).toEqual({
      eventId: 'evento-2',
      eventType: 'WagerTransactionRejected',
      aggregateId: 'carteira-1',
      correlationId: 'correlacao-1',
      occurredAt: '2026-12-02T12:00:00.000Z',
      version: 1,
      data: propriedades.data,
    });
  });
});