import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { SQL } from 'bun';

import { WalletBalanceChanged } from '../../src/domain/eventos/wallet-balance-changed.js';
import { RepositorioOutbox } from '../../src/infrastructure/messaging/outbox-repository.js';

const databaseUrl = process.env.DATABASE_URL_TEST;

if (!databaseUrl) {
  throw new Error(
    'DATABASE_URL_TEST não definida. Os testes exigem o banco app_test.',
  );
}

let nomeBanco: string;

try {
  nomeBanco = new URL(databaseUrl).pathname.replace(/^\//, '');
} catch {
  throw new Error('DATABASE_URL_TEST contém uma URL inválida.');
}

if (nomeBanco !== 'app_test') {
  throw new Error(
    `Banco de testes inseguro: "${nomeBanco}". Esperado exclusivamente app_test.`,
  );
}

const banco = new SQL(databaseUrl);
const repositorio = new RepositorioOutbox();
const eventosCriados: string[] = [];

function criarEvento(): WalletBalanceChanged {
  const eventId = randomUUID();

  eventosCriados.push(eventId);

  return new WalletBalanceChanged({
    eventId,
    aggregateId: randomUUID(),
    correlationId: randomUUID(),
    occurredAt: new Date('2026-12-02T12:00:00.000Z'),
    data: {
      walletId: randomUUID(),
      transactionId: randomUUID(),
      direction: 'DEBIT',
      money: { amount: '25.00', currency: 'BRL' },
      balanceBefore: { amount: '100.00', currency: 'BRL' },
      balanceAfter: { amount: '75.00', currency: 'BRL' },
      walletVersion: 2,
    },
  });
}

afterEach(async () => {
  if (eventosCriados.length > 0) {
    await banco.unsafe(
      'DELETE FROM outbox_messages WHERE id = ANY($1::uuid[])',
      [eventosCriados],
    );

    eventosCriados.length = 0;
  }
});

describe('repositório da Outbox', () => {
  test('registra o evento com seu envelope completo', async () => {
    const evento = criarEvento();

    await repositorio.registrar(banco, evento);

    const linhas = await banco.unsafe<
      {
        id: string;
        aggregate_id: string;
        event_type: string;
        payload: Record<string, unknown>;
        occurred_at: Date;
      }
    >(
      `SELECT id, aggregate_id, event_type, payload, occurred_at
       FROM outbox_messages
       WHERE id = $1`,
      [evento.eventId],
    );

    expect(linhas).toHaveLength(1);
    expect(linhas[0].id).toBe(evento.eventId);
    expect(linhas[0].aggregate_id).toBe(evento.aggregateId);
    expect(linhas[0].event_type).toBe('WalletBalanceChanged');
    expect(JSON.parse(linhas[0].payload as unknown as string)).toEqual(evento.toJSON());
  });

  test('reserva eventos pendentes e incrementa as tentativas', async () => {
    const evento = criarEvento();
    const agora = new Date();

    await repositorio.registrar(banco, evento);

    const primeiraBusca = await repositorio.buscarPendentes(banco, {
      agora,
      limite: 10,
      duracaoReservaMs: 60_000,
    });

    expect(primeiraBusca).toHaveLength(1);
    expect(primeiraBusca[0].id).toBe(evento.eventId);
    expect(primeiraBusca[0].attempts).toBe(1);

    const segundaBusca = await repositorio.buscarPendentes(banco, {
      agora,
      limite: 10,
      duracaoReservaMs: 60_000,
    });

    expect(segundaBusca).toHaveLength(0);
  });

  test('permite nova tentativa depois que a reserva expira', async () => {
    const evento = criarEvento();
    const agora = new Date();

    await repositorio.registrar(banco, evento);

    await repositorio.buscarPendentes(banco, {
      agora,
      duracaoReservaMs: 60_000,
    });

    const novaBusca = await repositorio.buscarPendentes(banco, {
      agora: new Date(agora.getTime() + 61_000),
      duracaoReservaMs: 60_000,
    });

    expect(novaBusca).toHaveLength(1);
    expect(novaBusca[0].attempts).toBe(2);
  });

  test('registra a falha e permite nova tentativa após o prazo informado', async () => {
    const evento = criarEvento();
    const agora = new Date();

    await repositorio.registrar(banco, evento);

    await repositorio.buscarPendentes(banco, {
      agora,
      duracaoReservaMs: 60_000,
    });

    const tentarNovamenteEm = new Date(agora.getTime() + 5_000);

    const atualizado = await repositorio.registrarFalha(
      banco,
      evento.eventId,
      tentarNovamenteEm,
    );

    expect(atualizado).toBe(true);

    const buscaAntesDoPrazo = await repositorio.buscarPendentes(banco, {
      agora: new Date(agora.getTime() + 4_000),
    });

    expect(buscaAntesDoPrazo).toHaveLength(0);

    const buscaDepoisDoPrazo = await repositorio.buscarPendentes(banco, {
      agora: new Date(agora.getTime() + 6_000),
    });

    expect(buscaDepoisDoPrazo).toHaveLength(1);
    expect(buscaDepoisDoPrazo[0].attempts).toBe(2);
  });

  test('marca como publicado e impede nova reserva', async () => {
    const evento = criarEvento();
    const agora = new Date();

    await repositorio.registrar(banco, evento);

    await repositorio.buscarPendentes(banco, {
      agora,
      duracaoReservaMs: 60_000,
    });

    const publicado = await repositorio.marcarPublicado(
      banco,
      evento.eventId,
      agora,
    );

    expect(publicado).toBe(true);

    const segundaPublicacao = await repositorio.marcarPublicado(
      banco,
      evento.eventId,
      agora,
    );

    expect(segundaPublicacao).toBe(false);

    const pendentes = await repositorio.buscarPendentes(banco, {
      agora: new Date(agora.getTime() + 120_000),
    });

    expect(pendentes).toHaveLength(0);
  });
});

