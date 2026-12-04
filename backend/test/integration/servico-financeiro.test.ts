import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import { randomUUID } from 'node:crypto';
import { SQL } from 'bun';
import { ConflictException } from '@nestjs/common';
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql';

import { ServicoFinanceiro } from '../../src/application/servico-financeiro.js';
import { MetricasService } from '../../src/infrastructure/observabilidade/metricas.service.js';
import { TipoAposta } from '../../src/domain/transacao-aposta.js';
import {
  CreateQueueCommand,
  DeleteMessageCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  SendMessageCommand,
  SQSClient,
  ReceiveMessageCommand,
} from '@aws-sdk/client-sqs';
import { ServicoConsumidorSqs } from '../../src/infrastructure/messaging/servico-consumidor-sqs.js';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const databaseUrl = process.env.DATABASE_URL_TEST;

if (!databaseUrl) {
  throw new Error(
    'DATABASE_URL_TEST não definida. Os testes exigem exclusivamente o banco app_test.',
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

const fixtureSigterm = fileURLToPath(
    new URL('../fixtures/consumer-sigterm.ts', import.meta.url),
);

let orm: MikroORM;
let servico: ServicoFinanceiro;
let metricas: MetricasService;

async function limparBanco(): Promise<void> {
  await banco.unsafe(
    `TRUNCATE
      wallet_ledger_entries,
      wager_transactions,
      wallets,
      inbox_messages,
      outbox_messages
    CASCADE`,
  );
}

async function criarCarteira(saldoInicial = '100.00') {
  const playerId = randomUUID();

  const carteira = await servico.criarCarteira({
    playerId,
    initialBalance: {
      amount: saldoInicial,
      currency: 'BRL',
    },
  });

  return { ...carteira, playerId };
}

function dadosAposta(
  carteira: Awaited<ReturnType<typeof criarCarteira>>,
  amount = '25.00',
) {
  return {
    providerId: 'provedor-integracao',
    externalTransactionId: randomUUID(),
    playerId: carteira.playerId,
    walletId: carteira.id,
    roundId: 'rodada-integracao',
    gameId: 'jogo-integracao',
    kind: 'BET' as TipoAposta,
    money: {
      amount,
      currency: 'BRL',
    },
  };
}

beforeAll(async () => {
  orm = await MikroORM.init({
    driver: PostgreSqlDriver,
    clientUrl: databaseUrl,
    entities: [],
    discovery: {
      warnWhenNoEntities: false,
    },
  });

  metricas = new MetricasService();
  servico = new ServicoFinanceiro(orm, metricas);
});

beforeEach(async () => {
  await limparBanco();
});

afterAll(async () => {
  if (orm) {
    await orm.close(true);
  }

  await banco.close();
});

describe('serviço financeiro — integração com PostgreSQL', () => {
  test('cria carteira e registra abertura no ledger e na outbox', async () => {
    const carteira = await criarCarteira('100.00');

    expect(carteira).toMatchObject({
      playerId: expect.any(String),
      balance: {
        amount: '100.00',
        currency: 'BRL',
      },
      version: 1,
    });

    const carteiras = await banco.unsafe<
      { balance: string; version: number }[]
    >(
      `SELECT balance::text, version
       FROM wallets
       WHERE id = $1`,
      [carteira.id],
    );

    expect(carteiras).toHaveLength(1);
    expect(carteiras[0].balance).toBe('100.00');
    expect(carteiras[0].version).toBe(1);

    const lancamentos = await banco.unsafe<
      {
        direction: string;
        amount: string;
        balance_before: string;
        balance_after: string;
      }[]
    >(
      `SELECT direction, amount::text, balance_before::text, balance_after::text
       FROM wallet_ledger_entries
       WHERE wallet_id = $1`,
      [carteira.id],
    );

    expect(lancamentos).toHaveLength(1);
    expect(lancamentos[0]).toMatchObject({
      direction: 'CREDIT',
      amount: '100.00',
      balance_before: '0.00',
      balance_after: '100.00',
    });

    const eventos = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM outbox_messages
       WHERE aggregate_id = $1`,
      [carteira.id],
    );

    expect(eventos[0].total).toBe(2);
  });

  test('processa BET, debita a carteira e registra o lançamento', async () => {
    const carteira = await criarCarteira('100.00');
    const aposta = dadosAposta(carteira, '30.00');

    const resultado = await servico.processarAposta(
      'chave-aposta-aprovada',
      aposta,
    );

    expect(resultado).toMatchObject({
      status: 'PROCESSED',
      balance: {
        amount: '70.00',
        currency: 'BRL',
      },
      idempotentReplay: false,
      httpStatus: 201,
    });

    const carteiras = await banco.unsafe<
      { balance: string; version: number }[]
    >(
      `SELECT balance::text, version
       FROM wallets
       WHERE id = $1`,
      [carteira.id],
    );

    expect(carteiras[0]).toMatchObject({
      balance: '70.00',
      version: 2,
    });

    const lancamentos = await banco.unsafe<
      {
        direction: string;
        amount: string;
        balance_before: string;
        balance_after: string;
      }[]
    >(
      `SELECT direction, amount::text, balance_before::text, balance_after::text
       FROM wallet_ledger_entries
       WHERE transaction_id = $1`,
      [resultado.transactionId],
    );

    expect(lancamentos).toHaveLength(1);
    expect(lancamentos[0]).toMatchObject({
      direction: 'DEBIT',
      amount: '30.00',
      balance_before: '100.00',
      balance_after: '70.00',
    });

    const eventos = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM outbox_messages
       WHERE aggregate_id = $1`,
      [carteira.id],
    );

    // Dois eventos da abertura e dois da aposta.
    expect(eventos[0].total).toBe(4);
  });

  test('rejeita BET sem saldo suficiente sem alterar saldo ou ledger', async () => {
    const carteira = await criarCarteira('10.00');
    const aposta = dadosAposta(carteira, '20.00');

    const resultado = await servico.processarAposta(
      'chave-saldo-insuficiente',
      aposta,
    );

    expect(resultado).toMatchObject({
      status: 'REJECTED',
      failureCode: 'INSUFFICIENT_FUNDS',
      balance: {
        amount: '10.00',
        currency: 'BRL',
      },
      idempotentReplay: false,
      httpStatus: 422,
    });

    const carteiras = await banco.unsafe<
      { balance: string; version: number }[]
    >(
      `SELECT balance::text, version
       FROM wallets
       WHERE id = $1`,
      [carteira.id],
    );

    expect(carteiras[0]).toMatchObject({
      balance: '10.00',
      version: 1,
    });

    const lancamentos = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM wallet_ledger_entries
       WHERE wallet_id = $1`,
      [carteira.id],
    );

    // Somente o crédito de abertura permanece no ledger.
    expect(lancamentos[0].total).toBe(1);

    const transacoes = await banco.unsafe<
      { status: string; failure_code: string; observed_balance: string }[]
    >(
      `SELECT status, failure_code, observed_balance::text
       FROM wager_transactions
       WHERE id = $1`,
      [resultado.transactionId],
    );

    expect(transacoes[0]).toMatchObject({
      status: 'REJECTED',
      failure_code: 'INSUFFICIENT_FUNDS',
      observed_balance: '10.00',
    });
  });

  test('reproduz o resultado sem novo débito quando a chave é repetida', async () => {
    const carteira = await criarCarteira('100.00');
    const aposta = dadosAposta(carteira, '25.00');

    const primeiraResposta = await servico.processarAposta(
      'chave-idempotente',
      aposta,
    );

    const replay = await servico.processarAposta('chave-idempotente', aposta);

    expect(primeiraResposta.status).toBe('PROCESSED');

    expect(replay).toMatchObject({
      transactionId: primeiraResposta.transactionId,
      status: 'PROCESSED',
      balance: {
        amount: '75.00',
        currency: 'BRL',
      },
      idempotentReplay: true,
      httpStatus: 200,
    });

    const carteiras = await banco.unsafe<
      { balance: string; version: number }[]
    >(
      `SELECT balance::text, version
       FROM wallets
       WHERE id = $1`,
      [carteira.id],
    );

    expect(carteiras[0]).toMatchObject({
      balance: '75.00',
      version: 2,
    });

    const lancamentos = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM wallet_ledger_entries
       WHERE transaction_id = $1`,
      [primeiraResposta.transactionId],
    );

    expect(lancamentos[0].total).toBe(1);
  });

  test('rejeita reutilizar a mesma chave com payload diferente', async () => {
    const carteira = await criarCarteira('100.00');
    const aposta = dadosAposta(carteira, '25.00');

    await servico.processarAposta('chave-payload-diferente', aposta);

    const apostaAlterada = {
      ...aposta,
      money: {
        amount: '30.00',
        currency: 'BRL',
      },
    };

    await expect(
      servico.processarAposta('chave-payload-diferente', apostaAlterada),
    ).rejects.toBeInstanceOf(ConflictException);

    const carteiras = await banco.unsafe<
      { balance: string; version: number }[]
    >(
      `SELECT balance::text, version
       FROM wallets
       WHERE id = $1`,
      [carteira.id],
    );

    expect(carteiras[0]).toMatchObject({
      balance: '75.00',
      version: 2,
    });
  });
});

