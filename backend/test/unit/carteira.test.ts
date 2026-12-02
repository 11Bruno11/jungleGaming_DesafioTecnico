import { describe, expect, test } from 'bun:test';

import { Carteira } from '../../src/domain/carteira.js';
import { Dinheiro } from '../../src/domain/dinheiro.js';
import { ErroDeDominio } from '../../src/domain/erro-dominio.js';

const brl = (amount: string) => Dinheiro.criar({ amount, currency: 'BRL' });
const usd = (amount: string) => Dinheiro.criar({ amount, currency: 'USD' });

function codigoDe(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (erro) {
    return erro instanceof ErroDeDominio ? erro.codigo : 'ERRO_INESPERADO';
  }
  return undefined;
}

const novaCarteira = (saldo = '100.00') =>
  Carteira.abrir({ id: 'c-1', idJogador: 'j-1', saldoInicial: brl(saldo) });

const movimento = (valor: Dinheiro) => ({
  idTransacao: 't-1',
  idLancamento: 'l-1',
  valor,
  agora: new Date(),
});

describe('Carteira.abrir', () => {
  test('começa com versão 1 e o saldo inicial', () => {
    const carteira = novaCarteira('100.00');
    expect(carteira.versao).toBe(1);
    expect(carteira.saldo.toString()).toBe('100.00');
  });

  test('saldo inicial negativo é rejeitado', () => {
    // Dinheiro.criar já recusa sinal, então a carteira nem chega a ser criada
    expect(codigoDe(() => brl('-1.00'))).toBe('INVALID_AMOUNT');
  });
});

describe('Carteira.debitar', () => {
  test('reduz o saldo, incrementa a versão e devolve o lançamento', () => {
    const carteira = novaCarteira('100.00');
    const lancamento = carteira.debitar(movimento(brl('30.00')));

    expect(carteira.saldo.toString()).toBe('70.00');
    expect(carteira.versao).toBe(2);
    expect(lancamento.direcao).toBe('DEBIT');
    expect(lancamento.saldoAnterior.toString()).toBe('100.00');
    expect(lancamento.saldoPosterior.toString()).toBe('70.00');
  });

  test('saldo insuficiente lança INSUFFICIENT_FUNDS e não altera nada', () => {
    const carteira = novaCarteira('10.00');
    const erro = codigoDe(() => carteira.debitar(movimento(brl('25.00'))));

    expect(erro).toBe('INSUFFICIENT_FUNDS');
    expect(carteira.saldo.toString()).toBe('10.00');
    expect(carteira.versao).toBe(1);
  });

  test('saldo exatamente igual ao valor é permitido e zera a conta', () => {
    const carteira = novaCarteira('80.00');
    carteira.debitar(movimento(brl('80.00')));
    expect(carteira.saldo.toString()).toBe('0.00');
  });

  test('moeda diferente da carteira lança CURRENCY_MISMATCH', () => {
    const carteira = novaCarteira('100.00');
    expect(codigoDe(() => carteira.debitar(movimento(usd('1.00'))))).toBe('CURRENCY_MISMATCH');
  });
});

describe('Carteira.creditar', () => {
  test('aumenta o saldo, incrementa a versão e devolve o lançamento', () => {
    const carteira = novaCarteira('100.00');
    const lancamento = carteira.creditar(movimento(brl('25.00')));

    expect(carteira.saldo.toString()).toBe('125.00');
    expect(carteira.versao).toBe(2);
    expect(lancamento.direcao).toBe('CREDIT');
  });
});

describe('Carteira.reconstituir', () => {
  test('reconstrói sem alterar versão nem saldo', () => {
    const carteira = Carteira.reconstituir({
      id: 'c-1',
      idJogador: 'j-1',
      moeda: 'BRL',
      saldo: brl('42.00'),
      versao: 7,
      criadaEm: new Date('2026-01-01'),
      atualizadaEm: new Date('2026-01-02'),
    });
    expect(carteira.saldo.toString()).toBe('42.00');
    expect(carteira.versao).toBe(7);
  });
});