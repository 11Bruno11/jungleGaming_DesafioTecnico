import { Dinheiro } from './dinheiro.js';
import { ErroDeDominio } from './erro-dominio.js';
import type { DirecaoLancamento } from './lancamento-razao.js';

// Valores do contrato do README (API, fila e banco): não traduzir.
export enum TipoAposta {
  Abertura = 'OPENING', // interno: crédito de abertura da carteira
  Aposta = 'BET',
  Ganho = 'WIN',
  Perda = 'LOSS',
  Reembolso = 'REFUND',
  Estorno = 'ROLLBACK',
}

export enum StatusTransacao {
  Pendente = 'PENDING', // aceita, ainda não aplicada
  PendenteReferencia = 'PENDING_REFERENCE', // aguardando a transação referenciada
  Processada = 'PROCESSED', // aplicada (terminal)
  Rejeitada = 'REJECTED', // violação de regra de negócio (terminal)
  Falhou = 'FAILED', // erro permanente de infraestrutura (terminal, auditável)
}

export type CodigoFalha = string;

// Máquina de estados: o que cada status pode virar.
// Status finais não têm saídas.
const TRANSICOES_PERMITIDAS: Record<StatusTransacao, StatusTransacao[]> = {
  [StatusTransacao.Pendente]: [
    StatusTransacao.Processada,
    StatusTransacao.Rejeitada,
    StatusTransacao.PendenteReferencia,
    StatusTransacao.Falhou,
  ],
  [StatusTransacao.PendenteReferencia]: [
    StatusTransacao.Processada,
    StatusTransacao.Rejeitada,
    StatusTransacao.Falhou,
  ],
  [StatusTransacao.Processada]: [],
  [StatusTransacao.Rejeitada]: [],
  [StatusTransacao.Falhou]: [],
};

export interface PropsCriarTransacao {
  id: string;
  idProvedor: string;
  idExternoTransacao: string; // id no provedor, não o id interno
  chaveIdempotencia: string;
  hashPayload: string;
  idCarteira: string;
  idJogador: string;
  idRodada: string;
  idJogo: string;
  tipo: TipoAposta;
  valor: Dinheiro;
  idExternoReferencia?: string;
  criadaEm: Date;
}

export interface EstadoTransacao extends PropsCriarTransacao {
  status: StatusTransacao;
  idTransacaoReferencia?: string;
  codigoFalha?: CodigoFalha;
  processadaEm?: Date;
}

export class TransacaoAposta {
  private constructor(
    public readonly id: string,
    public readonly idProvedor: string,
    public readonly idExternoTransacao: string,
    public readonly chaveIdempotencia: string,
    public readonly hashPayload: string,
    public readonly idCarteira: string,
    public readonly idJogador: string,
    public readonly idRodada: string,
    public readonly idJogo: string,
    public readonly tipo: TipoAposta,
    public readonly valor: Dinheiro,
    public readonly idExternoReferencia: string | undefined,
    public readonly criadaEm: Date,
    private _status: StatusTransacao,
    private _idTransacaoReferencia: string | undefined,
    private _codigoFalha: CodigoFalha | undefined,
    private _processadaEm: Date | undefined,
  ) {}

  // Nasce como Pendente. OPENING não passa por aqui: tem caminho interno próprio.
  static criar(props: PropsCriarTransacao): TransacaoAposta {
    if (props.tipo === TipoAposta.Abertura) {
      throw new ErroDeDominio('OPENING_NOT_ALLOWED', 'OPENING é interno e não entra por esta fábrica');
    }
    if (tipoExigeReferencia(props.tipo) && !props.idExternoReferencia) {
      throw new ErroDeDominio('REFERENCE_REQUIRED', `${props.tipo} exige referência`);
    }
    return new TransacaoAposta(
      props.id,
      props.idProvedor,
      props.idExternoTransacao,
      props.chaveIdempotencia,
      props.hashPayload,
      props.idCarteira,
      props.idJogador,
      props.idRodada,
      props.idJogo,
      props.tipo,
      props.valor,
      props.idExternoReferencia,
      props.criadaEm,
      StatusTransacao.Pendente,
      undefined,
      undefined,
      undefined,
    );
  }

