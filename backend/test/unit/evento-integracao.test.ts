import { describe, expect, test } from 'bun:test';

import {
  EventoIntegracao,
  type PropriedadesEventoIntegracao,
} from '../../src/domain/eventos/evento-integracao.js';

interface DadosTeste {
  walletId: string;
  amount: string;
}

class EventoTeste extends EventoIntegracao<DadosTeste> {
  readonly eventType = 'EventoTeste';
  readonly version = 1;

  constructor(propriedades: PropriedadesEventoIntegracao<DadosTeste>) {
    super(propriedades);
  }
}

const propriedadesBase: PropriedadesEventoIntegracao<DadosTeste> = {
  eventId: 'evento-1',
  aggregateId: 'carteira-1',
  correlationId: 'correlacao-1',
  occurredAt: new Date('2026-12-02T12:00:00.000Z'),
  data: {
    walletId: 'carteira-1',
    amount: '100.00',
  },
};

describe('EventoIntegracao', () => {
  test('armazena os identificadores e os dados do evento', () => {
    const evento = new EventoTeste(propriedadesBase);

    expect(evento.eventId).toBe('evento-1');
    expect(evento.aggregateId).toBe('carteira-1');
    expect(evento.correlationId).toBe('correlacao-1');
    expect(evento.eventType).toBe('EventoTeste');
    expect(evento.version).toBe(1);
    expect(evento.data.amount).toBe('100.00');
  });

  test('serializa a data no formato ISO-8601', () => {
    const evento = new EventoTeste(propriedadesBase);

    expect(evento.toJSON().occurredAt).toBe('2026-12-02T12:00:00.000Z');
  });

  test('inclui causationId somente quando informado', () => {
    const semCausa = new EventoTeste(propriedadesBase);
    const comCausa = new EventoTeste({
      ...propriedadesBase,
      causationId: 'evento-anterior',
    });

    expect(semCausa.toJSON()).not.toHaveProperty('causationId');
    expect(comCausa.toJSON().causationId).toBe('evento-anterior');
  });

  test('serializa o envelope completo do evento', () => {
    const evento = new EventoTeste(propriedadesBase);

    expect(evento.toJSON()).toEqual({
      eventId: 'evento-1',
      eventType: 'EventoTeste',
      aggregateId: 'carteira-1',
      correlationId: 'correlacao-1',
      occurredAt: '2026-12-02T12:00:00.000Z',
      version: 1,
      data: {
        walletId: 'carteira-1',
        amount: '100.00',
      },
    });
  });

  test('impede alterações diretas nos dados do evento', () => {
    const evento = new EventoTeste(propriedadesBase);

    expect(Object.isFrozen(evento.data)).toBe(true);
  });
});