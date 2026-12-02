import { Decimal } from 'decimal.js';

import { ErroDeDominio } from './erro-dominio.js';

// Contrato do README: a API recebe e devolve { amount, currency }.
export interface DinheiroProps {
  amount: string; // decimal em texto, ex.: "25.00"
  currency: string; // ISO-4217
}

// Sem sinal na entrada. Até 17 dígitos inteiros + 2 casas cabem em numeric(19,2).
const PADRAO_VALOR = /^(0|[1-9]\d{0,16})(\.\d{1,2})?$/;
const PADRAO_MOEDA = /^[A-Z]{3}$/;

// Precisão larga: nenhuma operação entre valores de numeric(19,2) arredonda.
const DecimalAmplo = Decimal.clone({ precision: 40 });
const VALOR_MAXIMO = new DecimalAmplo('99999999999999999.99');

export class Dinheiro {
  private constructor(
    private readonly valor: Decimal,
    public readonly moeda: string,
  ) {}

  static criar({ amount, currency }: DinheiroProps): Dinheiro {
    if (typeof amount !== 'string' || !PADRAO_VALOR.test(amount)) {
      throw new ErroDeDominio(
        'INVALID_AMOUNT',
        'valor deve ser decimal sem sinal, com até 2 casas e até 17 dígitos inteiros',
      );
    }
    if (typeof currency !== 'string' || !PADRAO_MOEDA.test(currency)) {
      throw new ErroDeDominio('INVALID_CURRENCY', 'moeda deve ser ISO-4217 (3 letras maiúsculas)');
    }
    return new Dinheiro(new DecimalAmplo(amount), currency);
  }

  static zero(moeda: string): Dinheiro {
    return Dinheiro.criar({ amount: '0.00', currency: moeda });
  }

  somar(outro: Dinheiro): Dinheiro {
    this.assegurarMesmaMoeda(outro);
    return this.criarNovo(this.valor.plus(outro.valor));
  }

  subtrair(outro: Dinheiro): Dinheiro {
    this.assegurarMesmaMoeda(outro);
    return this.criarNovo(this.valor.minus(outro.valor));
  }

  inverter(): Dinheiro {
    return this.criarNovo(this.valor.negated());
  }

  ehZero(): boolean {
    return this.valor.isZero();
  }

  ehPositivo(): boolean {
    return this.valor.gt(0);
  }

  ehNegativo(): boolean {
    return this.valor.lt(0);
  }

  ehMenorQue(outro: Dinheiro): boolean {
    this.assegurarMesmaMoeda(outro);
    return this.valor.lt(outro.valor);
  }

  igual(outro: Dinheiro): boolean {
    return this.moeda === outro.moeda && this.valor.eq(outro.valor);
  }

  toJSON(): DinheiroProps {
    return { amount: this.toString(), currency: this.moeda };
  }

  toString(): string {
    return this.valor.toFixed(2);
  }

  // Sempre devolve uma nova instância: Dinheiro é imutável.
  // Zero é normalizado, para não existir -0.00.
  private criarNovo(valor: Decimal): Dinheiro {
    if (valor.abs().gt(VALOR_MAXIMO)) {
      throw new ErroDeDominio(
        'AMOUNT_OUT_OF_RANGE',
        'resultado da operação excede o limite de numeric(19,2)',
      );
    }

    return new Dinheiro(valor.isZero() ? new DecimalAmplo(0) : valor, this.moeda);
  }

  private assegurarMesmaMoeda(outro: Dinheiro): void {
    if (this.moeda !== outro.moeda) {
      throw new ErroDeDominio('CURRENCY_MISMATCH', 'operação entre moedas diferentes');
    }
  }
}