describe('concorrência financeira — PostgreSQL', () => {
  test('duas BET simultâneas de 80 em saldo 100 processam apenas uma', async () => {
    const carteira = await criarCarteira('100.00');

    const apostaA = dadosAposta(carteira, '80.00');
    const apostaB = dadosAposta(carteira, '80.00');

    const [resultadoA, resultadoB] = await Promise.all([
      servico.processarAposta('concorrencia-aposta-a', apostaA),
      servico.processarAposta('concorrencia-aposta-b', apostaB),
    ]);

    const resultados = [resultadoA, resultadoB];

    expect(
      resultados.filter((resultado) => resultado.status === 'PROCESSED'),
    ).toHaveLength(1);

    expect(
      resultados.filter((resultado) => resultado.status === 'REJECTED'),
    ).toHaveLength(1);

    const rejeitada = resultados.find(
      (resultado) => resultado.status === 'REJECTED',
    );

    expect(rejeitada).toMatchObject({
      failureCode: 'INSUFFICIENT_FUNDS',
      httpStatus: 422,
      balance: {
        amount: '20.00',
        currency: 'BRL',
      },
    });

    const carteiras = await banco.unsafe<
      { balance: string; version: number }[]
    >(
      `SELECT balance::text, version
       FROM wallets
       WHERE id = $1`,
      [carteira.id],
    );

    expect(carteiras).toHaveLength(1);
    expect(carteiras[0]).toMatchObject({
      balance: '20.00',
      version: 2,
    });

    const lancamentos = await banco.unsafe<
      { total: number; total_debitado: string }[]
    >(
      `SELECT
         COUNT(*)::int AS total,
         COALESCE(SUM(amount), 0)::text AS total_debitado
       FROM wallet_ledger_entries
       WHERE wallet_id = $1
         AND direction = 'DEBIT'`,
      [carteira.id],
    );

    expect(lancamentos[0]).toMatchObject({
      total: 1,
      total_debitado: '80.00',
    });

    const transacoes = await banco.unsafe<{ status: string; total: number }[]>(
      `SELECT status, COUNT(*)::int AS total
       FROM wager_transactions
       WHERE wallet_id = $1
         AND kind = 'BET'
       GROUP BY status`,
      [carteira.id],
    );

    expect(transacoes).toHaveLength(2);
    expect(transacoes).toEqual(
      expect.arrayContaining([
        { status: 'PROCESSED', total: 1 },
        { status: 'REJECTED', total: 1 },
      ]),
    );

    const saldoNegativo = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM wallets
       WHERE id = $1
         AND balance < 0`,
      [carteira.id],
    );

    expect(saldoNegativo[0].total).toBe(0);
  });
});

describe('idempotência concorrente — PostgreSQL', () => {
  test('50 requisições simultâneas com a mesma chave geram apenas um débito', async () => {
    const carteira = await criarCarteira('100.00');
    const aposta = dadosAposta(carteira, '25.00');
    const chave = 'mesma-chave-50-requisicoes';

    const resultados = await Promise.all(
      Array.from({ length: 50 }, () => servico.processarAposta(chave, aposta)),
    );

    expect(resultados).toHaveLength(50);

    const originais = resultados.filter(
      (resultado) => resultado.idempotentReplay === false,
    );

    const reproducoes = resultados.filter(
      (resultado) => resultado.idempotentReplay === true,
    );

    expect(originais).toHaveLength(1);
    expect(reproducoes).toHaveLength(49);

    const transactionIds = new Set(
      resultados.map((resultado) => resultado.transactionId),
    );

    expect(transactionIds.size).toBe(1);

    for (const resultado of resultados) {
      expect(resultado).toMatchObject({
        status: 'PROCESSED',
        balance: {
          amount: '75.00',
          currency: 'BRL',
        },
      });
    }

    const carteiras = await banco.unsafe<
      { balance: string; version: number }[]
    >(
      `SELECT balance::text, version
       FROM wallets
       WHERE id = $1`,
      [carteira.id],
    );

    expect(carteiras[0]).toMatchObject({
      balance: '75.00',
      version: 2,
    });

    const transacoes = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM wager_transactions
       WHERE idempotency_key = $1`,
      [chave],
    );

    expect(transacoes[0].total).toBe(1);

    const lancamentos = await banco.unsafe<
      { total: number; total_debitado: string }[]
    >(
      `SELECT
         COUNT(*)::int AS total,
         COALESCE(SUM(amount), 0)::text AS total_debitado
       FROM wallet_ledger_entries
       WHERE wallet_id = $1
         AND direction = 'DEBIT'`,
      [carteira.id],
    );

    expect(lancamentos[0]).toMatchObject({
      total: 1,
      total_debitado: '25.00',
    });
  });

  test('apostas simultâneas em carteiras diferentes mantêm saldos isolados', async () => {
    const carteiraA = await criarCarteira('100.00');
    const carteiraB = await criarCarteira('200.00');

    const [resultadoA, resultadoB] = await Promise.all([
      servico.processarAposta(
        'carteira-isolada-a',
        dadosAposta(carteiraA, '30.00'),
      ),
      servico.processarAposta(
        'carteira-isolada-b',
        dadosAposta(carteiraB, '45.00'),
      ),
    ]);

    expect(resultadoA.status).toBe('PROCESSED');
    expect(resultadoB.status).toBe('PROCESSED');

    const [saldoA, saldoB] = await Promise.all([
      servico.consultarCarteira(carteiraA.id),
      servico.consultarCarteira(carteiraB.id),
    ]);

    expect(saldoA.balance.amount).toBe('70.00');
    expect(saldoB.balance.amount).toBe('155.00');

    const lancamentos = await banco.unsafe<
      { wallet_id: string; total: number; valor: string }[]
    >(
      `SELECT wallet_id, COUNT(*)::int AS total, SUM(amount)::text AS valor
       FROM wallet_ledger_entries
       WHERE direction = 'DEBIT' AND wallet_id IN ($1, $2)
       GROUP BY wallet_id`,
      [carteiraA.id, carteiraB.id],
    );

    expect(lancamentos).toHaveLength(2);
    expect(lancamentos).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          wallet_id: carteiraA.id,
          total: 1,
          valor: '30.00',
        }),
        expect.objectContaining({
          wallet_id: carteiraB.id,
          total: 1,
          valor: '45.00',
        }),
      ]),
    );
  });

  test('três instâncias concorrentes preservam a idempotência', async () => {
    const carteira = await criarCarteira('100.00');
    const aposta = dadosAposta(carteira, '25.00');
    const chave = 'tres-instancias-mesma-chave';

    const instancias = Array.from(
      { length: 3 },
      () => new ServicoFinanceiro(orm, new MetricasService()),
    );

    const resultados = await Promise.all(
      Array.from({ length: 50 }, (_, indice) =>
        instancias[indice % instancias.length].processarAposta(chave, aposta),
      ),
    );

    expect(resultados).toHaveLength(50);
    expect(
      resultados.filter((resultado) => !resultado.idempotentReplay),
    ).toHaveLength(1);
    expect(
      resultados.filter((resultado) => resultado.idempotentReplay),
    ).toHaveLength(49);
    expect(
      new Set(resultados.map((resultado) => resultado.transactionId)).size,
    ).toBe(1);

    const saldo = await servico.consultarCarteira(carteira.id);
    expect(saldo.balance.amount).toBe('75.00');

    const transacoes = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM wager_transactions
       WHERE idempotency_key = $1`,
      [chave],
    );

    expect(transacoes[0].total).toBe(1);

    const debitos = await banco.unsafe<{ total: number; valor: string }[]>(
      `SELECT COUNT(*)::int AS total,
              COALESCE(SUM(amount), 0)::text AS valor
       FROM wallet_ledger_entries
       WHERE wallet_id = $1 AND direction = 'DEBIT'`,
      [carteira.id],
    );

    expect(debitos[0]).toMatchObject({ total: 1, valor: '25.00' });
  });
});

describe('consultas financeiras — PostgreSQL', () => {
  test('consulta carteira pelo identificador', async () => {
    const carteira = await criarCarteira('125.50');

    const resultado = await servico.consultarCarteira(carteira.id);

    expect(resultado).toMatchObject({
      id: carteira.id,
      playerId: carteira.playerId,
      balance: {
        amount: '125.50',
        currency: 'BRL',
      },
      version: 1,
    });

    expect(resultado.createdAt).toBeTruthy();
    expect(resultado.updatedAt).toBeTruthy();
  });

  test('consulta ledger em ordem cronológica e pagina sem repetir lançamentos', async () => {
    const carteira = await criarCarteira('100.00');
    const aposta = dadosAposta(carteira, '25.00');

    await servico.processarAposta('consulta-ledger-paginado', aposta);

    const ordemEsperada = await banco.unsafe<{ id: string }[]>(
      `SELECT id
       FROM wallet_ledger_entries
       WHERE wallet_id = $1
       ORDER BY created_at DESC, id DESC`,
      [carteira.id],
    );

    expect(ordemEsperada).toHaveLength(2);

    const primeiraPagina = await servico.consultarLedger(
      carteira.id,
      undefined,
      '1',
    );

    expect(primeiraPagina.items).toHaveLength(1);
    expect(primeiraPagina.nextCursor).toBeTruthy();
    expect(primeiraPagina.items[0].id).toBe(ordemEsperada[0].id);

    const dadosCursor = JSON.parse(
      Buffer.from(primeiraPagina.nextCursor!, 'base64url').toString('utf8'),
    );

    expect(dadosCursor).toMatchObject({
      id: primeiraPagina.items[0].id,
    });
    expect(typeof dadosCursor.createdAt).toBe('string');

    const segundaPagina = await servico.consultarLedger(
      carteira.id,
      primeiraPagina.nextCursor!,
      '1',
    );

    expect(segundaPagina.items).toHaveLength(1);
    expect(segundaPagina.nextCursor).toBeNull();
    expect(segundaPagina.items[0].id).toBe(ordemEsperada[1].id);
    expect(primeiraPagina.items[0].id).not.toBe(
      segundaPagina.items[0].id,
    );

    const ids = [
      primeiraPagina.items[0].id,
      segundaPagina.items[0].id,
    ];

    const idsBanco = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM wallet_ledger_entries
       WHERE wallet_id = $1
         AND id = ANY($2::uuid[])`,
      [carteira.id, ids],
    );

    expect(idsBanco[0].total).toBe(2);
  });

  test('rejeita cursor malformado e limite inválido', async () => {
    const carteira = await criarCarteira();

    await expect(
      servico.consultarLedger(carteira.id, 'cursor-invalido'),
    ).rejects.toThrow();

    const cursorJsonInvalido = Buffer.from('nao-e-json').toString(
      'base64url',
    );

    await expect(
      servico.consultarLedger(carteira.id, cursorJsonInvalido),
    ).rejects.toThrow();

    const cursorSemData = Buffer.from(
      JSON.stringify({
        id: randomUUID(),
        createdAt: 'data-invalida',
      }),
    ).toString('base64url');

    await expect(
      servico.consultarLedger(carteira.id, cursorSemData),
    ).rejects.toThrow();

    await expect(
      servico.consultarLedger(carteira.id, undefined, '101'),
    ).rejects.toThrow();

    await expect(
      servico.consultarLedger(carteira.id, undefined, '0'),
    ).rejects.toThrow();
  });

  test('consulta transação pelo identificador interno e pelo provedor', async () => {
    const carteira = await criarCarteira('100.00');
    const aposta = dadosAposta(carteira, '25.00');

    const resultado = await servico.processarAposta(
      'consulta-transacao',
      aposta,
    );

    const porId = await servico.consultarTransacao(resultado.transactionId);

    const porProvedor = await servico.consultarTransacaoPorProvedor(
      aposta.providerId,
      aposta.externalTransactionId,
    );

    expect(porId).toMatchObject({
      transactionId: resultado.transactionId,
      providerId: aposta.providerId,
      externalTransactionId: aposta.externalTransactionId,
      walletId: carteira.id,
      kind: 'BET',
      status: 'PROCESSED',
      money: {
        amount: '25.00',
        currency: 'BRL',
      },
    });

    expect(porProvedor).toMatchObject({
      transactionId: resultado.transactionId,
      providerId: aposta.providerId,
      externalTransactionId: aposta.externalTransactionId,
      status: 'PROCESSED',
    });
  });
});

