import { describe, expect, test } from 'bun:test';
import { SendMessageCommand } from '@aws-sdk/client-sqs';

import type {
  ExecutorSqlOutbox,
  EventoPendenteOutbox,
  OpcoesBuscaOutbox,
} from '../../src/infrastructure/messaging/outbox-repository.js';

import {
  PublicadorOutbox,
} from '../../src/infrastructure/messaging/outbox-publisher.js';

const executor: ExecutorSqlOutbox = {
  unsafe: async () => [],
};

function criarEvento(
  id = 'evento-1',
  tentativas = 1,
): EventoPendenteOutbox {
  return {
    id,
    aggregate_id: 'carteira-1',
    event_type: 'WalletBalanceChanged',
    payload: {
      eventId: id,
      eventType: 'WalletBalanceChanged',
      version: 1,
    },
    occurred_at: new Date(),
    attempts: tentativas,
    next_attempt_at: null,
    published_at: null,
  };
}

class RepositorioFalso {
  eventos: EventoPendenteOutbox[] = [];
  publicados: string[] = [];
  falhas: { id: string; data: Date }[] = [];

  async buscarPendentes(
    _executor: ExecutorSqlOutbox,
    _opcoes?: OpcoesBuscaOutbox,
  ): Promise<EventoPendenteOutbox[]> {
    return this.eventos;
  }

  async marcarPublicado(
    _executor: ExecutorSqlOutbox,
    eventoId: string,
  ): Promise<boolean> {
    this.publicados.push(eventoId);
    return true;
  }

  async registrarFalha(
    _executor: ExecutorSqlOutbox,
    eventoId: string,
    data: Date,
  ): Promise<boolean> {
    this.falhas.push({ id: eventoId, data });
    return true;
  }
}

describe('publicador da Outbox', () => {
  test('envia evento com os identificadores corretos da fila FIFO', async () => {
    const repositorio = new RepositorioFalso();
    repositorio.eventos = [criarEvento()];

    let comandoEnviado: SendMessageCommand | undefined;

    const publicador = new PublicadorOutbox(
      repositorio,
      {
        enviar: async (comando) => {
          comandoEnviado = comando;
          return {};
        },
      },
      'http://localhost:4566/000000000000/wager-events.fifo',
    );

    const resultado = await publicador.publicarPendentes(executor);

    expect(resultado).toEqual({
      reservados: 1,
      publicados: 1,
      falhas: 0,
      lagsSegundosPublicados: [expect.any(Number)],
    });

    expect(comandoEnviado?.input.MessageGroupId).toBe('carteira-1');
    expect(comandoEnviado?.input.MessageDeduplicationId).toBe('evento-1');
    expect(comandoEnviado?.input.MessageBody).toBe(
      JSON.stringify(criarEvento().payload),
    );

    expect(repositorio.publicados).toEqual(['evento-1']);
  });

  test('não marca como publicado quando o envio falha', async () => {
    const repositorio = new RepositorioFalso();
    repositorio.eventos = [criarEvento()];

    const publicador = new PublicadorOutbox(
      repositorio,
      {
        enviar: async () => {
          throw new Error('Falha simulada no SQS');
        },
      },
      'http://localhost/fila.fifo',
      {
        intervaloInicialMs: 1_000,
        intervaloMaximoMs: 60_000,
      },
    );

    const resultado = await publicador.publicarPendentes(executor);

    expect(resultado.reservados).toBe(1);
    expect(resultado.publicados).toBe(0);
    expect(resultado.falhas).toBe(1);

    expect(repositorio.publicados).toHaveLength(0);
    expect(repositorio.falhas).toHaveLength(1);
    expect(repositorio.falhas[0].id).toBe('evento-1');
  });

  test('continua publicando os demais eventos depois de uma falha', async () => {
    const repositorio = new RepositorioFalso();

    repositorio.eventos = [
      criarEvento('evento-1'),
      criarEvento('evento-2'),
    ];

    let quantidadeEnvios = 0;

    const publicador = new PublicadorOutbox(
      repositorio,
      {
        enviar: async () => {
          quantidadeEnvios += 1;

          if (quantidadeEnvios === 1) {
            throw new Error('Falha simulada');
          }

          return {};
        },
      },
      'http://localhost/fila.fifo',
    );

    const resultado = await publicador.publicarPendentes(executor);

    expect(quantidadeEnvios).toBe(2);
    expect(resultado.reservados).toBe(2);
    expect(resultado.publicados).toBe(1);
    expect(resultado.falhas).toBe(1);

    expect(repositorio.publicados).toEqual(['evento-2']);
    expect(repositorio.falhas).toHaveLength(1);
  });

  test('não faz envios quando não existem eventos pendentes', async () => {
    const repositorio = new RepositorioFalso();

    let quantidadeEnvios = 0;

    const publicador = new PublicadorOutbox(
      repositorio,
      {
        enviar: async () => {
          quantidadeEnvios += 1;
          return {};
        },
      },
      'http://localhost/fila.fifo',
    );

    const resultado = await publicador.publicarPendentes(executor);

    expect(resultado).toEqual({
      reservados: 0,
      publicados: 0,
      falhas: 0,
      lagsSegundosPublicados: [],
    });

    expect(quantidadeEnvios).toBe(0);
  });
});
