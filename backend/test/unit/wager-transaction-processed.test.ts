import { describe, expect, test } from 'bun:test';

import { WagerTransactionProcessed } from '../../src/domain/eventos/wager-transaction-processed.js';
import { TipoAposta } from '../../src/domain/transacao-aposta.js';

const propriedadesBase = {
  eventId: 'evento-1',
  aggregateId: 'carteira-1',
  correlationId: 'correlacao-1',
  occurredAt: new Date('2026-12-02T12:00:00.000Z'),
  data: {
    transactionId: 'transacao-1',
    walletId: 'carteira-1',
    playerId: 'jogador-1',
    type: TipoAposta.Aposta,
    amount: { amount: '25.00', currency: 'BRL' },
    processedAt: '2026-12-02T12:00:00.000Z',
  },
};

describe('WagerTransactionProcessed', () => {
  test('usa o tipo e a versão definidos', () => {
    const evento = new WagerTransactionProcessed(propriedadesBase);

    expect(evento.eventType).toBe('WagerTransactionProcessed');
    expect(evento.version).toBe(1);
  });

  test('preserva os dados da transação processada', () => {
    const evento = new WagerTransactionProcessed(propriedadesBase);

    expect(evento.data).toEqual(propriedadesBase.data);
  });

  test('serializa corretamente o envelope', () => {
    const evento = new WagerTransactionProcessed(propriedadesBase);

    expect(evento.toJSON()).toEqual({
      eventId: 'evento-1',
      eventType: 'WagerTransactionProcessed',
      aggregateId: 'carteira-1',
      correlationId: 'correlacao-1',
      occurredAt: '2026-12-02T12:00:00.000Z',
      version: 1,
      data: propriedadesBase.data,
    });
  });

  test('também aceita uma transação LOSS', () => {
    const evento = new WagerTransactionProcessed({
      ...propriedadesBase,
      data: {
        ...propriedadesBase.data,
        type: TipoAposta.Perda,
      },
    });

    expect(evento.data.type).toBe(TipoAposta.Perda);
  });
});