import { describe, expect, test } from 'bun:test';

import { Dinheiro } from '../../src/domain/dinheiro.js';
import { ErroDeDominio } from '../../src/domain/erro-dominio.js';
import { TipoAposta, TransacaoAposta, StatusTransacao, ledgerDirectionFor } from '../../src/domain/transacao-aposta.js';



const brl = (amount: string) => Dinheiro.criar({ amount, currency: 'BRL' });

const base = {
  id: 't-1',
  idProvedor: 'provedor-a',
  idExternoTransacao: 'ext-1',
  chaveIdempotencia: 'provedor-a:ext-1',
  hashPayload: 'hash-1',
  idCarteira: 'c-1',
  idJogador: 'j-1',
  idRodada: 'rodada-1',
  idJogo: 'jogo-1',
  valor: brl('25.00'),
  criadaEm: new Date('2026-12-02T00:00:00Z'),
};

function codigoDe(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (erro) {
    return erro instanceof ErroDeDominio ? erro.codigo : 'ERRO_INESPERADO';
  }
  return undefined;
}

describe('TransacaoAposta.criar', () => {
  test('nasce como PENDING', () => {
    const transacao = TransacaoAposta.criar({ ...base, tipo: TipoAposta.Aposta });
    expect(transacao.status).toBe(StatusTransacao.Pendente);
    expect(transacao.estaFinalizada()).toBe(false);
  });

  test('REFUND exige referência', () => {
    expect(codigoDe(() =>
      TransacaoAposta.criar({ ...base, tipo: TipoAposta.Reembolso, idExternoReferencia: undefined }),
    )).toBe('REFERENCE_REQUIRED');
  });

  test('OPENING é interno e não entra pela fábrica da API', () => {
    expect(codigoDe(() => TransacaoAposta.criar({ ...base, tipo: TipoAposta.Abertura }))).toBe('OPENING_NOT_ALLOWED');
  });
});

describe('transições', () => {
  test('Pendente vai para Processada', () => {
    const transacao = TransacaoAposta.criar({ ...base, tipo: TipoAposta.Aposta });
    transacao.marcarProcessada(undefined, new Date());
    expect(transacao.status).toBe(StatusTransacao.Processada);
    expect(transacao.estaFinalizada()).toBe(true);
  });

  test('Pendente vai para Rejeitada com código de falha', () => {
    const transacao = TransacaoAposta.criar({ ...base, tipo: TipoAposta.Aposta });
    transacao.rejeitar('INSUFFICIENT_FUNDS');
    expect(transacao.status).toBe(StatusTransacao.Rejeitada);
    expect(transacao.codigoFalha).toBe('INSUFFICIENT_FUNDS');
  });

  test('Pendente vai para PendenteReferencia e depois para Processada', () => {
    const transacao = TransacaoAposta.criar({ ...base, tipo: TipoAposta.Reembolso, idExternoReferencia: 'ext-0' });
    transacao.marcarPendenteReferencia();
    expect(transacao.status).toBe(StatusTransacao.PendenteReferencia);
    transacao.marcarProcessada('ref-id', new Date());
    expect(transacao.status).toBe(StatusTransacao.Processada);
    expect(transacao.idTransacaoReferencia).toBe('ref-id');
  });

  test('final não muda: Processada não vira Rejeitada', () => {
    const transacao = TransacaoAposta.criar({ ...base, tipo: TipoAposta.Aposta });
    transacao.marcarProcessada(undefined, new Date());
    expect(codigoDe(() => transacao.rejeitar('INSUFFICIENT_FUNDS'))).toBe('INVALID_STATE_TRANSITION');
  });

  test('PendenteReferencia não volta para Pendente', () => {
    const transacao = TransacaoAposta.criar({ ...base, tipo: TipoAposta.Reembolso, idExternoReferencia: 'ext-0' });
    transacao.marcarPendenteReferencia();
    expect(codigoDe(() => transacao.marcarPendenteReferencia())).toBe('INVALID_STATE_TRANSITION');
  });
});

describe('consultas de domínio', () => {
  test('Perda não afeta saldo', () => {
    const transacao = TransacaoAposta.criar({ ...base, tipo: TipoAposta.Perda });
    expect(transacao.afetaSaldo()).toBe(false);
  });

  test('Aposta e Ganho afetam saldo', () => {
    expect(TransacaoAposta.criar({ ...base, tipo: TipoAposta.Aposta }).afetaSaldo()).toBe(true);
    expect(TransacaoAposta.criar({ ...base, tipo: TipoAposta.Ganho }).afetaSaldo()).toBe(true);
  });

  test('correspondePayload compara o hash', () => {
    const transacao = TransacaoAposta.criar({ ...base, tipo: TipoAposta.Aposta });
    expect(transacao.correspondePayload('hash-1')).toBe(true);
    expect(transacao.correspondePayload('outro-hash')).toBe(false);
  });
});

describe('ledgerDirectionFor', () => {
  test('OPENING gera crédito', () => {
    expect(ledgerDirectionFor(TipoAposta.Abertura)).toBe('CREDIT');
  });

  test('BET gera débito', () => {
    expect(ledgerDirectionFor(TipoAposta.Aposta)).toBe('DEBIT');
  });

  test('WIN gera crédito', () => {
    expect(ledgerDirectionFor(TipoAposta.Ganho)).toBe('CREDIT');
  });

  test('LOSS não gera lançamento', () => {
    expect(ledgerDirectionFor(TipoAposta.Perda)).toBeNull();
  });

  test('REFUND de BET gera crédito', () => {
    expect(
      ledgerDirectionFor(TipoAposta.Reembolso, TipoAposta.Aposta),
    ).toBe('CREDIT');
  });

  test('ROLLBACK de BET gera crédito', () => {
    expect(
      ledgerDirectionFor(TipoAposta.Estorno, TipoAposta.Aposta),
    ).toBe('CREDIT');
  });

  test('ROLLBACK de WIN gera débito', () => {
    expect(
      ledgerDirectionFor(TipoAposta.Estorno, TipoAposta.Ganho),
    ).toBe('DEBIT');
  });

  test('ROLLBACK de REFUND gera débito', () => {
    expect(
      ledgerDirectionFor(TipoAposta.Estorno, TipoAposta.Reembolso),
    ).toBe('DEBIT');
  });

  test('REFUND sem referência BET é rejeitado', () => {
    expect(
      codigoDe(() => ledgerDirectionFor(TipoAposta.Reembolso)),
    ).toBe('INVALID_REFERENCE_KIND');
  });

  test('ROLLBACK sem referência válida é rejeitado', () => {
    expect(
      codigoDe(() => ledgerDirectionFor(TipoAposta.Estorno)),
    ).toBe('INVALID_REFERENCE_KIND');
  });

  test('ROLLBACK de LOSS é rejeitado', () => {
    expect(
      codigoDe(() =>
        ledgerDirectionFor(TipoAposta.Estorno, TipoAposta.Perda),
      ),
    ).toBe('INVALID_REFERENCE_KIND');
  });
});