describe('reconciliação financeira — PostgreSQL', () => {
  test('confirma consistência entre saldo e ledger', async () => {
    const carteira = await criarCarteira('100.00');

    await servico.processarAposta(
      'reconciliacao-consistente',
      dadosAposta(carteira, '30.00'),
    );

    const resultado = await servico.reconciliarCarteira(carteira.id);

    expect(resultado).toMatchObject({
      walletId: carteira.id,
      balance: {
        amount: '70.00',
        currency: 'BRL',
      },
      ledgerBalance: {
        amount: '70.00',
        currency: 'BRL',
      },
      difference: {
        amount: '0.00',
        currency: 'BRL',
      },
      version: 2,
      ledgerEntries: 2,
      consistent: true,
    });

    const textoMetricas = await metricas.metricsText();

    expect(textoMetricas).toMatch(
      /wallet_reconciliations_total\{result="consistent"\} [1-9]\d*/,
    );
  });

  test('identifica divergência sem corrigir o saldo automaticamente', async () => {
    const carteira = await criarCarteira('100.00');

    await banco.unsafe(
      `UPDATE wallets
       SET balance = 90.00
       WHERE id = $1`,
      [carteira.id],
    );

    const resultado = await servico.reconciliarCarteira(carteira.id);

    expect(resultado).toMatchObject({
      balance: {
        amount: '90.00',
        currency: 'BRL',
      },
      ledgerBalance: {
        amount: '100.00',
        currency: 'BRL',
      },
      difference: {
        amount: '-10.00',
        currency: 'BRL',
      },
      consistent: false,
    });

    const carteiras = await banco.unsafe<{ balance: string }[]>(
      `SELECT balance::text
       FROM wallets
       WHERE id = $1`,
      [carteira.id],
    );

    expect(carteiras[0].balance).toBe('90.00');
    const textoMetricas = await metricas.metricsText();

    expect(textoMetricas).toMatch(
      /wallet_reconciliations_total\{result="divergent"\} [1-9]\d*/,
    );
  });
});

