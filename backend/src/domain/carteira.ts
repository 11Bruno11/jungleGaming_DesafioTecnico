import { Dinheiro } from './dinheiro.js';
import { ErroDeDominio } from './erro-dominio.js';
import { DirecaoLancamento, LancamentoRazao } from './lancamento-razao.js';

export interface EstadoCarteira {
  id: string;
  idJogador: string;
  moeda: string;
  saldo: Dinheiro;
  versao: number;
  criadaEm: Date;
  atualizadaEm: Date;
}

export interface Movimentacao {
  idTransacao: string;
  idLancamento: string;
  valor: Dinheiro;
  agora: Date;
}

// Raiz do agregado. Não fala com banco: devolve o lançamento, e quem persiste
// grava saldo, razão e transação juntos, numa única transação SQL.
export class Carteira {
  private constructor(
    public readonly id: string,
    public readonly idJogador: string,
    public readonly moeda: string,
    private _saldo: Dinheiro,
    private _versao: number,
    public readonly criadaEm: Date,
    private _atualizadaEm: Date,
  ) {}

  static abrir(props: { id: string; idJogador: string; saldoInicial: Dinheiro; agora?: Date }): Carteira {
    if (props.saldoInicial.ehNegativo()) {
      throw new ErroDeDominio('INVALID_AMOUNT', 'saldo inicial não pode ser negativo');
    }
    const agora = props.agora ?? new Date();
    return new Carteira(
      props.id,
      props.idJogador,
      props.saldoInicial.moeda,
      props.saldoInicial,
      1,
      agora,
      agora,
    );
  }

  // Reconstrói o estado persistido sem revalidar as movimentações.
  static reconstituir(estado: EstadoCarteira): Carteira {
    return new Carteira(
      estado.id,
      estado.idJogador,
      estado.moeda,
      estado.saldo,
      estado.versao,
      estado.criadaEm,
      estado.atualizadaEm,
    );
  }

  get saldo(): Dinheiro {
    return this._saldo;
  }

  get versao(): number {
    return this._versao;
  }

  get atualizadaEm(): Date {
    return this._atualizadaEm;
  }

  debitar(movimentacao: Movimentacao): LancamentoRazao {
    this.validarMovimentacao(movimentacao.valor);
    if (this._saldo.ehMenorQue(movimentacao.valor)) {
      throw new ErroDeDominio('INSUFFICIENT_FUNDS', 'saldo insuficiente');
    }
    return this.aplicar('DEBIT', movimentacao, this._saldo.subtrair(movimentacao.valor));
  }

  creditar(movimentacao: Movimentacao): LancamentoRazao {
    this.validarMovimentacao(movimentacao.valor);
    return this.aplicar('CREDIT', movimentacao, this._saldo.somar(movimentacao.valor));
  }

  // Cria o lançamento antes de mudar o estado: se a aritmética falhar,
  // a carteira continua intacta.
  private aplicar(
    direcao: DirecaoLancamento,
    movimentacao: Movimentacao,
    novoSaldo: Dinheiro,
  ): LancamentoRazao {
    const lancamento = LancamentoRazao.criar({
      id: movimentacao.idLancamento,
      idCarteira: this.id,
      idTransacao: movimentacao.idTransacao,
      direcao,
      valor: movimentacao.valor,
      saldoAnterior: this._saldo,
      saldoPosterior: novoSaldo,
      criadoEm: movimentacao.agora,
    });

    this._saldo = novoSaldo;
    this._versao += 1; // só incrementa quando o saldo muda
    this._atualizadaEm = movimentacao.agora;
    return lancamento;
  }

  private validarMovimentacao(valor: Dinheiro): void {
    if (valor.moeda !== this.moeda) {
      throw new ErroDeDominio('CURRENCY_MISMATCH', 'moeda da operação diferente da carteira');
    }
    if (!valor.ehPositivo()) {
      throw new ErroDeDominio('INVALID_AMOUNT', 'movimentação precisa ter valor positivo');
    }
  }
}