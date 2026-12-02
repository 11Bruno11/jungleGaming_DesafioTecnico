import { Dinheiro } from './dinheiro.js';
import { ErroDeDominio } from './erro-dominio.js';

// Valores do contrato do banco: DEBIT e CREDIT.
export type DirecaoLancamento = 'DEBIT' | 'CREDIT';

export interface PropsLancamentoRazao {
  id: string;
  idCarteira: string;
  idTransacao: string;
  direcao: DirecaoLancamento;
  valor: Dinheiro;
  saldoAnterior: Dinheiro;
  saldoPosterior: Dinheiro;
  criadoEm: Date;
}

// Lançamento imutável do razão. Só existe se a aritmética fecha:
// saldoAnterior ± valor = saldoPosterior.
export class LancamentoRazao {
  private constructor(
    public readonly id: string,
    public readonly idCarteira: string,
    public readonly idTransacao: string,
    public readonly direcao: DirecaoLancamento,
    public readonly valor: Dinheiro,
    public readonly saldoAnterior: Dinheiro,
    public readonly saldoPosterior: Dinheiro,
    public readonly criadoEm: Date,
  ) {}

  static criar(props: PropsLancamentoRazao): LancamentoRazao {
    const { valor, saldoAnterior, saldoPosterior, direcao } = props;

    if (valor.moeda !== saldoAnterior.moeda || valor.moeda !== saldoPosterior.moeda) {
      throw new ErroDeDominio('CURRENCY_MISMATCH', 'lançamento com moedas diferentes');
    }
    if (!valor.ehPositivo()) {
      throw new ErroDeDominio('INVALID_AMOUNT', 'lançamento precisa ter valor positivo');
    }

    const esperado =
      direcao === 'DEBIT' ? saldoAnterior.subtrair(valor) : saldoAnterior.somar(valor);
    if (!esperado.igual(saldoPosterior)) {
      throw new ErroDeDominio('LEDGER_ARITHMETIC_MISMATCH', 'saldo anterior ± valor não resulta no saldo posterior');
    }

    return new LancamentoRazao(
      props.id,
      props.idCarteira,
      props.idTransacao,
      direcao,
      valor,
      saldoAnterior,
      saldoPosterior,
      props.criadoEm,
    );
  }
}