describe('reversões financeiras — PostgreSQL', () => {
  test('processa REFUND de BET e devolve o saldo', async () => {
    const carteira = await criarCarteira('100.00');
    const aposta = dadosAposta(carteira, '25.00');

    const bet = await servico.processarAposta('refund-bet-original', aposta);

    const refund = await servico.processarAposta('refund-bet-reversao', {
      ...dadosAposta(carteira, '25.00'),
      kind: TipoAposta.Reembolso,
      referenceExternalTransactionId: aposta.externalTransactionId,
    });

    expect(bet.status).toBe('PROCESSED');

    expect(refund).toMatchObject({
      status: 'PROCESSED',
      balance: {
        amount: '100.00',
        currency: 'BRL',
      },
      httpStatus: 201,
    });

    const lancamentos = await banco.unsafe<
      { direction: string; amount: string }[]
    >(
      `SELECT direction, amount::text
       FROM wallet_ledger_entries
       WHERE wallet_id = $1
       ORDER BY created_at`,
      [carteira.id],
    );

    expect(lancamentos).toHaveLength(3);
    expect(lancamentos[1]).toMatchObject({
      direction: 'DEBIT',
      amount: '25.00',
    });
    expect(lancamentos[2]).toMatchObject({
      direction: 'CREDIT',
      amount: '25.00',
    });
  });

  test('processa ROLLBACK de WIN e debita o valor creditado', async () => {
    const carteira = await criarCarteira('100.00');
    const ganho = {
      ...dadosAposta(carteira, '30.00'),
      kind: TipoAposta.Ganho,
    };

    const win = await servico.processarAposta('rollback-win-original', ganho);

    const rollback = await servico.processarAposta('rollback-win-reversao', {
      ...dadosAposta(carteira, '30.00'),
      kind: TipoAposta.Estorno,
      referenceExternalTransactionId: ganho.externalTransactionId,
    });

    expect(win).toMatchObject({
      status: 'PROCESSED',
      balance: { amount: '130.00', currency: 'BRL' },
    });

    expect(rollback).toMatchObject({
      status: 'PROCESSED',
      balance: { amount: '100.00', currency: 'BRL' },
    });

    const lancamentos = await banco.unsafe<
      { direction: string; amount: string }[]
    >(
      `SELECT direction, amount::text
       FROM wallet_ledger_entries
       WHERE transaction_id = $1`,
      [rollback.transactionId],
    );

    expect([...lancamentos]).toEqual([{ direction: 'DEBIT', amount: '30.00' }]);
  });

  test('rejeita REFUND e ROLLBACK simultâneos sobre a mesma BET', async () => {
    const carteira = await criarCarteira('100.00');
    const aposta = dadosAposta(carteira, '25.00');

    const bet = await servico.processarAposta(
      'reversoes-distintas-bet-original',
      aposta,
    );

    const refund = await servico.processarAposta(
      'reversoes-distintas-refund',
      {
        ...dadosAposta(carteira, '25.00'),
        kind: TipoAposta.Reembolso,
        referenceExternalTransactionId: aposta.externalTransactionId,
      },
    );

    const rollback = await servico.processarAposta(
      'reversoes-distintas-rollback',
      {
        ...dadosAposta(carteira, '25.00'),
        kind: TipoAposta.Estorno,
        referenceExternalTransactionId: aposta.externalTransactionId,
      },
    );

    expect(bet.status).toBe('PROCESSED');

    expect(refund).toMatchObject({
      status: 'PROCESSED',
      balance: { amount: '100.00', currency: 'BRL' },
    });

    expect(rollback).toMatchObject({
      status: 'REJECTED',
      failureCode: 'REFERENCE_ALREADY_REVERSED',
      httpStatus: 422,
      balance: { amount: '100.00', currency: 'BRL' },
    });

    const reversoes = await banco.unsafe<
      { kind: string; reference_transaction_id: string }[]
    >(
      `SELECT kind, reference_transaction_id
       FROM wager_transactions
       WHERE id IN ($1, $2)
         AND status = 'PROCESSED'
       ORDER BY kind`,
      [refund.transactionId, rollback.transactionId],
    );

    expect(reversoes).toEqual([
      {
        kind: 'REFUND',
        reference_transaction_id: bet.transactionId,
      },
    ]);

    const lancamentosRollback = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM wallet_ledger_entries
       WHERE transaction_id = $1`,
      [rollback.transactionId],
    );

    expect(lancamentosRollback[0].total).toBe(0);

    const carteiraFinal = await servico.consultarCarteira(carteira.id);
    expect(carteiraFinal.balance.amount).toBe('100.00');
  });

  test('permite ROLLBACK de um REFUND sem reverter novamente a BET original', async () => {
    const carteira = await criarCarteira('100.00');
    const aposta = dadosAposta(carteira, '25.00');

    const bet = await servico.processarAposta(
      'rollback-refund-bet-original',
      aposta,
    );

    const dadosRefund = {
      ...dadosAposta(carteira, '25.00'),
      kind: TipoAposta.Reembolso,
      referenceExternalTransactionId: aposta.externalTransactionId,
    };

    const refund = await servico.processarAposta(
      'rollback-refund-refund',
      dadosRefund,
    );

    const rollback = await servico.processarAposta(
      'rollback-refund-estorno',
      {
        ...dadosAposta(carteira, '25.00'),
        kind: TipoAposta.Estorno,
        referenceExternalTransactionId: dadosRefund.externalTransactionId,
      },
    );

    expect(bet.status).toBe('PROCESSED');
    expect(refund.status).toBe('PROCESSED');

    expect(rollback).toMatchObject({
      status: 'PROCESSED',
      balance: { amount: '75.00', currency: 'BRL' },
    });

    const referencias = await banco.unsafe<
      { kind: string; reference_transaction_id: string }[]
    >(
      `SELECT kind, reference_transaction_id
       FROM wager_transactions
       WHERE id IN ($1, $2)
       ORDER BY kind`,
      [refund.transactionId, rollback.transactionId],
    );

    expect(referencias).toEqual([
      {
        kind: 'REFUND',
        reference_transaction_id: bet.transactionId,
      },
      {
        kind: 'ROLLBACK',
        reference_transaction_id: refund.transactionId,
      },
    ]);

    const carteiraFinal = await servico.consultarCarteira(carteira.id);
    expect(carteiraFinal.balance.amount).toBe('75.00');
  });

  test('rejeita REFUND quando a referência não é uma BET', async () => {
    const carteira = await criarCarteira('100.00');
    const ganho = {
      ...dadosAposta(carteira, '20.00'),
      kind: TipoAposta.Ganho,
    };

    await servico.processarAposta('refund-referencia-win-original', ganho);

    const refund = await servico.processarAposta(
      'refund-referencia-win-invalida',
      {
        ...dadosAposta(carteira, '20.00'),
        kind: TipoAposta.Reembolso,
        referenceExternalTransactionId: ganho.externalTransactionId,
      },
    );

    expect(refund).toMatchObject({
      status: 'REJECTED',
      failureCode: 'INVALID_REFERENCE_KIND',
      httpStatus: 422,
    });

    const lancamentos = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM wallet_ledger_entries
       WHERE transaction_id = $1`,
      [refund.transactionId],
    );

    expect(lancamentos[0].total).toBe(0);
  });

  test('rejeita REFUND com valor diferente da transação original', async () => {
    const carteira = await criarCarteira('100.00');
    const aposta = dadosAposta(carteira, '25.00');

    await servico.processarAposta('refund-valor-original', aposta);

    const refund = await servico.processarAposta('refund-valor-diferente', {
      ...dadosAposta(carteira, '20.00'),
      kind: TipoAposta.Reembolso,
      referenceExternalTransactionId: aposta.externalTransactionId,
    });

    expect(refund).toMatchObject({
      status: 'REJECTED',
      failureCode: 'REFERENCE_AMOUNT_MISMATCH',
      httpStatus: 422,
    });
  });

  test('rejeita uma segunda reversão do mesmo tipo', async () => {
    const carteira = await criarCarteira('100.00');
    const aposta = dadosAposta(carteira, '25.00');

    await servico.processarAposta('refund-duplicado-original', aposta);

    const primeira = await servico.processarAposta(
      'refund-duplicado-primeiro',
      {
        ...dadosAposta(carteira, '25.00'),
        kind: TipoAposta.Reembolso,
        referenceExternalTransactionId: aposta.externalTransactionId,
      },
    );

    const segunda = await servico.processarAposta('refund-duplicado-segundo', {
      ...dadosAposta(carteira, '25.00'),
      kind: TipoAposta.Reembolso,
      referenceExternalTransactionId: aposta.externalTransactionId,
    });

    expect(primeira.status).toBe('PROCESSED');

    expect(segunda).toMatchObject({
      status: 'REJECTED',
      failureCode: 'REFERENCE_ALREADY_REVERSED',
      httpStatus: 422,
    });
  });

  test('mantém referência ausente pendente e a recupera quando aparece', async () => {
    const carteira = await criarCarteira('100.00');
    const externalReferenceId = randomUUID();

    const dadosReembolso = {
      ...dadosAposta(carteira, '25.00'),
      kind: TipoAposta.Reembolso,
      referenceExternalTransactionId: externalReferenceId,
    };

    const refund = await servico.processarAposta(
      'refund-referencia-pendente',
      dadosReembolso,
    );

    expect(refund).toMatchObject({
      status: 'PENDING_REFERENCE',
      httpStatus: 202,
      balance: { amount: '100.00', currency: 'BRL' },
    });

    const replay = await servico.processarAposta(
      'refund-referencia-pendente',
      dadosReembolso,
    );

    expect(replay).toMatchObject({
      transactionId: refund.transactionId,
      status: 'PENDING_REFERENCE',
      idempotentReplay: true,
      httpStatus: 202,
    });

    const pendencias = await banco.unsafe<
      { status: string; attempts: number }[]
    >(
      `SELECT status, attempts
       FROM wager_transactions
       WHERE id = $1`,
      [refund.transactionId],
    );

    expect(pendencias[0]).toMatchObject({
      status: 'PENDING_REFERENCE',
      attempts: 1,
    });

    const apostaOriginal = {
      ...dadosAposta(carteira, '25.00'),
      externalTransactionId: externalReferenceId,
    };

    await servico.processarAposta(
      'refund-referencia-original-chegou',
      apostaOriginal,
    );

    await banco.unsafe(
      `UPDATE wager_transactions
       SET next_attempt_at = now()
       WHERE id = $1`,
      [refund.transactionId],
    );

    const resultadoReprocessamento =
      await servico.reprocessarReferenciasPendentes();

    expect(resultadoReprocessamento.processadas).toBe(1);
    expect(resultadoReprocessamento.rejeitadas).toBe(0);

    const textoMetricas = await metricas.metricsText();

    expect(textoMetricas).toMatch(
      /wager_reference_reprocessing_total\{result="processed"\} [1-9]\d*/,
    );

    const transacoes = await banco.unsafe<
      {
        status: string;
        reference_transaction_id: string;
        observed_balance: string;
      }[]
    >(
      `SELECT status, reference_transaction_id,
              observed_balance::text
       FROM wager_transactions
       WHERE id = $1`,
      [refund.transactionId],
    );

    expect(transacoes[0]).toMatchObject({
      status: 'PROCESSED',
      observed_balance: '100.00',
    });

    expect(transacoes[0].reference_transaction_id).toBeTruthy();

    const carteiraFinal = await servico.consultarCarteira(carteira.id);

    expect(carteiraFinal.balance.amount).toBe('100.00');

    const lancamentos = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM wallet_ledger_entries
       WHERE transaction_id = $1`,
      [refund.transactionId],
    );

    expect(lancamentos[0].total).toBe(1);
  });

  test('worker rejeita REFUND pendente quando a BET já recebeu ROLLBACK', async () => {
    const carteira = await criarCarteira('100.00');
    const externalReferenceId = randomUUID();

    const refund = await servico.processarAposta(
      'worker-reversao-cruzada-pendente',
      {
        ...dadosAposta(carteira, '25.00'),
        kind: TipoAposta.Reembolso,
        referenceExternalTransactionId: externalReferenceId,
      },
    );

    expect(refund.status).toBe('PENDING_REFERENCE');

    const aposta = await servico.processarAposta(
      'worker-reversao-cruzada-bet',
      {
        ...dadosAposta(carteira, '25.00'),
        externalTransactionId: externalReferenceId,
      },
    );

    expect(aposta.status).toBe('PROCESSED');

    const rollback = await servico.processarAposta(
      'worker-reversao-cruzada-rollback',
      {
        ...dadosAposta(carteira, '25.00'),
        kind: TipoAposta.Estorno,
        referenceExternalTransactionId: externalReferenceId,
      },
    );

    expect(rollback.status).toBe('PROCESSED');

    await banco.unsafe(
      `UPDATE wager_transactions
       SET next_attempt_at = now()
       WHERE id = $1`,
      [refund.transactionId],
    );

    const resultado = await servico.reprocessarReferenciasPendentes();

    expect(resultado).toEqual({
      processadas: 0,
      rejeitadas: 1,
    });

    const pendente = await banco.unsafe<
      { status: string; failure_code: string }[]
    >(
      `SELECT status, failure_code
       FROM wager_transactions
       WHERE id = $1`,
      [refund.transactionId],
    );

    expect(pendente[0]).toEqual({
      status: 'REJECTED',
      failure_code: 'REFERENCE_ALREADY_REVERSED',
    });

    const lancamentosRefund = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM wallet_ledger_entries
       WHERE transaction_id = $1`,
      [refund.transactionId],
    );

    expect(lancamentosRefund[0].total).toBe(0);

    const carteiraFinal = await servico.consultarCarteira(carteira.id);
    expect(carteiraFinal.balance.amount).toBe('100.00');
  });

  test('duas instâncias reprocessam a mesma referência sem duplicar o crédito', async () => {
    const carteira = await criarCarteira('100.00');
    const externalReferenceId = randomUUID();

    const dadosReembolso = {
      ...dadosAposta(carteira, '25.00'),
      kind: TipoAposta.Reembolso,
      referenceExternalTransactionId: externalReferenceId,
    };

    const refund = await servico.processarAposta(
      'refund-duas-instancias',
      dadosReembolso,
    );

    expect(refund.status).toBe('PENDING_REFERENCE');

    const apostaOriginal = {
      ...dadosAposta(carteira, '25.00'),
      externalTransactionId: externalReferenceId,
    };

    const aposta = await servico.processarAposta(
      'refund-duas-instancias-original',
      apostaOriginal,
    );

    expect(aposta.status).toBe('PROCESSED');

    await banco.unsafe(
      `UPDATE wager_transactions
      SET next_attempt_at = now()
      WHERE id = $1`,
      [refund.transactionId],
    );

    const ormConcorrente = await MikroORM.init({
      driver: PostgreSqlDriver,
      clientUrl: databaseUrl,
      entities: [],
      discovery: {
        warnWhenNoEntities: false,
      },
    });

    try {
      const servicoConcorrente = new ServicoFinanceiro(
        ormConcorrente,
        new MetricasService(),
      );

      const [resultadoUm, resultadoDois] = await Promise.all([
        servico.reprocessarReferenciasPendentes(),
        servicoConcorrente.reprocessarReferenciasPendentes(),
      ]);

      expect(
        resultadoUm.processadas + resultadoDois.processadas,
      ).toBe(1);

      expect(
        resultadoUm.rejeitadas + resultadoDois.rejeitadas,
      ).toBe(0);

      const transacoes = await banco.unsafe<
        {
          status: string;
          reference_transaction_id: string | null;
          observed_balance: string;
        }[]
      >(
        `SELECT status, reference_transaction_id,
                observed_balance::text
        FROM wager_transactions
        WHERE id = $1`,
        [refund.transactionId],
      );

      expect(transacoes).toHaveLength(1);
      expect(transacoes[0].status).toBe('PROCESSED');
      expect(transacoes[0].reference_transaction_id).toBeTruthy();
      expect(transacoes[0].observed_balance).toBe('100.00');

      const lancamentos = await banco.unsafe<
        { total: number; total_creditado: string }[]
      >(
        `SELECT COUNT(*)::int AS total,
                COALESCE(SUM(amount), 0)::text AS total_creditado
        FROM wallet_ledger_entries
        WHERE transaction_id = $1
        AND direction = 'CREDIT'`,
        [refund.transactionId],
      );

      expect(lancamentos[0].total).toBe(1);
      expect(lancamentos[0].total_creditado).toBe('25.00');

      const carteiraFinal = await servico.consultarCarteira(carteira.id);

      expect(carteiraFinal.balance.amount).toBe('100.00');
    } finally {
      await ormConcorrente.close(true);
    }
  });

  test('processa ROLLBACK de BET e devolve o valor debitado', async () => {
    const carteira = await criarCarteira('100.00');
    const aposta = dadosAposta(carteira, '25.00');

    const bet = await servico.processarAposta('rollback-bet-original', aposta);

    const rollback = await servico.processarAposta('rollback-bet-reversao', {
      ...dadosAposta(carteira, '25.00'),
      kind: TipoAposta.Estorno,
      referenceExternalTransactionId: aposta.externalTransactionId,
    });

    expect(bet).toMatchObject({
      status: 'PROCESSED',
      balance: { amount: '75.00', currency: 'BRL' },
    });

    expect(rollback).toMatchObject({
      status: 'PROCESSED',
      balance: { amount: '100.00', currency: 'BRL' },
    });

    const lancamentos = await banco.unsafe<
      { direction: string; amount: string }[]
    >(
      `SELECT direction, amount::text
       FROM wallet_ledger_entries
       WHERE transaction_id = $1`,
      [rollback.transactionId],
    );

    expect([...lancamentos]).toEqual([
      { direction: 'CREDIT', amount: '25.00' },
    ]);
  });

  test('rejeita reversão quando não há saldo suficiente', async () => {
    const carteira = await criarCarteira('100.00');

    const ganho = {
      ...dadosAposta(carteira, '30.00'),
      kind: TipoAposta.Ganho,
    };

    await servico.processarAposta('rollback-insuficiente-win', ganho);

    await servico.processarAposta(
      'rollback-insuficiente-bet',
      dadosAposta(carteira, '130.00'),
    );

    const rollback = await servico.processarAposta(
      'rollback-insuficiente-reversao',
      {
        ...dadosAposta(carteira, '30.00'),
        kind: TipoAposta.Estorno,
        referenceExternalTransactionId: ganho.externalTransactionId,
      },
    );

    expect(rollback).toMatchObject({
      status: 'REJECTED',
      failureCode: 'REVERSAL_INSUFFICIENT_FUNDS',
      httpStatus: 422,
      balance: { amount: '0.00', currency: 'BRL' },
    });

    const lancamentos = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM wallet_ledger_entries
       WHERE transaction_id = $1`,
      [rollback.transactionId],
    );

    expect(lancamentos[0].total).toBe(0);

    const carteiraFinal = await servico.consultarCarteira(carteira.id);
    expect(carteiraFinal.balance.amount).toBe('0.00');
  });

  test('rejeita referência não encontrada após esgotar as tentativas', async () => {
    const carteira = await criarCarteira('100.00');

    const dadosReembolso = {
      ...dadosAposta(carteira, '25.00'),
      kind: TipoAposta.Reembolso,
      referenceExternalTransactionId: randomUUID(),
    };

    const refund = await servico.processarAposta(
      'refund-referencia-esgotada',
      dadosReembolso,
    );

    expect(refund.status).toBe('PENDING_REFERENCE');

    await banco.unsafe(
      `UPDATE wager_transactions
       SET attempts = 5,
           next_attempt_at = now()
       WHERE id = $1`,
      [refund.transactionId],
    );

    const resultado = await servico.reprocessarReferenciasPendentes();

    expect(resultado).toEqual({
      processadas: 0,
      rejeitadas: 1,
    });

    const textoMetricas = await metricas.metricsText();

    expect(textoMetricas).toMatch(
      /wager_reference_reprocessing_total\{result="rejected"\} [1-9]\d*/,
    );

    const transacao = await banco.unsafe<
      {
        status: string;
        failure_code: string;
        next_attempt_at: Date | null;
      }[]
    >(
      `SELECT status, failure_code, next_attempt_at
       FROM wager_transactions
       WHERE id = $1`,
      [refund.transactionId],
    );

    expect(transacao[0]).toMatchObject({
      status: 'REJECTED',
      failure_code: 'REFERENCE_NOT_FOUND',
      next_attempt_at: null,
    });

    const eventos = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM outbox_messages
       WHERE aggregate_id = $1
       AND event_type = 'WagerTransactionRejected'`,
      [carteira.id],
    );

    expect(eventos[0].total).toBeGreaterThanOrEqual(1);

    const carteiraFinal = await servico.consultarCarteira(carteira.id);
    expect(carteiraFinal.balance.amount).toBe('100.00');
  });

  test('duas reversões simultâneas da mesma BET geram apenas um crédito', async () => {
    const carteira = await criarCarteira('100.00');
    const aposta = dadosAposta(carteira, '25.00');

    await servico.processarAposta('refund-concorrente-original', aposta);

    const resultados = await Promise.all([
      servico.processarAposta('refund-concorrente-um', {
        ...dadosAposta(carteira, '25.00'),
        kind: TipoAposta.Reembolso,
        referenceExternalTransactionId: aposta.externalTransactionId,
      }),
      servico.processarAposta('refund-concorrente-dois', {
        ...dadosAposta(carteira, '25.00'),
        kind: TipoAposta.Reembolso,
        referenceExternalTransactionId: aposta.externalTransactionId,
      }),
    ]);

    expect(
      resultados.filter((resultado) => resultado.status === 'PROCESSED'),
    ).toHaveLength(1);

    expect(
      resultados.filter((resultado) => resultado.status === 'REJECTED'),
    ).toHaveLength(1);

    const carteiraFinal = await servico.consultarCarteira(carteira.id);
    expect(carteiraFinal.balance.amount).toBe('100.00');

    const lancamentos = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM wallet_ledger_entries
       WHERE wallet_id = $1
       AND direction = 'CREDIT'
       AND transaction_id IN (
         SELECT id
         FROM wager_transactions
         WHERE reference_external_transaction_id = $2
         AND kind = 'REFUND'
         AND status = 'PROCESSED'
       )`,
      [carteira.id, aposta.externalTransactionId],
    );

    expect(lancamentos[0].total).toBe(1);
  });
});

describe('Inbox — integração com PostgreSQL', () => {
  test('registra a mensagem e o processamento financeiro atomicamente', async () => {
    const carteira = await criarCarteira('100.00');
    const aposta = dadosAposta(carteira, '30.00');

    const resultado = await servico.processarAposta(
      'inbox-processamento-normal',
      aposta,
      'correlation-inbox-normal',
      {
        consumerName: 'wager-transactions-v1',
        messageId: 'mensagem-inbox-normal',
      },
    );

    expect(resultado.status).toBe('PROCESSED');

    const mensagens = await banco.unsafe<
      {
        consumer_name: string;
        message_id: string;
        payload_hash: string;
        processed_at: Date | null;
      }[]
    >(
      `SELECT consumer_name, message_id, payload_hash, processed_at
       FROM inbox_messages
       WHERE consumer_name = $1
       AND message_id = $2`,
      ['wager-transactions-v1', 'mensagem-inbox-normal'],
    );

    expect(mensagens).toHaveLength(1);
    expect(mensagens[0].payload_hash).toBeTruthy();
    expect(mensagens[0].processed_at).not.toBeNull();

    const carteiraFinal = await servico.consultarCarteira(carteira.id);
    expect(carteiraFinal.balance.amount).toBe('70.00');
  });

  test('redelivery da mesma mensagem não duplica o débito', async () => {
    const carteira = await criarCarteira('100.00');
    const aposta = dadosAposta(carteira, '30.00');

    const inbox = {
      consumerName: 'wager-transactions-v1',
      messageId: 'mensagem-inbox-redelivery',
    };

    const primeira = await servico.processarAposta(
      'inbox-redelivery',
      aposta,
      undefined,
      inbox,
    );

    const segunda = await servico.processarAposta(
      'inbox-redelivery',
      aposta,
      undefined,
      inbox,
    );

    expect(primeira.status).toBe('PROCESSED');
    expect(primeira.idempotentReplay).toBe(false);

    expect(segunda.status).toBe('PROCESSED');
    expect(segunda.idempotentReplay).toBe(true);
    expect(segunda.transactionId).toBe(primeira.transactionId);
    expect(segunda.balance.amount).toBe('70.00');

    const mensagens = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM inbox_messages
       WHERE consumer_name = $1
       AND message_id = $2`,
      [inbox.consumerName, inbox.messageId],
    );

    expect(mensagens[0].total).toBe(1);

    const lancamentos = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM wallet_ledger_entries
       WHERE transaction_id = $1`,
      [primeira.transactionId],
    );

    expect(lancamentos[0].total).toBe(1);

    const carteiraFinal = await servico.consultarCarteira(carteira.id);
    expect(carteiraFinal.balance.amount).toBe('70.00');
  });

  test('rejeita reutilizar MessageId com conteúdo diferente', async () => {
    const carteira = await criarCarteira('100.00');
    const aposta = dadosAposta(carteira, '30.00');

    const inbox = {
      consumerName: 'wager-transactions-v1',
      messageId: 'mensagem-inbox-conflito',
    };

    await servico.processarAposta(
      'inbox-message-id-conflito',
      aposta,
      undefined,
      inbox,
    );

    const apostaAlterada = {
      ...aposta,
      money: {
        amount: '40.00',
        currency: 'BRL',
      },
    };

    await expect(
      servico.processarAposta(
        'inbox-message-id-conflito',
        apostaAlterada,
        undefined,
        inbox,
      ),
    ).rejects.toBeInstanceOf(ConflictException);

    const carteiraFinal = await servico.consultarCarteira(carteira.id);
    expect(carteiraFinal.balance.amount).toBe('70.00');

    const mensagens = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM inbox_messages
       WHERE consumer_name = $1
       AND message_id = $2`,
      [inbox.consumerName, inbox.messageId],
    );

    expect(mensagens[0].total).toBe(1);
  });

  test('rollback financeiro também desfaz a inserção no Inbox', async () => {
    const carteira = await criarCarteira('100.00');

    const aposta = {
      ...dadosAposta(carteira, '30.00'),
      walletId: randomUUID(),
    };

    const inbox = {
      consumerName: 'wager-transactions-v1',
      messageId: 'mensagem-inbox-rollback',
    };

    await expect(
      servico.processarAposta('inbox-rollback', aposta, undefined, inbox),
    ).rejects.toThrow();

    const mensagens = await banco.unsafe<{ total: number }[]>(
      `SELECT COUNT(*)::int AS total
       FROM inbox_messages
       WHERE consumer_name = $1
       AND message_id = $2`,
      [inbox.consumerName, inbox.messageId],
    );

    expect(mensagens[0].total).toBe(0);

    const carteiraFinal = await servico.consultarCarteira(carteira.id);
    expect(carteiraFinal.balance.amount).toBe('100.00');
  });
});

