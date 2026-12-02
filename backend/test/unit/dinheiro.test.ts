import { describe, expect, test } from 'bun:test';

import { Dinheiro } from '../../src/domain/dinheiro.js';
import { ErroDeDominio } from '../../src/domain/erro-dominio.js';

function codigoDe(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (erro) {
    return erro instanceof ErroDeDominio ? erro.codigo : 'ERRO_INESPERADO';
  }
  return undefined;
}

const brl = (amount: string) => Dinheiro.criar({ amount, currency: 'BRL' });
const usd = (amount: string) => Dinheiro.criar({ amount, currency: 'USD' });

describe('Dinheiro.criar', () => {
  test('aceita valor com 2 casas', () => {
    expect(brl('25.00').toString()).toBe('25.00');
  });

  test('normaliza para 2 casas', () => {
    expect(brl('25').toString()).toBe('25.00');
    expect(brl('25.5').toString()).toBe('25.50');
  });

  test('aceita o maior valor que cabe em numeric(19,2)', () => {
    expect(brl('99999999999999999.99').toString()).toBe('99999999999999999.99');
  });

  test.each([
    '25.005', '1e3', '1E3', 'NaN', 'Infinity', '', ' ', 'abc',
    '1,50', '.5', '5.', '-5.00', '+5.00', '100000000000000000.00',
  ])('rejeita valor inválido: %p', (valor) => {
    expect(codigoDe(() => brl(valor))).toBe('INVALID_AMOUNT');
  });

  test('rejeita valor que não é texto', () => {
    const entrada = { amount: 25 as unknown as string, currency: 'BRL' };
    expect(codigoDe(() => Dinheiro.criar(entrada))).toBe('INVALID_AMOUNT');
  });

  test.each(['brl', 'BR', 'BRLL', '', 'B1L'])('rejeita moeda inválida: %p', (moeda) => {
    expect(codigoDe(() => Dinheiro.criar({ amount: '1.00', currency: moeda }))).toBe('INVALID_CURRENCY');
  });
});

describe('Dinheiro aritmética', () => {
  test('soma é exata (0.10 + 0.20 = 0.30)', () => {
    expect(brl('0.10').somar(brl('0.20')).toString()).toBe('0.30');
  });

  test('subtração', () => {
    expect(brl('100.00').subtrair(brl('80.00')).toString()).toBe('20.00');
  });

  test('subtração pode ficar negativa internamente', () => {
    const resultado = brl('10.00').subtrair(brl('25.00'));
    expect(resultado.ehNegativo()).toBe(true);
    expect(resultado.toString()).toBe('-15.00');
  });

  test('permite resultados exatamente nos limites positivo e negativo', () => {
    const maximo = '99999999999999999.99';

    expect(brl(maximo).somar(brl('0.00')).toString()).toBe(maximo);
    expect(brl(maximo).inverter().toString()).toBe('-' + maximo);
  });

  test('rejeita soma acima do limite de numeric(19,2)', () => {
    expect(
      codigoDe(() =>
        brl('99999999999999999.99').somar(brl('0.01')),
      ),
    ).toBe('AMOUNT_OUT_OF_RANGE');
  });

  test('rejeita resultado negativo abaixo do limite de numeric(19,2)', () => {
    expect(
      codigoDe(() =>
        brl('99999999999999999.99')
          .inverter()
          .subtrair(brl('0.01')),
      ),
    ).toBe('AMOUNT_OUT_OF_RANGE');
  });

  test('inverter troca o sinal', () => {
    expect(brl('25.00').inverter().toString()).toBe('-25.00');
  });

  test('zero invertido continua 0.00 (sem -0.00)', () => {
    expect(Dinheiro.zero('BRL').inverter().toString()).toBe('0.00');
  });

  test('é imutável: operações devolvem nova instância', () => {
    const original = brl('10.00');
    const resultado = original.somar(brl('5.00'));
    expect(original.toString()).toBe('10.00');
    expect(resultado).not.toBe(original);
  });

  test('moedas diferentes lançam CURRENCY_MISMATCH', () => {
    expect(codigoDe(() => brl('1.00').somar(usd('1.00')))).toBe('CURRENCY_MISMATCH');
    expect(codigoDe(() => brl('1.00').subtrair(usd('1.00')))).toBe('CURRENCY_MISMATCH');
    expect(codigoDe(() => brl('1.00').ehMenorQue(usd('1.00')))).toBe('CURRENCY_MISMATCH');
  });
});

describe('Dinheiro comparações', () => {
  test('ehZero, ehPositivo, ehNegativo', () => {
    expect(Dinheiro.zero('BRL').ehZero()).toBe(true);
    expect(brl('0.01').ehPositivo()).toBe(true);
    expect(brl('0.00').ehPositivo()).toBe(false);
    expect(brl('1.00').inverter().ehNegativo()).toBe(true);
  });

  test('ehMenorQue', () => {
    expect(brl('79.99').ehMenorQue(brl('80.00'))).toBe(true);
    expect(brl('80.00').ehMenorQue(brl('80.00'))).toBe(false);
  });

  test('igual considera valor e moeda', () => {
    expect(brl('10.00').igual(brl('10'))).toBe(true);
    expect(brl('10.00').igual(usd('10.00'))).toBe(false);
  });
});

describe('Dinheiro serialização', () => {
  test('toJSON devolve amount em texto', () => {
    expect(brl('25').toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
    expect(JSON.stringify({ dinheiro: brl('25') })).toBe('{"dinheiro":{"amount":"25.00","currency":"BRL"}}');
  });

  test('zero', () => {
    expect(Dinheiro.zero('BRL').toJSON()).toEqual({ amount: '0.00', currency: 'BRL' });
  });
});
