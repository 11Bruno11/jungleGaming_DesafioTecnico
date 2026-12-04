import { beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { SQL } from 'bun';

const databaseUrl = process.env.DATABASE_URL_TEST;

if (!databaseUrl) {
  throw new Error(
    'DATABASE_URL_TEST não definida. Os testes de integração exigem o banco app_test.',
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
    `Banco de testes inseguro: "${nomeBanco}". Esperado exclusivamente "app_test".`,
  );
}

const banco = new SQL(databaseUrl);

async function limparBanco(): Promise<void> {
  await banco.unsafe(
    'TRUNCATE wallet_ledger_entries, wager_transactions, wallets, inbox_messages, outbox_messages CASCADE',
  );
}

async function criarCarteira(
  saldo = '100.00',
  jogador = randomUUID(),
): Promise<string> {
  const id = randomUUID();

  await banco`
    INSERT INTO wallets (id, player_id, currency, balance, created_at, updated_at)
    VALUES (${id}, ${jogador}, 'BRL', ${saldo}, now(), now())`;

  return id;
}

async function criarTransacao(
  carteiraId: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const dados = {
    id: randomUUID(),
    provider_id: 'provedor-a',
    external_transaction_id: randomUUID(),
    idempotency_key: randomUUID(),
    payload_hash: 'hash-1',
    wallet_id: carteiraId,
    player_id: randomUUID(),
    round_id: 'rodada-1',
    game_id: 'jogo-1',
    kind: 'BET',
    amount: '25.00',
    currency: 'BRL',
    status: 'PENDING',
    created_at: new Date(),
    ...extra,
  };

  await banco`INSERT INTO wager_transactions ${banco(dados)}`;

  return dados.id as string;
}

async function inserirLancamento(
  carteiraId: string,
  transacaoId: string,
  campos: {
    direction: string;
    amount: string;
    antes: string;
    depois: string;
  },
): Promise<void> {
  await banco`
    INSERT INTO wallet_ledger_entries
      (id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, created_at)
    VALUES
      (${randomUUID()}, ${carteiraId}, ${transacaoId}, ${campos.direction}, ${campos.amount},
       'BRL', ${campos.antes}, ${campos.depois}, now())`;
}

describe('constraints do banco', () => {
  beforeEach(limparBanco);

  test('aceita um débito correto no ledger', async () => {
    const carteira = await criarCarteira('100.00');
    const transacao = await criarTransacao(carteira, { status: 'PROCESSED' });

    await inserirLancamento(carteira, transacao, {
      direction: 'DEBIT',
      amount: '25.00',
      antes: '100.00',
      depois: '75.00',
    });

    const [linha] = await banco`
      SELECT COUNT(*)::int AS total FROM wallet_ledger_entries`;

    expect(linha.total).toBe(1);
  });

  test('rejeita saldo negativo', async () => {
    const carteira = await criarCarteira('10.00');

    await expect(
      banco`UPDATE wallets SET balance = -1.00 WHERE id = ${carteira}`,
    ).rejects.toThrow();
  });

  test('rejeita duas carteiras para o mesmo jogador e moeda', async () => {
    const jogador = randomUUID();

    await criarCarteira('10.00', jogador);

    await expect(criarCarteira('10.00', jogador)).rejects.toThrow();
  });

  test('rejeita idempotency key repetida', async () => {
    const carteira = await criarCarteira();
    const chave = 'provedor-a:transacao-1';

    await criarTransacao(carteira, { idempotency_key: chave });

    await expect(
      criarTransacao(carteira, { idempotency_key: chave }),
    ).rejects.toThrow();
  });

  test('rejeita o mesmo id externo do provedor repetido', async () => {
    const carteira = await criarCarteira();
    const externo = 'transacao-123';

    await criarTransacao(carteira, {
      external_transaction_id: externo,
    });

    await expect(
      criarTransacao(carteira, {
        external_transaction_id: externo,
      }),
    ).rejects.toThrow();
  });

  test('rejeita REFUND sem referência externa', async () => {
    const carteira = await criarCarteira();

    await expect(
      criarTransacao(carteira, {
        kind: 'REFUND',
        reference_external_transaction_id: null,
      }),
    ).rejects.toThrow();
  });

  test('rejeita alterar uma transação terminal', async () => {
    const carteira = await criarCarteira();
    const transacao = await criarTransacao(carteira, {
      status: 'PROCESSED',
    });

    await expect(
      banco`UPDATE wager_transactions SET status = 'PENDING' WHERE id = ${transacao}`,
    ).rejects.toThrow();
  });

  test('rejeita UPDATE e DELETE no ledger', async () => {
    const carteira = await criarCarteira('100.00');
    const transacao = await criarTransacao(carteira, {
      status: 'PROCESSED',
    });

    await inserirLancamento(carteira, transacao, {
      direction: 'DEBIT',
      amount: '25.00',
      antes: '100.00',
      depois: '75.00',
    });

    await expect(
      banco`UPDATE wallet_ledger_entries SET amount = 1.00`,
    ).rejects.toThrow();

    await expect(
      banco`DELETE FROM wallet_ledger_entries`,
    ).rejects.toThrow();
  });

  test('rejeita lançamento cuja aritmética não fecha', async () => {
    const carteira = await criarCarteira('100.00');
    const transacao = await criarTransacao(carteira, {
      status: 'PROCESSED',
    });

    await expect(
      inserirLancamento(carteira, transacao, {
        direction: 'DEBIT',
        amount: '25.00',
        antes: '100.00',
        depois: '80.00',
      }),
    ).rejects.toThrow();
  });

  test('permite apenas uma reversão processada por referência', async () => {
    const carteira = await criarCarteira('100.00');

    const aposta = await criarTransacao(carteira, {
      status: 'PROCESSED',
      external_transaction_id: 'ext-aposta',
    });

    const reembolso = await criarTransacao(carteira, {
      kind: 'REFUND',
      external_transaction_id: 'ext-refund',
      reference_external_transaction_id: 'ext-aposta',
      reference_transaction_id: aposta,
      status: 'PROCESSED',
    });

    await expect(
      criarTransacao(carteira, {
        kind: 'ROLLBACK',
        reference_external_transaction_id: 'ext-aposta',
        reference_transaction_id: aposta,
        status: 'PROCESSED',
      }),
    ).rejects.toThrow();

    const rollbackDoRefund = await criarTransacao(carteira, {
      kind: 'ROLLBACK',
      reference_external_transaction_id: 'ext-refund',
      reference_transaction_id: reembolso,
      status: 'PROCESSED',
    });

    expect(rollbackDoRefund).toBeTruthy();

    const [reversoesDaAposta] = await banco`
      SELECT COUNT(*)::int AS total
      FROM wager_transactions
      WHERE reference_transaction_id = ${aposta}
        AND kind IN ('REFUND', 'ROLLBACK')
        AND status = 'PROCESSED'`;

    const [reversoesDoRefund] = await banco`
      SELECT COUNT(*)::int AS total
      FROM wager_transactions
      WHERE reference_transaction_id = ${reembolso}
        AND kind IN ('REFUND', 'ROLLBACK')
        AND status = 'PROCESSED'`;

    expect(reversoesDaAposta.total).toBe(1);
    expect(reversoesDoRefund.total).toBe(1);
  });
});
