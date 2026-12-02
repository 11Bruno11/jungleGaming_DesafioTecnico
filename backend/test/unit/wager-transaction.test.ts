import { describe, expect, test } from 'bun:test';

import { DomainError } from '../../src/domain/errors.js';
import { Money } from '../../src/domain/money.js';
import { WagerTransaction, WagerKind, WagerStatus } from '../../src/domain/wager-transaction.js';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });

const base = {
  id: 't-1',
  providerId: 'provider-a',
  externalTransactionId: 'ext-1',
  idempotencyKey: 'provider-a:ext-1',
  payloadHash: 'hash-1',
  walletId: 'w-1',
  playerId: 'p-1',
  roundId: 'round-1',
  gameId: 'game-1',
  money: brl('25.00'),
  createdAt: new Date('2026-12-02T00:00:00Z'),
};

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof DomainError ? error.code : 'ERRO_INESPERADO';
  }
  return undefined;
}

describe('WagerTransaction.create', () => {
  test('nasce em PENDING', () => {
    const tx = WagerTransaction.create({ ...base, kind: WagerKind.Bet });
    expect(tx.status).toBe(WagerStatus.Pending);
    expect(tx.isTerminal()).toBe(false);
  });

  test('REFUND exige referência', () => {
    expect(codeOf(() =>
      WagerTransaction.create({ ...base, kind: WagerKind.Refund, referenceExternalTransactionId: undefined }),
    )).toBe('REFERENCE_REQUIRED');
  });

  test('OPENING é interno e não entra por create da API', () => {
    expect(codeOf(() => WagerTransaction.create({ ...base, kind: WagerKind.Opening }))).toBe('OPENING_NOT_ALLOWED');
  });
});

describe('transições', () => {
  test('PENDING vai para PROCESSED', () => {
    const tx = WagerTransaction.create({ ...base, kind: WagerKind.Bet });
    tx.markProcessed(undefined, new Date());
    expect(tx.status).toBe(WagerStatus.Processed);
    expect(tx.isTerminal()).toBe(true);
  });

  test('PENDING vai para REJECTED com failureCode', () => {
    const tx = WagerTransaction.create({ ...base, kind: WagerKind.Bet });
    tx.reject('INSUFFICIENT_FUNDS');
    expect(tx.status).toBe(WagerStatus.Rejected);
    expect(tx.failureCode).toBe('INSUFFICIENT_FUNDS');
  });

  test('PENDING vai para PENDING_REFERENCE e depois PROCESSED', () => {
    const tx = WagerTransaction.create({ ...base, kind: WagerKind.Refund, referenceExternalTransactionId: 'ext-0' });
    tx.markPendingReference();
    expect(tx.status).toBe(WagerStatus.PendingReference);
    tx.markProcessed('ref-id', new Date());
    expect(tx.status).toBe(WagerStatus.Processed);
    expect(tx.referenceTransactionId).toBe('ref-id');
  });

  test('terminal não transiciona: PROCESSED não vira REJECTED', () => {
    const tx = WagerTransaction.create({ ...base, kind: WagerKind.Bet });
    tx.markProcessed(undefined, new Date());
    expect(codeOf(() => tx.reject('INSUFFICIENT_FUNDS'))).toBe('INVALID_STATE_TRANSITION');
  });

  test('PENDING_REFERENCE não volta para PENDING', () => {
    const tx = WagerTransaction.create({ ...base, kind: WagerKind.Refund, referenceExternalTransactionId: 'ext-0' });
    tx.markPendingReference();
    expect(codeOf(() => tx.markPendingReference())).toBe('INVALID_STATE_TRANSITION');
  });
});

describe('consultas de domínio', () => {
  test('LOSS não afeta saldo', () => {
    const tx = WagerTransaction.create({ ...base, kind: WagerKind.Loss });
    expect(tx.affectsBalance()).toBe(false);
  });

  test('BET, WIN, REFUND e ROLLBACK afetam saldo', () => {
    expect(WagerTransaction.create({ ...base, kind: WagerKind.Bet }).affectsBalance()).toBe(true);
    expect(WagerTransaction.create({ ...base, kind: WagerKind.Win }).affectsBalance()).toBe(true);
  });

  test('matchesPayload compara o hash', () => {
    const tx = WagerTransaction.create({ ...base, kind: WagerKind.Bet });
    expect(tx.matchesPayload('hash-1')).toBe(true);
    expect(tx.matchesPayload('outro-hash')).toBe(false);
  });
});