describe('consumidor SQS — integração com MiniStack e PostgreSQL', () => {
  test('consome uma BET, confirma a mensagem e registra o débito no banco', async () => {
    const cliente = new SQSClient({
      endpoint: process.env.AWS_ENDPOINT ?? 'http://localhost:4566',
      region: process.env.AWS_REGION ?? 'us-east-1',
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
      },
    });

    const nomeFila = `wager-consumer-test-${randomUUID().replaceAll('-', '')}.fifo`;

    let urlFila: string | undefined;
    let consumidor: ServicoConsumidorSqs | undefined;

    const urlAnterior = process.env.AWS_TRANSACTIONS_QUEUE_URL;

    try {
      const respostaFila = await cliente.send(
        new CreateQueueCommand({
          QueueName: nomeFila,
          Attributes: {
            FifoQueue: 'true',
            ContentBasedDeduplication: 'false',
            VisibilityTimeout: '120',
          },
        }),
      );

      urlFila = respostaFila.QueueUrl;

      if (!urlFila) {
        throw new Error('O MiniStack não retornou a URL da fila de teste.');
      }

      process.env.AWS_TRANSACTIONS_QUEUE_URL = urlFila;

      const carteira = await criarCarteira('100.00');
      const aposta = dadosAposta(carteira, '30.00');

      const envio = await cliente.send(
        new SendMessageCommand({
          QueueUrl: urlFila,
          MessageBody: JSON.stringify({
            ...aposta,
            correlationId: 'correlation-consumidor-integracao',
          }),
          MessageGroupId: 'grupo-integracao',
          MessageDeduplicationId: randomUUID(),
        }),
      );

      expect(envio.MessageId).toBeTruthy();

      consumidor = new ServicoConsumidorSqs(servico, new MetricasService());

      await consumidor.consumirMensagens();

      const carteiraFinal = await servico.consultarCarteira(carteira.id);

      expect(carteiraFinal.balance.amount).toBe('70.00');

      const transacoes = await banco.unsafe<{ id: string }[]>(
        `SELECT id
         FROM wager_transactions
         WHERE external_transaction_id = $1`,
        [aposta.externalTransactionId],
      );

      expect(transacoes).toHaveLength(1);

      const lancamentos = await banco.unsafe<{ total: number }[]>(
        `SELECT COUNT(*)::int AS total
         FROM wallet_ledger_entries
         WHERE transaction_id = $1
         AND direction = 'DEBIT'`,
        [transacoes[0].id],
      );

      expect(lancamentos[0].total).toBe(1);

      const mensagensInbox = await banco.unsafe<
        { total: number; processadas: number }[]
      >(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(processed_at)::int AS processadas
         FROM inbox_messages
         WHERE consumer_name = $1
         AND message_id = $2`,
        ['wager-transactions-v1', envio.MessageId],
      );

      expect(mensagensInbox[0].total).toBe(1);
      expect(mensagensInbox[0].processadas).toBe(1);

      const atributosFila = await cliente.send(
        new GetQueueAttributesCommand({
          QueueUrl: urlFila,
          AttributeNames: [
            'ApproximateNumberOfMessages',
            'ApproximateNumberOfMessagesNotVisible',
          ],
        }),
      );

      expect(
        Number(atributosFila.Attributes?.ApproximateNumberOfMessages ?? 0),
      ).toBe(0);

      expect(
        Number(
          atributosFila.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0,
        ),
      ).toBe(0);
    } finally {
      if (consumidor) {
        await consumidor.onModuleDestroy();
      }

      if (urlFila) {
        await cliente.send(
          new DeleteQueueCommand({
            QueueUrl: urlFila,
          }),
        );
      }

      if (urlAnterior === undefined) {
        delete process.env.AWS_TRANSACTIONS_QUEUE_URL;
      } else {
        process.env.AWS_TRANSACTIONS_QUEUE_URL = urlAnterior;
      }

      cliente.destroy();
    }
  });

  test('não confirma mensagem inválida e permite seu redirecionamento para a DLQ', async () => {
    const cliente = new SQSClient({
      endpoint: process.env.AWS_ENDPOINT ?? 'http://localhost:4566',
      region: process.env.AWS_REGION ?? 'us-east-1',
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
      },
    });

    const sufixo = randomUUID().replaceAll('-', '');
    const nomeDlq = `wager-dlq-test-${sufixo}.fifo`;
    const nomeFila = `wager-retry-test-${sufixo}.fifo`;

    let urlDlq: string | undefined;
    let urlFila: string | undefined;
    let consumidor: ServicoConsumidorSqs | undefined;
    const urlAnterior = process.env.AWS_TRANSACTIONS_QUEUE_URL;
    const esperaAnterior = process.env.SQS_WAIT_TIME_SECONDS;
    const visibilidadeAnterior = process.env.SQS_VISIBILITY_TIMEOUT_SECONDS;

    try {
      const respostaDlq = await cliente.send(
        new CreateQueueCommand({
          QueueName: nomeDlq,
          Attributes: {
            FifoQueue: 'true',
            ContentBasedDeduplication: 'false',
          },
        }),
      );

      urlDlq = respostaDlq.QueueUrl;

      if (!urlDlq) {
        throw new Error('O MiniStack não retornou a URL da DLQ.');
      }

      const atributosDlq = await cliente.send(
        new GetQueueAttributesCommand({
          QueueUrl: urlDlq,
          AttributeNames: ['QueueArn'],
        }),
      );

      const arnDlq = atributosDlq.Attributes?.QueueArn;

      if (!arnDlq) {
        throw new Error('Não foi possível obter o ARN da DLQ.');
      }

      const respostaFila = await cliente.send(
        new CreateQueueCommand({
          QueueName: nomeFila,
          Attributes: {
            FifoQueue: 'true',
            ContentBasedDeduplication: 'false',
            VisibilityTimeout: '1',
            RedrivePolicy: JSON.stringify({
              deadLetterTargetArn: arnDlq,
              maxReceiveCount: '5',
            }),
          },
        }),
      );

      urlFila = respostaFila.QueueUrl;

      if (!urlFila) {
        throw new Error('O MiniStack não retornou a URL da fila.');
      }

      process.env.AWS_TRANSACTIONS_QUEUE_URL = urlFila;

      // Configura tempos reduzidos exclusivamente para este teste.
      process.env.SQS_WAIT_TIME_SECONDS = '0';
      process.env.SQS_VISIBILITY_TIMEOUT_SECONDS = '1';

      await cliente.send(
        new SendMessageCommand({
          QueueUrl: urlFila,
          MessageBody: '{json-invalido',
          MessageGroupId: 'grupo-dlq',
          MessageDeduplicationId: randomUUID(),
        }),
      );

      consumidor = new ServicoConsumidorSqs(servico, metricas);

      // Cada recebimento falha e deixa a mensagem sem confirmação.
      for (let tentativa = 1; tentativa <= 6; tentativa++) {
        await consumidor.consumirMensagens();

        await new Promise((resolve) => setTimeout(resolve, 1100));
      }

      let quantidadeNaDlq = 0;

      // Aguarda o redirecionamento assíncrono para a DLQ.
      for (let tentativa = 0; tentativa < 10; tentativa++) {
        const atributos = await cliente.send(
          new GetQueueAttributesCommand({
            QueueUrl: urlDlq,
            AttributeNames: ['ApproximateNumberOfMessages'],
          }),
        );

        quantidadeNaDlq = Number(
          atributos.Attributes?.ApproximateNumberOfMessages ?? 0,
        );

        if (quantidadeNaDlq > 0) {
          break;
        }

        await new Promise((resolve) => setTimeout(resolve, 250));
      }

      expect(quantidadeNaDlq).toBe(1);

      const mensagensDlq = await cliente.send(
        new ReceiveMessageCommand({
          QueueUrl: urlDlq,
          MaxNumberOfMessages: 1,
          WaitTimeSeconds: 2,
        }),
      );

      expect(mensagensDlq.Messages).toHaveLength(1);
      expect(mensagensDlq.Messages?.[0].Body).toBe('{json-invalido');
    } finally {
      try {
        if (consumidor) {
          await consumidor.onModuleDestroy();
        }
      } finally {
        try {
          if (urlFila) {
            await cliente.send(new DeleteQueueCommand({ QueueUrl: urlFila }));
          }
        } finally {
          try {
            if (urlDlq) {
              await cliente.send(new DeleteQueueCommand({ QueueUrl: urlDlq }));
            }
          } finally {
            if (urlAnterior === undefined) {
              delete process.env.AWS_TRANSACTIONS_QUEUE_URL;
            } else {
              process.env.AWS_TRANSACTIONS_QUEUE_URL = urlAnterior;
            }

            if (esperaAnterior === undefined) {
              delete process.env.SQS_WAIT_TIME_SECONDS;
            } else {
              process.env.SQS_WAIT_TIME_SECONDS = esperaAnterior;
            }

            if (visibilidadeAnterior === undefined) {
              delete process.env.SQS_VISIBILITY_TIMEOUT_SECONDS;
            } else {
              process.env.SQS_VISIBILITY_TIMEOUT_SECONDS = visibilidadeAnterior;
            }

            cliente.destroy();
          }
        }
      }
    }
  }, 20_000);

  test('reentrega após falha no DeleteMessage não duplica o débito', async () => {
    const cliente = new SQSClient({
      endpoint: process.env.AWS_ENDPOINT ?? 'http://localhost:4566',
      region: process.env.AWS_REGION ?? 'us-east-1',
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
      },
    });

    const nomeFila = `wager-redelivery-test-${randomUUID().replaceAll('-', '')}.fifo`;

    let urlFila: string | undefined;
    let consumidor: ServicoConsumidorSqs | undefined;

    const urlAnterior = process.env.AWS_TRANSACTIONS_QUEUE_URL;
    const esperaAnterior = process.env.SQS_WAIT_TIME_SECONDS;
    const visibilidadeAnterior = process.env.SQS_VISIBILITY_TIMEOUT_SECONDS;

    let falhaConfirmacaoInjetada = false;
    let tentativasConfirmacao = 0;

    try {
      const respostaFila = await cliente.send(
        new CreateQueueCommand({
          QueueName: nomeFila,
          Attributes: {
            FifoQueue: 'true',
            ContentBasedDeduplication: 'false',
            VisibilityTimeout: '1',
          },
        }),
      );

      urlFila = respostaFila.QueueUrl;

      if (!urlFila) {
        throw new Error('O MiniStack não retornou a URL da fila.');
      }

      process.env.AWS_TRANSACTIONS_QUEUE_URL = urlFila;
      process.env.SQS_WAIT_TIME_SECONDS = '0';
      process.env.SQS_VISIBILITY_TIMEOUT_SECONDS = '1';

      const carteira = await criarCarteira('100.00');
      const aposta = dadosAposta(carteira, '30.00');

      const envio = await cliente.send(
        new SendMessageCommand({
          QueueUrl: urlFila,
          MessageBody: JSON.stringify({
            ...aposta,
            correlationId: 'correlation-redelivery-falha-ack',
          }),
          MessageGroupId: 'grupo-redelivery',
          MessageDeduplicationId: randomUUID(),
        }),
      );

      expect(envio.MessageId).toBeTruthy();

      consumidor = new ServicoConsumidorSqs(
        servico,
        new MetricasService(),
      );

      // Intercepta somente a primeira confirmação.
      // Recebimento e processamento continuam usando o MiniStack
      // e o PostgreSQL reais.
      const clienteConsumidor = (
        consumidor as unknown as { cliente: SQSClient }
      ).cliente;

      const enviarOriginal = clienteConsumidor.send.bind(
        clienteConsumidor,
      );

      Object.defineProperty(clienteConsumidor, 'send', {
        configurable: true,
        value: (comando: object, ...argumentos: unknown[]) => {
          if (comando instanceof DeleteMessageCommand) {
            tentativasConfirmacao++;

            if (!falhaConfirmacaoInjetada) {
              falhaConfirmacaoInjetada = true;

              return Promise.reject(
                new Error('Falha simulada após o commit financeiro.'),
              );
            }
          }

          return Reflect.apply(enviarOriginal, clienteConsumidor, [
            comando,
            ...argumentos,
          ]);
        },
      });

      // Primeira entrega: processa financeiramente, mas falha no ACK.
      await consumidor.consumirMensagens();

      expect(falhaConfirmacaoInjetada).toBe(true);
      expect(tentativasConfirmacao).toBe(1);

      const carteiraAposPrimeiraEntrega =
        await servico.consultarCarteira(carteira.id);

      expect(carteiraAposPrimeiraEntrega.balance.amount).toBe('70.00');

      const inboxPrimeiraEntrega = await banco.unsafe<
        { total: number; processadas: number }[]
      >(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(processed_at)::int AS processadas
         FROM inbox_messages
         WHERE consumer_name = $1
         AND message_id = $2`,
        ['wager-transactions-v1', envio.MessageId],
      );

      expect(inboxPrimeiraEntrega[0].total).toBe(1);
      expect(inboxPrimeiraEntrega[0].processadas).toBe(1);

      // Aguarda o backoff de 2 segundos aplicado pelo consumidor,
      // com uma margem para a expiração da visibilidade no MiniStack.
      await new Promise((resolve) => setTimeout(resolve, 2300));

      // Segunda entrega: a Inbox reconhece a mensagem já processada.
      // A confirmação agora ocorre normalmente no MiniStack.
      await consumidor.consumirMensagens();

      expect(tentativasConfirmacao).toBe(2);

      const carteiraFinal = await servico.consultarCarteira(carteira.id);

      expect(carteiraFinal.balance.amount).toBe('70.00');

      const transacoes = await banco.unsafe<{ id: string }[]>(
        `SELECT id
         FROM wager_transactions
         WHERE external_transaction_id = $1`,
        [aposta.externalTransactionId],
      );

      expect(transacoes).toHaveLength(1);

      const lancamentos = await banco.unsafe<{ total: number }[]>(
        `SELECT COUNT(*)::int AS total
         FROM wallet_ledger_entries
         WHERE transaction_id = $1
         AND direction = 'DEBIT'`,
        [transacoes[0].id],
      );

      expect(lancamentos[0].total).toBe(1);

      const mensagensInbox = await banco.unsafe<
        { total: number; processadas: number }[]
      >(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(processed_at)::int AS processadas
         FROM inbox_messages
         WHERE consumer_name = $1
         AND message_id = $2`,
        ['wager-transactions-v1', envio.MessageId],
      );

      expect(mensagensInbox[0].total).toBe(1);
      expect(mensagensInbox[0].processadas).toBe(1);

      const atributosFila = await cliente.send(
        new GetQueueAttributesCommand({
          QueueUrl: urlFila,
          AttributeNames: [
            'ApproximateNumberOfMessages',
            'ApproximateNumberOfMessagesNotVisible',
          ],
        }),
      );

      expect(
        Number(atributosFila.Attributes?.ApproximateNumberOfMessages ?? 0),
      ).toBe(0);

      expect(
        Number(
          atributosFila.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0,
        ),
      ).toBe(0);
    } finally {
      try {
        if (consumidor) {
          await consumidor.onModuleDestroy();
        }
      } finally {
        try {
          if (urlFila) {
            await cliente.send(
              new DeleteQueueCommand({ QueueUrl: urlFila }),
            );
          }
        } finally {
          if (urlAnterior === undefined) {
            delete process.env.AWS_TRANSACTIONS_QUEUE_URL;
          } else {
            process.env.AWS_TRANSACTIONS_QUEUE_URL = urlAnterior;
          }

          if (esperaAnterior === undefined) {
            delete process.env.SQS_WAIT_TIME_SECONDS;
          } else {
            process.env.SQS_WAIT_TIME_SECONDS = esperaAnterior;
          }

          if (visibilidadeAnterior === undefined) {
            delete process.env.SQS_VISIBILITY_TIMEOUT_SECONDS;
          } else {
            process.env.SQS_VISIBILITY_TIMEOUT_SECONDS =
              visibilidadeAnterior;
          }

          cliente.destroy();
        }
      }
    }
  }, 15_000);

  test('recupera mensagem após morte real do consumidor depois do commit e antes do ACK', async () => {
    const cliente = new SQSClient({
      endpoint: process.env.AWS_ENDPOINT ?? 'http://localhost:4566',
      region: process.env.AWS_REGION ?? 'us-east-1',
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
      },
    });

    const nomeFila = `wager-consumer-crash-${randomUUID().replaceAll('-', '')}.fifo`;

    let urlFila: string | undefined;
    let consumidor: ServicoConsumidorSqs | undefined;

    const urlAnterior = process.env.AWS_TRANSACTIONS_QUEUE_URL;
    const esperaAnterior = process.env.SQS_WAIT_TIME_SECONDS;
    const visibilidadeAnterior = process.env.SQS_VISIBILITY_TIMEOUT_SECONDS;

    try {
      const respostaFila = await cliente.send(
        new CreateQueueCommand({
          QueueName: nomeFila,
          Attributes: {
            FifoQueue: 'true',
            ContentBasedDeduplication: 'false',
            VisibilityTimeout: '1',
          },
        }),
      );

      urlFila = respostaFila.QueueUrl;

      if (!urlFila) {
        throw new Error('O MiniStack não retornou a URL da fila.');
      }

      process.env.AWS_TRANSACTIONS_QUEUE_URL = urlFila;
      process.env.SQS_WAIT_TIME_SECONDS = '0';
      process.env.SQS_VISIBILITY_TIMEOUT_SECONDS = '1';

      const carteira = await criarCarteira('100.00');
      const aposta = dadosAposta(carteira, '30.00');

      const envio = await cliente.send(
        new SendMessageCommand({
          QueueUrl: urlFila,
          MessageBody: JSON.stringify({
            ...aposta,
            correlationId: 'correlation-consumer-crash',
          }),
          MessageGroupId: 'grupo-consumer-crash',
          MessageDeduplicationId: randomUUID(),
        }),
      );

      expect(envio.MessageId).toBeTruthy();

      // Processo Bun independente, com conexão própria ao PostgreSQL.
      const processo = Bun.spawn(
        [
          process.execPath,
          'run',
          'test/fixtures/consumer-crash.ts',
        ],
        {
          cwd: process.cwd(),
          env: {
            DATABASE_URL_TEST: databaseUrl,
            AWS_ENDPOINT: process.env.AWS_ENDPOINT ?? 'http://localhost:4566',
            AWS_REGION: process.env.AWS_REGION ?? 'us-east-1',
            AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID ?? 'test',
            AWS_SECRET_ACCESS_KEY:
              process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
            AWS_TRANSACTIONS_QUEUE_URL: urlFila,
            SQS_WAIT_TIME_SECONDS: '0',
            SQS_VISIBILITY_TIMEOUT_SECONDS: '1',
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );

      const codigoSaida = await processo.exited;
      const saida = await new Response(processo.stdout).text();
      const erros = await new Response(processo.stderr).text();

      if (codigoSaida !== 73) {
        throw new Error(
          [
            `O consumidor terminou com código ${codigoSaida}, em vez de 73.`,
            `Saída: ${saida}`,
            `Erros: ${erros}`,
          ].join('\n'),
        );
      }

      // Confirma que a operação financeira foi persistida antes do crash.
      const carteiraAposCrash = await servico.consultarCarteira(carteira.id);

      expect(carteiraAposCrash.balance.amount).toBe('70.00');

      const transacoesAposCrash = await banco.unsafe<{ id: string }[]>(
        `SELECT id
         FROM wager_transactions
         WHERE external_transaction_id = $1`,
        [aposta.externalTransactionId],
      );

      expect(transacoesAposCrash).toHaveLength(1);

      const inboxAposCrash = await banco.unsafe<
        { total: number; processadas: number }[]
      >(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(processed_at)::int AS processadas
         FROM inbox_messages
         WHERE consumer_name = $1
         AND message_id = $2`,
        ['wager-transactions-v1', envio.MessageId],
      );

      expect(inboxAposCrash[0].total).toBe(1);
      expect(inboxAposCrash[0].processadas).toBe(1);

      // O processo morreu antes do ACK. Aguarda a visibilidade expirar.
      await new Promise((resolve) => setTimeout(resolve, 1_200));

      // Um novo consumidor recebe a mesma mensagem e reconhece a Inbox.
      consumidor = new ServicoConsumidorSqs(servico, metricas);

      await consumidor.consumirMensagens();

      const carteiraFinal = await servico.consultarCarteira(carteira.id);

      expect(carteiraFinal.balance.amount).toBe('70.00');

      const transacoesFinais = await banco.unsafe<{ id: string }[]>(
        `SELECT id
         FROM wager_transactions
         WHERE external_transaction_id = $1`,
        [aposta.externalTransactionId],
      );

      expect(transacoesFinais).toHaveLength(1);

      const lancamentos = await banco.unsafe<{ total: number }[]>(
        `SELECT COUNT(*)::int AS total
         FROM wallet_ledger_entries
         WHERE transaction_id = $1
         AND direction = 'DEBIT'`,
        [transacoesFinais[0].id],
      );

      expect(lancamentos[0].total).toBe(1);

      const inboxFinal = await banco.unsafe<
        { total: number; processadas: number }[]
      >(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(processed_at)::int AS processadas
         FROM inbox_messages
         WHERE consumer_name = $1
         AND message_id = $2`,
        ['wager-transactions-v1', envio.MessageId],
      );

      expect(inboxFinal[0].total).toBe(1);
      expect(inboxFinal[0].processadas).toBe(1);

      const atributosFila = await cliente.send(
        new GetQueueAttributesCommand({
          QueueUrl: urlFila,
          AttributeNames: [
            'ApproximateNumberOfMessages',
            'ApproximateNumberOfMessagesNotVisible',
          ],
        }),
      );

      expect(
        Number(atributosFila.Attributes?.ApproximateNumberOfMessages ?? 0),
      ).toBe(0);

      expect(
        Number(
          atributosFila.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0,
        ),
      ).toBe(0);
    } finally {
      try {
        if (consumidor) {
          await consumidor.onModuleDestroy();
        }
      } finally {
        try {
          if (urlFila) {
            await cliente.send(
              new DeleteQueueCommand({ QueueUrl: urlFila }),
            );
          }
        } finally {
          if (urlAnterior === undefined) {
            delete process.env.AWS_TRANSACTIONS_QUEUE_URL;
          } else {
            process.env.AWS_TRANSACTIONS_QUEUE_URL = urlAnterior;
          }

          if (esperaAnterior === undefined) {
            delete process.env.SQS_WAIT_TIME_SECONDS;
          } else {
            process.env.SQS_WAIT_TIME_SECONDS = esperaAnterior;
          }

          if (visibilidadeAnterior === undefined) {
            delete process.env.SQS_VISIBILITY_TIMEOUT_SECONDS;
          } else {
            process.env.SQS_VISIBILITY_TIMEOUT_SECONDS = visibilidadeAnterior;
          }

          cliente.destroy();
        }
      }
    }
  }, 20_000);

  test.skipIf(process.platform === 'win32')(
  'SIGTERM aguarda o consumidor concluir o processamento e confirmar a mensagem',
  async () => {
      const clienteTeste = new SQSClient({
          endpoint: process.env.AWS_ENDPOINT ?? 'http://localhost:4566',
          region: process.env.AWS_REGION ?? 'us-east-1',
          credentials: {
              accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
              secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
          },
      });

      const nomeFila =
          `wager-consumer-sigterm-${randomUUID().replaceAll('-', '')}.fifo`;

      let urlFila: string | undefined;
      let processo: ReturnType<typeof spawn> | undefined;

      let saida = '';
      let erros = '';

      const urlAnterior = process.env.AWS_TRANSACTIONS_QUEUE_URL;
      const esperaAnterior = process.env.SQS_WAIT_TIME_SECONDS;
      const visibilidadeAnterior =
          process.env.SQS_VISIBILITY_TIMEOUT_SECONDS;

      const aguardarSaida = async (
          condicao: () => boolean,
          descricao: string,
          timeoutMs = 15000,
      ): Promise<void> => {
          const inicio = Date.now();

          while (!condicao()) {
              if (Date.now() - inicio >= timeoutMs) {
                  throw new Error(
                      `Tempo esgotado aguardando ${descricao}.\n` +
                      `Saída: ${saida}\nErros: ${erros}`,
                  );
              }

              await new Promise<void>((resolver) => {
                  setTimeout(resolver, 25);
              });
          }
      };

      try {
          const criada = await clienteTeste.send(
              new CreateQueueCommand({
                  QueueName: nomeFila,
                  Attributes: {
                      FifoQueue: 'true',
                      ContentBasedDeduplication: 'false',
                      VisibilityTimeout: '120',
                  },
              }),
          );

          urlFila = criada.QueueUrl;

          expect(urlFila).toBeDefined();

          if (!urlFila) {
              throw new Error('A fila de teste não retornou QueueUrl.');
          }

          const carteira = await criarCarteira('100.00');
          const aposta = dadosAposta(carteira, '30.00');

          const envio = await clienteTeste.send(
              new SendMessageCommand({
                  QueueUrl: urlFila,
                  MessageBody: JSON.stringify({
                      ...aposta,
                      correlationId: 'correlation-consumer-sigterm',
                  }),
                  MessageGroupId: 'grupo-consumer-sigterm',
                  MessageDeduplicationId: randomUUID(),
              }),
          );

          expect(envio.MessageId).toBeDefined();

          process.env.AWS_TRANSACTIONS_QUEUE_URL = urlFila;
          process.env.SQS_WAIT_TIME_SECONDS = '0';
          process.env.SQS_VISIBILITY_TIMEOUT_SECONDS = '120';

          processo = spawn(
              process.execPath,
              ['run', fixtureSigterm],
              {
                  cwd: process.cwd(),
                  env: {
                      ...process.env,
                      DATABASE_URL_TEST: databaseUrl,
                      AWS_ENDPOINT:
                          process.env.AWS_ENDPOINT ??
                          'http://localhost:4566',
                      AWS_REGION:
                          process.env.AWS_REGION ?? 'us-east-1',
                      AWS_ACCESS_KEY_ID:
                          process.env.AWS_ACCESS_KEY_ID ?? 'test',
                      AWS_SECRET_ACCESS_KEY:
                          process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
                      AWS_TRANSACTIONS_QUEUE_URL: urlFila,
                      SQS_WAIT_TIME_SECONDS: '0',
                      SQS_VISIBILITY_TIMEOUT_SECONDS: '120',
                  },
                  stdio: ['ignore', 'pipe', 'pipe'],
              },
          );

          processo.stdout.setEncoding('utf8');
          processo.stderr.setEncoding('utf8');

          processo.stdout.on('data', (dados: string) => {
              saida += dados;
          });

          processo.stderr.on('data', (dados: string) => {
              erros += dados;
          });

          const encerramento = new Promise<{
              codigo: number | null;
              sinal: NodeJS.Signals | null;
          }>((resolver, rejeitar) => {
              processo!.once('error', rejeitar);

              processo!.once('close', (codigo, sinal) => {
                  resolver({
                      codigo,
                      sinal,
                  });
              });
          });

          await aguardarSaida(
              () => saida.includes('PROCESSAMENTO_INICIADO'),
              'início do processamento da mensagem',
          );

          expect(saida).toContain('CONSUMIDOR_PRONTO');

          expect(processo.kill('SIGTERM')).toBe(true);

          await aguardarSaida(
              () => saida.includes('PROCESSAMENTO_FINANCEIRO_CONCLUIDO'),
              'conclusão do processamento financeiro',
          );

          const resultado = await Promise.race([
              encerramento,
              new Promise<never>((_, rejeitar) => {
                  setTimeout(() => {
                      rejeitar(
                          new Error(
                              'O consumidor não encerrou após concluir o processamento.',
                          ),
                      );
                  }, 15000);
              }),
          ]);

          expect(resultado.codigo).toBeNull();
          expect(resultado.sinal).toBe('SIGTERM');

          // Confirma que o processamento financeiro foi concluído.
          const saldo = await banco.unsafe(
              `SELECT balance::text AS balance
              FROM wallets
              WHERE id = $1`,
              [carteira.id],
          );

          expect(saldo[0].balance).toBe('70.00');

          const transacoes = await banco.unsafe(
              `SELECT id, status
              FROM wager_transactions
              WHERE external_transaction_id = $1`,
              [aposta.externalTransactionId],
          );

          expect(transacoes).toHaveLength(1);
          expect(transacoes[0].status).toBe('PROCESSED');

          const debitos = await banco.unsafe(
              `SELECT COUNT(*)::int AS total
              FROM wallet_ledger_entries
              WHERE transaction_id = $1
                AND direction = 'DEBIT'`,
              [transacoes[0].id],
          );

          expect(debitos[0].total).toBe(1);

          const inbox = await banco.unsafe(
              `SELECT
                  COUNT(*)::int AS total,
                  COUNT(processed_at)::int AS processadas
              FROM inbox_messages
              WHERE consumer_name = $1
                AND message_id = $2`,
              ['wager-transactions-v1', envio.MessageId],
          );

          expect(inbox[0].total).toBe(1);
          expect(inbox[0].processadas).toBe(1);

          // O processo só encerrou depois de confirmar a mensagem.
          const atributos = await clienteTeste.send(
              new GetQueueAttributesCommand({
                  QueueUrl: urlFila,
                  AttributeNames: [
                      'ApproximateNumberOfMessages',
                      'ApproximateNumberOfMessagesNotVisible',
                  ],
              }),
          );

          expect(
              Number(atributos.Attributes?.ApproximateNumberOfMessages ?? 0),
          ).toBe(0);

          expect(
              Number(
                  atributos.Attributes?.ApproximateNumberOfMessagesNotVisible ??
                      0,
              ),
          ).toBe(0);
      } finally {
          if (
              processo &&
              processo.exitCode === null &&
              processo.signalCode === null
          ) {
              processo.kill('SIGKILL');
          }

          if (urlFila) {
              await clienteTeste.send(
                  new DeleteQueueCommand({
                      QueueUrl: urlFila,
                  }),
              ).catch(() => undefined);
          }

          await clienteTeste.destroy();

          if (urlAnterior === undefined) {
              delete process.env.AWS_TRANSACTIONS_QUEUE_URL;
          } else {
              process.env.AWS_TRANSACTIONS_QUEUE_URL = urlAnterior;
          }

          if (esperaAnterior === undefined) {
              delete process.env.SQS_WAIT_TIME_SECONDS;
          } else {
              process.env.SQS_WAIT_TIME_SECONDS = esperaAnterior;
          }

          if (visibilidadeAnterior === undefined) {
              delete process.env.SQS_VISIBILITY_TIMEOUT_SECONDS;
          } else {
              process.env.SQS_VISIBILITY_TIMEOUT_SECONDS =
                  visibilidadeAnterior;
          }
      }
  }, 20_000);
});