  // Reconstrói o estado persistido sem revalidar transições.
  static reconstituir(estado: EstadoTransacao): TransacaoAposta {
    return new TransacaoAposta(
      estado.id,
      estado.idProvedor,
      estado.idExternoTransacao,
      estado.chaveIdempotencia,
      estado.hashPayload,
      estado.idCarteira,
      estado.idJogador,
      estado.idRodada,
      estado.idJogo,
      estado.tipo,
      estado.valor,
      estado.idExternoReferencia,
      estado.criadaEm,
      estado.status,
      estado.idTransacaoReferencia,
      estado.codigoFalha,
      estado.processadaEm,
    );
  }

  get status(): StatusTransacao {
    return this._status;
  }

  get idTransacaoReferencia(): string | undefined {
    return this._idTransacaoReferencia;
  }

  get codigoFalha(): CodigoFalha | undefined {
    return this._codigoFalha;
  }

  get processadaEm(): Date | undefined {
    return this._processadaEm;
  }

  // ---- transições ----

  marcarProcessada(idTransacaoReferencia: string | undefined, em: Date): void {
    this.transicionar(StatusTransacao.Processada);
    this._idTransacaoReferencia = idTransacaoReferencia ?? this._idTransacaoReferencia;
    this._processadaEm = em;
  }

  marcarPendenteReferencia(): void {
    this.transicionar(StatusTransacao.PendenteReferencia);
  }

  rejeitar(codigo: CodigoFalha): void {
    this.transicionar(StatusTransacao.Rejeitada);
    this._codigoFalha = codigo;
  }

  falhar(codigo: CodigoFalha): void {
    this.transicionar(StatusTransacao.Falhou);
    this._codigoFalha = codigo;
  }

  // ---- consultas de domínio ----

  estaFinalizada(): boolean {
    return TRANSICOES_PERMITIDAS[this._status].length === 0;
  }

  afetaSaldo(): boolean {
    return this.tipo !== TipoAposta.Perda;
  }

  exigeReferencia(): boolean {
    return tipoExigeReferencia(this.tipo);
  }

  correspondePayload(hashPayload: string): boolean {
    return this.hashPayload === hashPayload;
  }

  private transicionar(para: StatusTransacao): void {
    if (!TRANSICOES_PERMITIDAS[this._status].includes(para)) {
      throw new ErroDeDominio(
        'INVALID_STATE_TRANSITION',
        `transição ${this._status} -> ${para} não é permitida`,
      );
    }
    this._status = para;
  }
}

function tipoExigeReferencia(tipo: TipoAposta): boolean {
  return tipo === TipoAposta.Reembolso || tipo === TipoAposta.Estorno;
}

/**
 * Determina o efeito financeiro de uma transação no ledger.
 *
 * null significa que a operação não movimenta o saldo.
 * Para REFUND e ROLLBACK, valida também o tipo da referência.
 */
export function ledgerDirectionFor(
  tipo: TipoAposta,
  tipoReferencia?: TipoAposta,
): DirecaoLancamento | null {
  switch (tipo) {
    case TipoAposta.Abertura:
    case TipoAposta.Ganho:
      return 'CREDIT';

    case TipoAposta.Aposta:
      return 'DEBIT';

    case TipoAposta.Perda:
      return null;

    case TipoAposta.Reembolso:
      if (tipoReferencia !== TipoAposta.Aposta) {
        throw new ErroDeDominio(
          'INVALID_REFERENCE_KIND',
          'REFUND só pode referenciar uma transação BET',
        );
      }
      return 'CREDIT';

    case TipoAposta.Estorno:
      switch (tipoReferencia) {
        case TipoAposta.Aposta:
          return 'CREDIT';

        case TipoAposta.Ganho:
        case TipoAposta.Reembolso:
          return 'DEBIT';

        default:
          throw new ErroDeDominio(
            'INVALID_REFERENCE_KIND',
            'ROLLBACK só pode referenciar BET, WIN ou REFUND',
          );
      }
  }
}