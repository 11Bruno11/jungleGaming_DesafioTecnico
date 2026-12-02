import { describe, expect, test } from 'bun:test';

import { WagerTransactionPendingReference } from '../../src/domain/eventos/wager-transaction-pending-reference.js';

const propriedades = {
  eventId: 'evento-3',
  aggregateId: 'carteira-1',
  correlationId: 'correlacao-1',
  occurredAt: new Date('2026-12-02T12:00:00.000Z'),
  data: {
    transactionId: 'transacao-3',
    walletId: 'carteira-1',
    playerId: 'jogador-1',
    externalReferenceId: 'referencia-externa-1',
    pendingAt: '2026-12-02T12:00:00.000Z',
  },
};

describe('WagerTransactionPendingReference', () => {
  test('usa o tipo e a versão definidos', () => {
    const evento = new WagerTransactionPendingReference(propriedades);

    expect(evento.eventType).toBe('WagerTransactionPendingReference');
    expect(evento.version).toBe(1);
  });

  test('preserva a referência externa pendente', () => {
    const evento = new WagerTransactionPendingReference(propriedades);

    expect(evento.data.externalReferenceId).toBe('referencia-externa-1');
  });

  test('serializa corretamente o envelope', () => {
    const evento = new WagerTransactionPendingReference(propriedades);

    expect(evento.toJSON()).toEqual({
      eventId: 'evento-3',
      eventType: 'WagerTransactionPendingReference',
      aggregateId: 'carteira-1',
      correlationId: 'correlacao-1',
      occurredAt: '2026-12-02T12:00:00.000Z',
      version: 1,
      data: propriedades.data,
    });
  });
});