import { DomainError } from './errors.js';
import { Money } from './money.js';

export enum WagerKind {
  Opening = 'OPENING', // interno: crédito de abertura da wallet
  Bet = 'BET',
  Win = 'WIN',
  Loss = 'LOSS',
  Refund = 'REFUND',
  Rollback = 'ROLLBACK',
}

export enum WagerStatus {
  Pending = 'PENDING', // aceita, ainda não aplicada
  PendingReference = 'PENDING_REFERENCE', // aguardando a transação referenciada
  Processed = 'PROCESSED', // aplicada (terminal)
  Rejected = 'REJECTED', // violação de regra de negócio (terminal)
  Failed = 'FAILED', // erro permanente de infraestrutura (terminal, auditável)
}

export type FailureCode = string;

// Máquina de estados: o que cada estado pode virar.
// Estados terminais não têm saídas.
const TRANSICOES: Record<WagerStatus, WagerStatus[]> = {
  [WagerStatus.Pending]: [
    WagerStatus.Processed,
    WagerStatus.Rejected,
    WagerStatus.PendingReference,
    WagerStatus.Failed,
  ],
  [WagerStatus.PendingReference]: [WagerStatus.Processed, WagerStatus.Rejected, WagerStatus.Failed],
  [WagerStatus.Processed]: [],
  [WagerStatus.Rejected]: [],
  [WagerStatus.Failed]: [],
};

export interface CreateWagerTransactionProps {
  id: string;
  providerId: string;
  externalTransactionId: string; // id no provedor, não o id interno
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerKind;
  money: Money;
  referenceExternalTransactionId?: string;
  createdAt: Date;
}

export interface WagerTransactionState extends CreateWagerTransactionProps {
  status: WagerStatus;
  referenceTransactionId?: string;
  failureCode?: FailureCode;
  processedAt?: Date;
}

export class WagerTransaction {
  private constructor(
    public readonly id: string,
    public readonly providerId: string,
    public readonly externalTransactionId: string,
    public readonly idempotencyKey: string,
    public readonly payloadHash: string,
    public readonly walletId: string,
    public readonly playerId: string,
    public readonly roundId: string,
    public readonly gameId: string,
    public readonly kind: WagerKind,
    public readonly money: Money,
    public readonly referenceExternalTransactionId: string | undefined,
    public readonly createdAt: Date,
    private _status: WagerStatus,
    private _referenceTransactionId: string | undefined,
    private _failureCode: FailureCode | undefined,
    private _processedAt: Date | undefined,
  ) {}

  // Nasce em PENDING. OPENING não passa por aqui: a wallet cria a sua abertura
  // por um caminho interno próprio (usado no POST /wallets).
  static create(props: CreateWagerTransactionProps): WagerTransaction {
    if (props.kind === WagerKind.Opening) {
      throw new DomainError('OPENING_NOT_ALLOWED', 'OPENING é interno e não entra por esta factory');
    }
    if (requiresReference(props.kind) && !props.referenceExternalTransactionId) {
      throw new DomainError('REFERENCE_REQUIRED', `${props.kind} exige referência`);
    }
    return new WagerTransaction(
      props.id,
      props.providerId,
      props.externalTransactionId,
      props.idempotencyKey,
      props.payloadHash,
      props.walletId,
      props.playerId,
      props.roundId,
      props.gameId,
      props.kind,
      props.money,
      props.referenceExternalTransactionId,
      props.createdAt,
      WagerStatus.Pending,
      undefined,
      undefined,
      undefined,
    );
  }

  // Reconstrói o estado persistido sem revalidar transições.
  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      state.id,
      state.providerId,
      state.externalTransactionId,
      state.idempotencyKey,
      state.payloadHash,
      state.walletId,
      state.playerId,
      state.roundId,
      state.gameId,
      state.kind,
      state.money,
      state.referenceExternalTransactionId,
      state.createdAt,
      state.status,
      state.referenceTransactionId,
      state.failureCode,
      state.processedAt,
    );
  }

  get status(): WagerStatus {
    return this._status;
  }

  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }

  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }

  get processedAt(): Date | undefined {
    return this._processedAt;
  }

  // ---- transições ----

  markProcessed(referenceTransactionId: string | undefined, at: Date): void {
    this.transicionar(WagerStatus.Processed);
    this._referenceTransactionId = referenceTransactionId ?? this._referenceTransactionId;
    this._processedAt = at;
  }

  markPendingReference(): void {
    this.transicionar(WagerStatus.PendingReference);
  }

  reject(code: FailureCode): void {
    this.transicionar(WagerStatus.Rejected);
    this._failureCode = code;
  }

  fail(code: FailureCode): void {
    this.transicionar(WagerStatus.Failed);
    this._failureCode = code;
  }

  // ---- consultas de domínio ----

  isTerminal(): boolean {
    return TRANSICOES[this._status].length === 0;
  }

  affectsBalance(): boolean {
    return this.kind !== WagerKind.Loss;
  }

  requiresReference(): boolean {
    return requiresReference(this.kind);
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  private transicionar(para: WagerStatus): void {
    if (!TRANSICOES[this._status].includes(para)) {
      throw new DomainError(
        'INVALID_STATE_TRANSITION',
        `transição ${this._status} -> ${para} não é permitida`,
      );
    }
    this._status = para;
  }
}

function requiresReference(kind: WagerKind): boolean {
  return kind === WagerKind.Refund || kind === WagerKind.Rollback;
}