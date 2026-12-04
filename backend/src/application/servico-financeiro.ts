import { Injectable, ConflictException, NotFoundException, BadRequestException, Logger } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { randomUUID, createHash } from 'node:crypto';

import { Dinheiro, type DinheiroProps } from '../domain/dinheiro.js';
import { Carteira } from '../domain/carteira.js';
import { ErroDeDominio } from '../domain/erro-dominio.js';
import {TipoAposta, TransacaoAposta, ledgerDirectionFor,} from '../domain/transacao-aposta.js';

import { RepositorioOutbox, type ExecutorSqlOutbox } from '../infrastructure/messaging/outbox-repository.js';
import { WagerTransactionProcessed } from '../domain/eventos/wager-transaction-processed.js';
import { WagerTransactionRejected } from '../domain/eventos/wager-transaction-rejected.js';
import { WalletBalanceChanged } from '../domain/eventos/wallet-balance-changed.js';

import { WagerTransactionPendingReference } from '../domain/eventos/wager-transaction-pending-reference.js';
import { MetricasService } from '../infrastructure/observabilidade/metricas.service.js';

interface LinhaCarteira {
    id: string;
    player_id: string;
    currency: string;
    balance: string;
    version: number;
    created_at: Date;
    updated_at: Date;
}

interface LinhaTransacao {
    id: string;
    status: string;
    payload_hash: string;
    observed_balance: string | null;
    failure_code: string | null;
    currency: string;
}

interface ResultadoSql<T> {
    rows?: T[];
}

interface DadosCarteira {
    playerId: string;
    initialBalance: DinheiroProps;
}

export interface DadosAposta {
    providerId: string;
    externalTransactionId: string;
    playerId: string;
    walletId: string;
    roundId: string;
    gameId: string;
    kind: TipoAposta;
    money: DinheiroProps;
    referenceExternalTransactionId?: string;
}

export interface RespostaFinanceira {
    transactionId: string;
    status: string;
    balance: DinheiroProps;
    idempotentReplay: boolean;
    failureCode?: string;
    httpStatus: number;
}

export interface DadosInbox {
    consumerName: string;
    messageId: string;
}

@Injectable()
export class ServicoFinanceiro {
    private readonly repositorioOutbox = new RepositorioOutbox();
    private readonly logger = new Logger(ServicoFinanceiro.name);

    constructor(
        private readonly orm: MikroORM,
        private readonly metricas: MetricasService,
    ) {}

    private criarExecutor(em: Parameters<Parameters<typeof this.orm.em.transactional>[0]>[0],): ExecutorSqlOutbox {
    const contexto = em.getTransactionContext();

    if (!contexto) {
        throw new Error('Contexto transacional do MikroORM não encontrado.');
    }

    return {
        unsafe: async <T = Record<string, unknown>>(
        consulta: string,
        parametros?: unknown[],
        ): Promise<T[]> => {
        const parametrosOriginais = parametros ?? [];
        const parametrosFormatados: unknown[] = [];

        const consultaFormatada = consulta.replace(
            /\$(\d+)/g,
            (_marcador, indice: string) => {
            const posicao = Number(indice) - 1;

            if (
                !Number.isInteger(posicao) ||
                posicao < 0 ||
                posicao >= parametrosOriginais.length
            ) {
                throw new Error(
                `Placeholder SQL inválido ou sem parâmetro associado: $${indice}.`,
                );
            }

            parametrosFormatados.push(parametrosOriginais[posicao]);

            return '?';
            },
        );

        const resultado: unknown = await em
            .getConnection()
            .execute(
            consultaFormatada,
            parametrosFormatados,
            'all',
            contexto,
            );

        if (Array.isArray(resultado)) {
            return resultado as T[];
        }

        const linhas = (resultado as ResultadoSql<T> | null)?.rows;

        if (Array.isArray(linhas)) {
            return linhas;
        }

        throw new Error('Resultado SQL inválido.');
        },
    };
    }

    private hashPayload(dados: DadosAposta): string {
        // Ordem explícita: o hash não depende da ordem das propriedades recebidas.
        const canonico = JSON.stringify({
        providerId: dados.providerId,
        externalTransactionId: dados.externalTransactionId,
        playerId: dados.playerId,
        walletId: dados.walletId,
        roundId: dados.roundId,
        gameId: dados.gameId,
        kind: dados.kind,
        referenceExternalTransactionId: dados.referenceExternalTransactionId ?? null,
        money: {
            amount: Dinheiro.criar(dados.money).toString(),
            currency: Dinheiro.criar(dados.money).moeda,
        },
        });

        return createHash('sha256').update(canonico).digest('hex');
    }

    private async buscarPorIdempotencia(
        executor: ExecutorSqlOutbox,
        chave: string,
    ): Promise<LinhaTransacao | undefined> {
        const linhas = await executor.unsafe<LinhaTransacao>(
        `SELECT id, status, payload_hash, observed_balance, failure_code, currency
        FROM wager_transactions
        WHERE idempotency_key = $1`,
        [chave],
        );

        return linhas[0];
    }

    private respostaReplay(
        existente: LinhaTransacao,
        hash: string,
    ): RespostaFinanceira {
        if (existente.payload_hash !== hash) {
        throw new ConflictException({
            code: 'IDEMPOTENCY_KEY_REUSED',
            message: 'A chave de idempotência já foi usada com outro payload.',
        });
        }

        if (!existente.observed_balance) {
        throw new Error('Transação existente sem saldo observado.');
        }

        const rejeitada = existente.status === 'REJECTED';

        return {
        transactionId: existente.id,
        status: existente.status,
        balance: {
            amount: existente.observed_balance,
            currency: existente.currency.trim(),
        },
        idempotentReplay: true,
        ...(existente.failure_code
            ? { failureCode: existente.failure_code }
            : {}),
            httpStatus:
            rejeitada ? 422 :
            existente.status === 'PENDING_REFERENCE' ? 202 :
            200,
        };
    }

    async criarCarteira(dados: DadosCarteira): Promise<{
        id: string;
        playerId: string;
        balance: DinheiroProps;
        version: number;
    }> {
        const saldoInicial = Dinheiro.criar(dados.initialBalance);
        const carteiraId = randomUUID();
        const agora = new Date();

        try {
        return await this.orm.em.fork().transactional(async (em) => {
            const executor = this.criarExecutor(em);

            const carteira = Carteira.abrir({
            id: carteiraId,
            idJogador: dados.playerId,
            saldoInicial,
            agora,
            });

            await executor.unsafe(
            `INSERT INTO wallets
                (id, player_id, currency, balance, version, created_at, updated_at)
            VALUES ($1, $2, $3, $4, 1, $5, $5)`,
            [
                carteira.id,
                carteira.idJogador,
                carteira.moeda,
                carteira.saldo.toString(),
                agora,
            ],
            );

            // Saldo inicial zero não gera transação nem lançamento.
            if (saldoInicial.ehPositivo()) {
            const transacaoId = randomUUID();
            const lancamentoId = randomUUID();
            const eventoId = randomUUID();
            const correlationId = randomUUID();

            const hashAbertura = createHash('sha256')
                .update(`${carteira.id}:${saldoInicial.toString()}:${carteira.moeda}`)
                .digest('hex');

            await executor.unsafe(
                `INSERT INTO wager_transactions (
                id, provider_id, external_transaction_id, idempotency_key,
                payload_hash, wallet_id, player_id, round_id, game_id,
                kind, amount, currency, status, observed_balance,
                created_at, processed_at
                ) VALUES (
                $1, 'INTERNAL', $2, $3, $4, $5, $6, 'OPENING', 'OPENING',
                'OPENING', $7, $8, 'PROCESSED', $9, $10, $10
                )`,
                [
                transacaoId,
                `opening:${carteira.id}`,
                `opening:${carteira.id}`,
                hashAbertura,
                carteira.id,
                carteira.idJogador,
                saldoInicial.toString(),
                carteira.moeda,
                carteira.saldo.toString(),
                agora,
                ],
            );

            await executor.unsafe(
                `INSERT INTO wallet_ledger_entries (
                id, wallet_id, transaction_id, direction, amount,
                currency, balance_before, balance_after, created_at
                ) VALUES ($1, $2, $3, 'CREDIT', $4, $5, '0.00', $4, $6)`,
                [
                    lancamentoId,
                    carteira.id,
                    transacaoId,
                    saldoInicial.toString(),
                    carteira.moeda,
                    agora,
                ],
            );

            const eventoProcessado = new WagerTransactionProcessed({
                eventId: eventoId,
                aggregateId: carteira.id,
                correlationId,
                occurredAt: agora,
                data: {
                transactionId: transacaoId,
                walletId: carteira.id,
                playerId: carteira.idJogador,
                type: TipoAposta.Abertura,
                amount: saldoInicial.toJSON(),
                processedAt: agora.toISOString(),
                },
            });

            const eventoSaldo = new WalletBalanceChanged({
                eventId: randomUUID(),
                aggregateId: carteira.id,
                correlationId,
                causationId: eventoId,
                occurredAt: agora,
                data: {
                walletId: carteira.id,
                transactionId: transacaoId,
                direction: 'CREDIT',
                money: saldoInicial.toJSON(),
                balanceBefore: Dinheiro.zero(carteira.moeda).toJSON(),
                balanceAfter: carteira.saldo.toJSON(),
                walletVersion: carteira.versao,
                },
            });

            await this.repositorioOutbox.registrar(executor, eventoProcessado);
            await this.repositorioOutbox.registrar(executor, eventoSaldo);
            }

            return {
            id: carteira.id,
            playerId: carteira.idJogador,
            balance: carteira.saldo.toJSON(),
            version: carteira.versao,
            };
        });
        } catch (erro) {
        if (this.codigoPostgres(erro) === '23505') {
            throw new ConflictException({
            code: 'WALLET_ALREADY_EXISTS',
            message: 'Já existe uma carteira para este jogador e moeda.',
            });
        }

        if (erro instanceof ErroDeDominio) {
            throw new BadRequestException({
            code: erro.codigo,
            message: erro.message,
            });
        }

        throw erro;
        }
    }

    async processarAposta(
        chaveIdempotencia: string,
        dados: DadosAposta,
        correlationId?: string,
        inbox?: DadosInbox,
    ): Promise<RespostaFinanceira> {
        if (!chaveIdempotencia?.trim()) {
            throw new BadRequestException(
                'O cabeçalho Idempotency-Key é obrigatório.',
            );
        }

        const valor = Dinheiro.criar(dados.money);
        const hash = this.hashPayload(dados);
        const agora = new Date();
        const idTransacao = randomUUID();
        const idCorrelation = correlationId || randomUUID();

        try {
            return await this.orm.em.fork().transactional(async (em) => {
                const executor = this.criarExecutor(em);

                if (inbox) {
                    await executor.unsafe(
                        `INSERT INTO inbox_messages (
                            consumer_name,
                            message_id,
                            payload_hash,
                            received_at,
                            processed_at
                        ) VALUES ($1, $2, $3, $4, $4)
                        ON CONFLICT (consumer_name, message_id) DO NOTHING`,
                        [
                            inbox.consumerName,
                            inbox.messageId,
                            hash,
                            agora,
                        ],
                    );

                    const mensagens = await executor.unsafe<{
                        payload_hash: string;
                    }>(
                        `SELECT payload_hash
                        FROM inbox_messages
                        WHERE consumer_name = $1
                        AND message_id = $2`,
                        [inbox.consumerName, inbox.messageId],
                    );

                    if (mensagens[0]?.payload_hash !== hash) {
                        throw new ConflictException({
                            code: 'INBOX_MESSAGE_ID_REUSED',
                            message: 'O identificador da mensagem foi reutilizado com outro conteúdo.',
                        });
                    }
                }

                const anterior = await this.buscarPorIdempotencia(
                    executor,
                    chaveIdempotencia,
                );

                if (anterior) {
                    return this.respostaReplay(anterior, hash);
                }

                const carteiras = await executor.unsafe<LinhaCarteira>(
                    `SELECT id, player_id, currency, balance::text,
                            version, created_at, updated_at
                    FROM wallets
                    WHERE id = $1
                    FOR UPDATE`,
                    [dados.walletId],
                );

                const linhaCarteira = carteiras[0];

                if (!linhaCarteira) {
                    throw new NotFoundException('Carteira não encontrada.');
                }

                const depoisDoBloqueio = await this.buscarPorIdempotencia(
                    executor,
                    chaveIdempotencia,
                );

                if (depoisDoBloqueio) {
                    return this.respostaReplay(depoisDoBloqueio, hash);
                }

                if (linhaCarteira.player_id !== dados.playerId) {
                    throw new BadRequestException({
                        code: 'PLAYER_WALLET_MISMATCH',
                        message: 'A carteira não pertence ao jogador informado.',
                    });
                }

                if (linhaCarteira.currency.trim() !== valor.moeda) {
                    throw new BadRequestException({
                        code: 'CURRENCY_MISMATCH',
                        message: 'A moeda da transação é diferente da carteira.',
                    });
                }

                const carteira = Carteira.reconstituir({
                    id: linhaCarteira.id,
                    idJogador: linhaCarteira.player_id,
                    moeda: linhaCarteira.currency.trim(),
                    saldo: Dinheiro.criar({
                        amount: linhaCarteira.balance,
                        currency: linhaCarteira.currency.trim(),
                    }),
                    versao: linhaCarteira.version,
                    criadaEm: new Date(linhaCarteira.created_at),
                    atualizadaEm: new Date(linhaCarteira.updated_at),
                });

                const transacao = TransacaoAposta.criar({
                    id: idTransacao,
                    idProvedor: dados.providerId,
                    idExternoTransacao: dados.externalTransactionId,
                    chaveIdempotencia,
                    hashPayload: hash,
                    idCarteira: dados.walletId,
                    idJogador: dados.playerId,
                    idRodada: dados.roundId,
                    idJogo: dados.gameId,
                    tipo: dados.kind,
                    valor,
                    idExternoReferencia:
                        dados.referenceExternalTransactionId,
                    criadaEm: agora,
                });

                await executor.unsafe(
                    `INSERT INTO wager_transactions (
                        id, provider_id, external_transaction_id,
                        idempotency_key, payload_hash, wallet_id,
                        player_id, round_id, game_id, kind, amount,
                        currency, reference_external_transaction_id,
                        status, created_at
                    ) VALUES (
                        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
                        'PENDING',$14
                    )`,
                    [
                        transacao.id,
                        transacao.idProvedor,
                        transacao.idExternoTransacao,
                        transacao.chaveIdempotencia,
                        transacao.hashPayload,
                        transacao.idCarteira,
                        transacao.idJogador,
                        transacao.idRodada,
                        transacao.idJogo,
                        transacao.tipo,
                        transacao.valor.toString(),
                        transacao.valor.moeda,
                        dados.referenceExternalTransactionId ?? null,
                        agora,
                    ],
                );

                let referencia:
                    | {
                        id: string;
                        provider_id: string;
                        player_id: string;
                        wallet_id: string;
                        round_id: string;
                        kind: string;
                        amount: string;
                        currency: string;
                        status: string;
                    }
                    | undefined;

                if (
                    dados.kind === TipoAposta.Reembolso ||
                    dados.kind === TipoAposta.Estorno
                ) {
                    const referencias = await executor.unsafe<NonNullable<typeof referencia>>(
                        `SELECT id, provider_id, player_id, wallet_id,
                                round_id, kind, amount::text, currency, status
                        FROM wager_transactions
                        WHERE provider_id = $1
                        AND external_transaction_id = $2
                        FOR UPDATE`,
                        [
                            dados.providerId,
                            dados.referenceExternalTransactionId,
                        ],
                    );

                    referencia = referencias[0];

                    if (!referencia) {
                        const proximaTentativa = new Date(
                            agora.getTime() + 5_000,
                        );

                        await executor.unsafe(
                            `UPDATE wager_transactions
                            SET status = 'PENDING_REFERENCE',
                                attempts = 1,
                                next_attempt_at = $2,
                                observed_balance = $3
                            WHERE id = $1`,
                            [
                                transacao.id,
                                proximaTentativa,
                                carteira.saldo.toString(),
                            ],
                        );

                        const evento = new WagerTransactionPendingReference({
                            eventId: randomUUID(),
                            aggregateId: carteira.id,
                            correlationId: idCorrelation,
                            occurredAt: agora,
                            data: {
                                transactionId: transacao.id,
                                walletId: carteira.id,
                                playerId: carteira.idJogador,
                                externalReferenceId:
                                    dados.referenceExternalTransactionId!,
                                pendingAt: agora.toISOString(),
                            },
                        });

                        await this.repositorioOutbox.registrar(
                            executor,
                            evento,
                        );

                        return {
                            transactionId: transacao.id,
                            status: 'PENDING_REFERENCE',
                            balance: carteira.saldo.toJSON(),
                            idempotentReplay: false,
                            httpStatus: 202,
                        };
                    }

                    const contextoValido =
                        referencia.provider_id === dados.providerId &&
                        referencia.player_id === dados.playerId &&
                        referencia.wallet_id === dados.walletId &&
                        referencia.round_id === dados.roundId &&
                        referencia.currency.trim() === valor.moeda;

                    if (!contextoValido) {
                        return this.rejeitarTransacao(
                            executor,
                            transacao.id,
                            carteira,
                            'REFERENCE_CONTEXT_MISMATCH',
                            agora,
                            idCorrelation,
                        );
                    }

                    if (referencia.status !== 'PROCESSED') {
                        return this.rejeitarTransacao(
                            executor,
                            transacao.id,
                            carteira,
                            'REFERENCE_NOT_PROCESSED',
                            agora,
                            idCorrelation,
                        );
                    }

                    const tipoReferenciaValido =
                        dados.kind === TipoAposta.Reembolso
                            ? referencia.kind === TipoAposta.Aposta
                            : [
                                TipoAposta.Aposta,
                                TipoAposta.Ganho,
                                TipoAposta.Reembolso,
                            ].includes(referencia.kind as TipoAposta);

                    if (!tipoReferenciaValido) {
                        return this.rejeitarTransacao(
                            executor,
                            transacao.id,
                            carteira,
                            'INVALID_REFERENCE_KIND',
                            agora,
                            idCorrelation,
                        );
                    }

                    if (valor.toString() !== referencia.amount) {
                        return this.rejeitarTransacao(
                            executor,
                            transacao.id,
                            carteira,
                            'REFERENCE_AMOUNT_MISMATCH',
                            agora,
                            idCorrelation,
                        );
                    }

                    const reversoes = await executor.unsafe<{ id: string }>(
                        `SELECT id
                        FROM wager_transactions
                        WHERE reference_transaction_id = $1
                        AND kind IN ('REFUND', 'ROLLBACK')
                        AND status = 'PROCESSED'
                        LIMIT 1`,
                        [referencia.id],
                    );

                    if (reversoes.length > 0) {
                        return this.rejeitarTransacao(
                            executor,
                            transacao.id,
                            carteira,
                            'REFERENCE_ALREADY_REVERSED',
                            agora,
                            idCorrelation,
                        );
                    }
                }

                let lancamento = null;

                try {
                    const direcao = ledgerDirectionFor(
                        transacao.tipo,
                        referencia?.kind as TipoAposta | undefined,
                    );

                    if (direcao === 'DEBIT') {
                        lancamento = carteira.debitar({
                            idTransacao: transacao.id,
                            idLancamento: randomUUID(),
                            valor: transacao.valor,
                            agora,
                        });
                    } else if (direcao === 'CREDIT') {
                        lancamento = carteira.creditar({
                            idTransacao: transacao.id,
                            idLancamento: randomUUID(),
                            valor: transacao.valor,
                            agora,
                        });
                    }

                    transacao.marcarProcessada(
                        referencia?.id,
                        agora,
                    );
                } catch (erro) {
                    if (!(erro instanceof ErroDeDominio)) {
                        throw erro;
                    }

                    if (erro.codigo !== 'INSUFFICIENT_FUNDS') {
                        throw erro;
                    }

                    const codigo =
                        dados.kind === TipoAposta.Estorno ||
                        dados.kind === TipoAposta.Reembolso
                            ? 'REVERSAL_INSUFFICIENT_FUNDS'
                            : 'INSUFFICIENT_FUNDS';

                    transacao.rejeitar(codigo);
                }

                if (lancamento) {
                    await executor.unsafe(
                        `UPDATE wallets
                        SET balance = $2, version = $3, updated_at = $4
                        WHERE id = $1`,
                        [
                            carteira.id,
                            carteira.saldo.toString(),
                            carteira.versao,
                            agora,
                        ],
                    );

                    await executor.unsafe(
                        `INSERT INTO wallet_ledger_entries (
                            id, wallet_id, transaction_id, direction,
                            amount, currency, balance_before,
                            balance_after, created_at
                        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
                        [
                            lancamento.id,
                            lancamento.idCarteira,
                            lancamento.idTransacao,
                            lancamento.direcao,
                            lancamento.valor.toString(),
                            lancamento.valor.moeda,
                            lancamento.saldoAnterior.toString(),
                            lancamento.saldoPosterior.toString(),
                            lancamento.criadoEm,
                        ],
                    );
                }

                await executor.unsafe(
                    `UPDATE wager_transactions
                    SET status = $2,
                        failure_code = $3,
                        observed_balance = $4,
                        reference_transaction_id = $5,
                        next_attempt_at = NULL,
                        processed_at = $6
                    WHERE id = $1`,
                    [
                        transacao.id,
                        transacao.status,
                        transacao.codigoFalha ?? null,
                        carteira.saldo.toString(),
                        referencia?.id ?? null,
                        agora,
                    ],
                );

                if (transacao.status === 'REJECTED') {
                    const evento = new WagerTransactionRejected({
                        eventId: randomUUID(),
                        aggregateId: carteira.id,
                        correlationId: idCorrelation,
                        occurredAt: agora,
                        data: {
                            transactionId: transacao.id,
                            walletId: carteira.id,
                            playerId: carteira.idJogador,
                            failureCode: transacao.codigoFalha!,
                            rejectedAt: agora.toISOString(),
                        },
                    });

                    await this.repositorioOutbox.registrar(
                        executor,
                        evento,
                    );

                    return {
                        transactionId: transacao.id,
                        status: transacao.status,
                        balance: carteira.saldo.toJSON(),
                        idempotentReplay: false,
                        failureCode: transacao.codigoFalha,
                        httpStatus: 422,
                    };
                }

                const eventoProcessado = new WagerTransactionProcessed({
                    eventId: randomUUID(),
                    aggregateId: carteira.id,
                    correlationId: idCorrelation,
                    occurredAt: agora,
                    data: {
                        transactionId: transacao.id,
                        walletId: carteira.id,
                        playerId: carteira.idJogador,
                        type: transacao.tipo,
                        amount: transacao.valor.toJSON(),
                        processedAt: agora.toISOString(),
                    },
                });

                await this.repositorioOutbox.registrar(
                    executor,
                    eventoProcessado,
                );

                if (lancamento) {
                    const eventoSaldo = new WalletBalanceChanged({
                        eventId: randomUUID(),
                        aggregateId: carteira.id,
                        correlationId: idCorrelation,
                        causationId: eventoProcessado.eventId,
                        occurredAt: agora,
                        data: {
                            walletId: carteira.id,
                            transactionId: transacao.id,
                            direction: lancamento.direcao,
                            money: lancamento.valor.toJSON(),
                            balanceBefore: lancamento.saldoAnterior.toJSON(),
                            balanceAfter: lancamento.saldoPosterior.toJSON(),
                            walletVersion: carteira.versao,
                        },
                    });

                    await this.repositorioOutbox.registrar(
                        executor,
                        eventoSaldo,
                    );
                }

                return {
                    transactionId: transacao.id,
                    status: transacao.status,
                    balance: carteira.saldo.toJSON(),
                    idempotentReplay: false,
                    httpStatus: 201,
                };
            });
        } catch (erro) {
            const codigo = this.codigoPostgres(erro);

            if (codigo === '55P03' || codigo === '40P01') {
                this.metricas.registrarConflitoDeLock();
            }
            if (codigo === '23505') {
                const existente = await this.orm.em.getConnection()
                    .execute<LinhaTransacao>(
                        `SELECT id, status, payload_hash, observed_balance,
                                failure_code, currency
                        FROM wager_transactions
                        WHERE idempotency_key = $1`,
                        [chaveIdempotencia],
                        'all',
                    );

                const linhas = Array.isArray(existente)
                    ? existente
                    : (existente as ResultadoSql<LinhaTransacao>).rows ?? [];

                if (linhas[0]) {
                    return this.respostaReplay(linhas[0], hash);
                }

                throw new ConflictException({
                    code: 'DUPLICATE_PROVIDER_TRANSACTION',
                    message: 'O identificador externo do provedor já foi utilizado.',
                });
            }

            if (erro instanceof ErroDeDominio) {
                throw new BadRequestException({
                    code: erro.codigo,
                    message: erro.message,
                });
            }

            throw erro;
        }
    }

    private async rejeitarTransacao(
        executor: ExecutorSqlOutbox,
        transactionId: string,
        carteira: Carteira,
        codigo: string,
        agora: Date,
        correlationId: string,
    ): Promise<RespostaFinanceira> {
        await executor.unsafe(
            `UPDATE wager_transactions
            SET status = 'REJECTED',
                failure_code = $2,
                observed_balance = $3,
                processed_at = $4,
                next_attempt_at = NULL
            WHERE id = $1`,
            [transactionId, codigo, carteira.saldo.toString(), agora],
        );

        const evento = new WagerTransactionRejected({
            eventId: randomUUID(),
            aggregateId: carteira.id,
            correlationId,
            occurredAt: agora,
            data: {
                transactionId,
                walletId: carteira.id,
                playerId: carteira.idJogador,
                failureCode: codigo,
                rejectedAt: agora.toISOString(),
            },
        });

        await this.repositorioOutbox.registrar(executor, evento);

        return {
            transactionId,
            status: 'REJECTED',
            balance: carteira.saldo.toJSON(),
            idempotentReplay: false,
            failureCode: codigo,
            httpStatus: 422,
        };
    }

    async reprocessarReferenciasPendentes(): Promise<{
        processadas: number;
        rejeitadas: number;
    }> {
        const executorLeitura = this.orm.em.fork();

        const candidatas = await executorLeitura.getConnection().execute<
            { id: string }[]
        >(
            `SELECT id
            FROM wager_transactions
            WHERE status = 'PENDING_REFERENCE'
            AND next_attempt_at <= now()
            ORDER BY next_attempt_at ASC
            LIMIT 50`,
            [],
            'all',
        );

        const ids = Array.isArray(candidatas)
            ? candidatas
            : (candidatas as unknown as ResultadoSql<{ id: string }>).rows ?? [];

        let processadas = 0;
        let rejeitadas = 0;

        for (const candidata of ids) {
            const resultado = await this.orm.em.fork().transactional(
                async (em) => {
                    const executor = this.criarExecutor(em);

                    const dadosPendentes = await executor.unsafe<{
                        id: string;
                        wallet_id: string;
                        provider_id: string;
                        external_transaction_id: string;
                        reference_external_transaction_id: string;
                        player_id: string;
                        round_id: string;
                        kind: string;
                        amount: string;
                        currency: string;
                        attempts: number;
                        status: string;
                    }>(
                        `SELECT
                            id, wallet_id, provider_id,
                            external_transaction_id,
                            reference_external_transaction_id,
                            player_id, round_id, kind,
                            amount::text, currency, attempts, status
                        FROM wager_transactions
                        WHERE id = $1`,
                        [candidata.id],
                    );

                    const pendente = dadosPendentes[0];

                    if (!pendente || pendente.status !== 'PENDING_REFERENCE') {
                        return 'IGNORADA';
                    }

                    const carteiras = await executor.unsafe<LinhaCarteira>(
                        `SELECT id, player_id, currency, balance::text,
                                version, created_at, updated_at
                        FROM wallets
                        WHERE id = $1
                        FOR UPDATE`,
                        [pendente.wallet_id],
                    );

                    const linhaCarteira = carteiras[0];

                    if (!linhaCarteira) {
                        return 'IGNORADA';
                    }

                    const linhasBloqueadas = await executor.unsafe<{
                        id: string;
                        status: string;
                        attempts: number;
                    }>(
                        `SELECT id, status, attempts
                        FROM wager_transactions
                        WHERE id = $1
                        AND status = 'PENDING_REFERENCE'
                        AND next_attempt_at <= now()
                        FOR UPDATE`,
                        [pendente.id],
                    );

                    const linhaBloqueada = linhasBloqueadas[0];

                    if (!linhaBloqueada) {
                        return 'IGNORADA';
                    }

                    const agora = new Date();
                    const carteira = Carteira.reconstituir({
                        id: linhaCarteira.id,
                        idJogador: linhaCarteira.player_id,
                        moeda: linhaCarteira.currency.trim(),
                        saldo: Dinheiro.criar({
                            amount: linhaCarteira.balance,
                            currency: linhaCarteira.currency.trim(),
                        }),
                        versao: linhaCarteira.version,
                        criadaEm: new Date(linhaCarteira.created_at),
                        atualizadaEm: new Date(linhaCarteira.updated_at),
                    });

                    const referencias = await executor.unsafe<{
                        id: string;
                        provider_id: string;
                        player_id: string;
                        wallet_id: string;
                        round_id: string;
                        kind: string;
                        amount: string;
                        currency: string;
                        status: string;
                    }>(
                        `SELECT id, provider_id, player_id, wallet_id,
                                round_id, kind, amount::text, currency, status
                        FROM wager_transactions
                        WHERE provider_id = $1
                        AND external_transaction_id = $2
                        FOR UPDATE`,
                        [
                            pendente.provider_id,
                            pendente.reference_external_transaction_id,
                        ],
                    );

                    const referencia = referencias[0];
                    const tentativas = linhaBloqueada.attempts;

                    if (!referencia) {
                        if (tentativas >= 5) {
                            await executor.unsafe(
                                `UPDATE wager_transactions
                                SET status = 'REJECTED',
                                    failure_code = 'REFERENCE_NOT_FOUND',
                                    observed_balance = $2,
                                    processed_at = $3,
                                    next_attempt_at = NULL
                                WHERE id = $1`,
                                [
                                    pendente.id,
                                    carteira.saldo.toString(),
                                    agora,
                                ],
                            );

                            const evento = new WagerTransactionRejected({
                                eventId: randomUUID(),
                                aggregateId: carteira.id,
                                correlationId: randomUUID(),
                                occurredAt: agora,
                                data: {
                                    transactionId: pendente.id,
                                    walletId: carteira.id,
                                    playerId: pendente.player_id,
                                    failureCode: 'REFERENCE_NOT_FOUND',
                                    rejectedAt: agora.toISOString(),
                                },
                            });

                            await this.repositorioOutbox.registrar(
                                executor,
                                evento,
                            );

                            return 'REJEITADA';
                        }

                        const esperaMs = Math.min(
                            5_000 * 2 ** tentativas,
                            300_000,
                        );

                        await executor.unsafe(
                            `UPDATE wager_transactions
                            SET attempts = attempts + 1,
                                next_attempt_at = $2
                            WHERE id = $1`,
                            [
                                pendente.id,
                                new Date(agora.getTime() + esperaMs),
                            ],
                        );

                        return 'ADIADA';
                    }

                    const contextoValido =
                        referencia.provider_id === pendente.provider_id &&
                        referencia.player_id === pendente.player_id &&
                        referencia.wallet_id === pendente.wallet_id &&
                        referencia.round_id === pendente.round_id &&
                        referencia.currency.trim() === pendente.currency.trim();

                    const tipoValido =
                        pendente.kind === TipoAposta.Reembolso
                            ? referencia.kind === TipoAposta.Aposta
                            : [
                                TipoAposta.Aposta,
                                TipoAposta.Ganho,
                                TipoAposta.Reembolso,
                            ].includes(referencia.kind as TipoAposta);

                    let codigoFalha: string | null = null;

                    if (!contextoValido) {
                        codigoFalha = 'REFERENCE_CONTEXT_MISMATCH';
                    } else if (referencia.status !== 'PROCESSED') {
                        codigoFalha = 'REFERENCE_NOT_PROCESSED';
                    } else if (!tipoValido) {
                        codigoFalha = 'INVALID_REFERENCE_KIND';
                    } else if (referencia.amount !== pendente.amount) {
                        codigoFalha = 'REFERENCE_AMOUNT_MISMATCH';
                    }

                    if (!codigoFalha) {
                        const reversoes = await executor.unsafe<{ id: string }>(
                            `SELECT id
                            FROM wager_transactions
                            WHERE reference_transaction_id = $1
                            AND kind IN ('REFUND', 'ROLLBACK')
                            AND status = 'PROCESSED'
                            LIMIT 1`,
                            [referencia.id],
                        );

                        if (reversoes.length > 0) {
                            codigoFalha = 'REFERENCE_ALREADY_REVERSED';
                        }
                    }

                    if (codigoFalha) {
                        await executor.unsafe(
                            `UPDATE wager_transactions
                            SET status = 'REJECTED',
                                failure_code = $2,
                                observed_balance = $3,
                                reference_transaction_id = $4,
                                processed_at = $5,
                                next_attempt_at = NULL
                            WHERE id = $1`,
                            [
                                pendente.id,
                                codigoFalha,
                                carteira.saldo.toString(),
                                referencia.id,
                                agora,
                            ],
                        );

                        const evento = new WagerTransactionRejected({
                            eventId: randomUUID(),
                            aggregateId: carteira.id,
                            correlationId: randomUUID(),
                            occurredAt: agora,
                            data: {
                                transactionId: pendente.id,
                                walletId: carteira.id,
                                playerId: pendente.player_id,
                                failureCode: codigoFalha,
                                rejectedAt: agora.toISOString(),
                            },
                        });

                        await this.repositorioOutbox.registrar(
                            executor,
                            evento,
                        );

                        return 'REJEITADA';
                    }

                    const dinheiro = Dinheiro.criar({
                        amount: pendente.amount,
                        currency: pendente.currency.trim(),
                    });

                    const direcao = ledgerDirectionFor(
                        pendente.kind as TipoAposta,
                        referencia.kind as TipoAposta,
                    );

                    let lancamento = null;

                    try {
                        if (direcao === 'CREDIT') {
                            lancamento = carteira.creditar({
                                idTransacao: pendente.id,
                                idLancamento: randomUUID(),
                                valor: dinheiro,
                                agora,
                            });
                        } else if (direcao === 'DEBIT') {
                            lancamento = carteira.debitar({
                                idTransacao: pendente.id,
                                idLancamento: randomUUID(),
                                valor: dinheiro,
                                agora,
                            });
                        }
                    } catch (erro) {
                        if (
                            !(erro instanceof ErroDeDominio) ||
                            erro.codigo !== 'INSUFFICIENT_FUNDS'
                        ) {
                            throw erro;
                        }

                        codigoFalha = 'REVERSAL_INSUFFICIENT_FUNDS';
                    }

                    if (codigoFalha) {
                        await executor.unsafe(
                            `UPDATE wager_transactions
                            SET status = 'REJECTED',
                                failure_code = $2,
                                observed_balance = $3,
                                reference_transaction_id = $4,
                                processed_at = $5,
                                next_attempt_at = NULL
                            WHERE id = $1`,
                            [
                                pendente.id,
                                codigoFalha,
                                carteira.saldo.toString(),
                                referencia.id,
                                agora,
                            ],
                        );

                        const evento = new WagerTransactionRejected({
                            eventId: randomUUID(),
                            aggregateId: carteira.id,
                            correlationId: randomUUID(),
                            occurredAt: agora,
                            data: {
                                transactionId: pendente.id,
                                walletId: carteira.id,
                                playerId: pendente.player_id,
                                failureCode: codigoFalha,
                                rejectedAt: agora.toISOString(),
                            },
                        });

                        await this.repositorioOutbox.registrar(
                            executor,
                            evento,
                        );

                        return 'REJEITADA';
                    }

                    if (lancamento) {
                        await executor.unsafe(
                            `UPDATE wallets
                            SET balance = $2, version = $3, updated_at = $4
                            WHERE id = $1`,
                            [
                                carteira.id,
                                carteira.saldo.toString(),
                                carteira.versao,
                                agora,
                            ],
                        );

                        await executor.unsafe(
                            `INSERT INTO wallet_ledger_entries (
                                id, wallet_id, transaction_id, direction,
                                amount, currency, balance_before,
                                balance_after, created_at
                            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
                            [
                                lancamento.id,
                                lancamento.idCarteira,
                                lancamento.idTransacao,
                                lancamento.direcao,
                                lancamento.valor.toString(),
                                lancamento.valor.moeda,
                                lancamento.saldoAnterior.toString(),
                                lancamento.saldoPosterior.toString(),
                                lancamento.criadoEm,
                            ],
                        );
                    }

                    await executor.unsafe(
                        `UPDATE wager_transactions
                        SET status = 'PROCESSED',
                            observed_balance = $2,
                            reference_transaction_id = $3,
                            processed_at = $4,
                            next_attempt_at = NULL
                        WHERE id = $1`,
                        [
                            pendente.id,
                            carteira.saldo.toString(),
                            referencia.id,
                            agora,
                        ],
                    );

                    const eventoProcessado = new WagerTransactionProcessed({
                        eventId: randomUUID(),
                        aggregateId: carteira.id,
                        correlationId: randomUUID(),
                        occurredAt: agora,
                        data: {
                            transactionId: pendente.id,
                            walletId: carteira.id,
                            playerId: pendente.player_id,
                            type: pendente.kind as TipoAposta,
                            amount: dinheiro.toJSON(),
                            processedAt: agora.toISOString(),
                        },
                    });

                    await this.repositorioOutbox.registrar(
                        executor,
                        eventoProcessado,
                    );

                    if (lancamento) {
                        const eventoSaldo = new WalletBalanceChanged({
                            eventId: randomUUID(),
                            aggregateId: carteira.id,
                            correlationId: eventoProcessado.correlationId,
                            causationId: eventoProcessado.eventId,
                            occurredAt: agora,
                            data: {
                                walletId: carteira.id,
                                transactionId: pendente.id,
                                direction: lancamento.direcao,
                                money: lancamento.valor.toJSON(),
                                balanceBefore: lancamento.saldoAnterior.toJSON(),
                                balanceAfter: lancamento.saldoPosterior.toJSON(),
                                walletVersion: carteira.versao,
                            },
                        });

                        await this.repositorioOutbox.registrar(
                            executor,
                            eventoSaldo,
                        );
                    }

                    return 'PROCESSADA';
                },
            );

            if (resultado === 'PROCESSADA') {
                processadas++;
                this.metricas.registrarReprocessamentoReferencia('processed');
            } else if (resultado === 'REJEITADA') {
                rejeitadas++;
                this.metricas.registrarReprocessamentoReferencia('rejected');
            }
        }

        return { processadas, rejeitadas };
    }

    async consultarCarteira(walletId: string) {
        return this.orm.em.fork().transactional(async (em) => {
            const executor = this.criarExecutor(em);

            const linhas = await executor.unsafe<LinhaCarteira>(
                `SELECT id, player_id, currency, balance::text,
                        version, created_at, updated_at
                 FROM wallets
                 WHERE id = $1`,
                [walletId],
            );

            const carteira = linhas[0];

            if (!carteira) {
                throw new NotFoundException('Carteira não encontrada.');
            }

            return {
                id: carteira.id,
                playerId: carteira.player_id,
                balance: {
                    amount: carteira.balance,
                    currency: carteira.currency.trim(),
                },
                version: carteira.version,
                createdAt: new Date(carteira.created_at).toISOString(),
                updatedAt: new Date(carteira.updated_at).toISOString(),
            };
        });
    }


    async consultarLedger(
        walletId: string,
        cursor?: string,
        limiteTexto?: string,
    ) {
        const limite = limiteTexto === undefined ? 50 : Number(limiteTexto);

        if (
            !Number.isInteger(limite) ||
            limite < 1 ||
            limite > 100
        ) {
            throw new BadRequestException({
                code: 'INVALID_LIMIT',
                message: 'O limite deve ser um inteiro entre 1 e 100.',
            });
        }

        let cursorCreatedAt: string | null = null;
        let cursorId: string | null = null;

        if (cursor !== undefined) {
            try {
                if (!/^[A-Za-z0-9_-]+$/.test(cursor)) {
                    throw new Error('Formato Base64URL inválido.');
                }

                const conteudo = Buffer.from(cursor, 'base64url').toString('utf8');

                if (Buffer.from(conteudo, 'utf8').toString('base64url') !== cursor) {
                    throw new Error('Cursor Base64URL não canônico.');
                }

                const dados: unknown = JSON.parse(conteudo);

                if (
                    typeof dados !== 'object' ||
                    dados === null ||
                    !('createdAt' in dados) ||
                    !('id' in dados)
                ) {
                    throw new Error('Estrutura do cursor inválida.');
                }

                const cursorDados = dados as {
                    createdAt: unknown;
                    id: unknown;
                };

                if (
                    typeof cursorDados.createdAt !== 'string' ||
                    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(
                        cursorDados.createdAt,
                    ) ||
                    !Number.isFinite(Date.parse(cursorDados.createdAt)) ||
                    typeof cursorDados.id !== 'string' ||
                    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
                        cursorDados.id,
                    )
                ) {
                    throw new Error('Valores do cursor inválidos.');
                }

                cursorCreatedAt = cursorDados.createdAt;
                cursorId = cursorDados.id;
            } catch {
                throw new BadRequestException({
                    code: 'INVALID_CURSOR',
                    message: 'Cursor inválido.',
                });
            }
        }

        return this.orm.em.fork().transactional(async (em) => {
            const executor = this.criarExecutor(em);

            const carteiras = await executor.unsafe<{ id: string }>(
                `SELECT id FROM wallets WHERE id = $1`,
                [walletId],
            );

            if (!carteiras[0]) {
                throw new NotFoundException('Carteira não encontrada.');
            }

            const linhas = await executor.unsafe<{
                id: string;
                transaction_id: string;
                direction: string;
                amount: string;
                currency: string;
                balance_before: string;
                balance_after: string;
                created_at: Date;
                created_at_cursor: string;
            }>(
                `SELECT
                    id,
                    transaction_id,
                    direction,
                    amount::text,
                    currency,
                    balance_before::text,
                    balance_after::text,
                    created_at,
                    to_char(
                        created_at AT TIME ZONE 'UTC',
                        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                    ) AS created_at_cursor
                FROM wallet_ledger_entries
                WHERE wallet_id = $1
                AND (
                    $2::timestamptz IS NULL
                    OR (created_at, id) < ($2::timestamptz, $3::uuid)
                )
                ORDER BY created_at DESC, id DESC
                LIMIT $4`,
                [walletId, cursorCreatedAt, cursorId, limite + 1],
            );

            const possuiProximaPagina = linhas.length > limite;
            const pagina = linhas.slice(0, limite);
            const ultimo = pagina[pagina.length - 1];

            return {
                items: pagina.map((linha) => ({
                    id: linha.id,
                    transactionId: linha.transaction_id,
                    direction: linha.direction,
                    money: {
                        amount: linha.amount,
                        currency: linha.currency.trim(),
                    },
                    balanceBefore: linha.balance_before,
                    balanceAfter: linha.balance_after,
                    createdAt: new Date(linha.created_at).toISOString(),
                })),
                nextCursor:
                    possuiProximaPagina && ultimo
                        ? Buffer.from(
                            JSON.stringify({
                                createdAt: ultimo.created_at_cursor,
                                id: ultimo.id,
                            }),
                        ).toString('base64url')
                        : null,
            };
        });
    }


    async consultarTransacao(transactionId: string) {
        return this.orm.em.fork().transactional(async (em) => {
            const executor = this.criarExecutor(em);

            const linhas = await executor.unsafe<{
                id: string;
                provider_id: string;
                external_transaction_id: string;
                wallet_id: string;
                player_id: string;
                round_id: string;
                game_id: string;
                kind: string;
                amount: string;
                currency: string;
                status: string;
                failure_code: string | null;
                observed_balance: string | null;
                reference_external_transaction_id: string | null;
                reference_transaction_id: string | null;
                attempts: number;
                created_at: Date;
                processed_at: Date | null;
            }>(
                `SELECT
                    id, provider_id, external_transaction_id,
                    wallet_id, player_id, round_id, game_id,
                    kind, amount::text, currency, status,
                    failure_code, observed_balance::text,
                    reference_external_transaction_id,
                    reference_transaction_id, attempts,
                    created_at, processed_at
                 FROM wager_transactions
                 WHERE id = $1`,
                [transactionId],
            );

            const transacao = linhas[0];

            if (!transacao) {
                throw new NotFoundException('Transação não encontrada.');
            }

            return {
                transactionId: transacao.id,
                providerId: transacao.provider_id,
                externalTransactionId: transacao.external_transaction_id,
                walletId: transacao.wallet_id,
                playerId: transacao.player_id,
                roundId: transacao.round_id,
                gameId: transacao.game_id,
                kind: transacao.kind,
                money: {
                    amount: transacao.amount,
                    currency: transacao.currency.trim(),
                },
                status: transacao.status,
                failureCode: transacao.failure_code,
                observedBalance: transacao.observed_balance
                    ? {
                        amount: transacao.observed_balance,
                        currency: transacao.currency.trim(),
                    }
                    : null,
                referenceExternalTransactionId:
                    transacao.reference_external_transaction_id,
                referenceTransactionId: transacao.reference_transaction_id,
                attempts: transacao.attempts,
                createdAt: new Date(transacao.created_at).toISOString(),
                processedAt: transacao.processed_at
                    ? new Date(transacao.processed_at).toISOString()
                    : null,
            };
        });
    }

    async consultarTransacaoPorProvedor(
        providerId: string,
        externalTransactionId: string,
    ) {
        return this.orm.em.fork().transactional(async (em) => {
            const executor = this.criarExecutor(em);

            const linhas = await executor.unsafe<{ id: string }>(
                `SELECT id
                 FROM wager_transactions
                 WHERE provider_id = $1
                   AND external_transaction_id = $2`,
                [providerId, externalTransactionId],
            );

            const transacao = linhas[0];

            if (!transacao) {
                throw new NotFoundException('Transação não encontrada.');
            }

            const completa = await executor.unsafe<{
                id: string;
                provider_id: string;
                external_transaction_id: string;
                wallet_id: string;
                player_id: string;
                round_id: string;
                game_id: string;
                kind: string;
                amount: string;
                currency: string;
                status: string;
                failure_code: string | null;
                observed_balance: string | null;
                reference_external_transaction_id: string | null;
                reference_transaction_id: string | null;
                attempts: number;
                created_at: Date;
                processed_at: Date | null;
            }>(
                `SELECT
                    id, provider_id, external_transaction_id,
                    wallet_id, player_id, round_id, game_id,
                    kind, amount::text, currency, status,
                    failure_code, observed_balance::text,
                    reference_external_transaction_id,
                    reference_transaction_id, attempts,
                    created_at, processed_at
                 FROM wager_transactions
                 WHERE id = $1`,
                [transacao.id],
            );

            const item = completa[0];

            return {
                transactionId: item.id,
                providerId: item.provider_id,
                externalTransactionId: item.external_transaction_id,
                walletId: item.wallet_id,
                playerId: item.player_id,
                roundId: item.round_id,
                gameId: item.game_id,
                kind: item.kind,
                money: {
                    amount: item.amount,
                    currency: item.currency.trim(),
                },
                status: item.status,
                failureCode: item.failure_code,
                observedBalance: item.observed_balance
                    ? {
                        amount: item.observed_balance,
                        currency: item.currency.trim(),
                    }
                    : null,
                referenceExternalTransactionId:
                    item.reference_external_transaction_id,
                referenceTransactionId: item.reference_transaction_id,
                attempts: item.attempts,
                createdAt: new Date(item.created_at).toISOString(),
                processedAt: item.processed_at
                    ? new Date(item.processed_at).toISOString()
                    : null,
            };
        });
    }

    async reconciliarCarteira(walletId: string) {
        const resultado = await this.orm.em.fork().transactional(async (em) => {
            const executor = this.criarExecutor(em);

            const carteiras = await executor.unsafe<{
                id: string;
                balance: string;
                currency: string;
                version: number;
            }>(
                `SELECT id, balance::text, currency, version
                 FROM wallets
                 WHERE id = $1
                 FOR UPDATE`,
                [walletId],
            );

            const carteira = carteiras[0];

            if (!carteira) {
                throw new NotFoundException('Carteira não encontrada.');
            }

            const saldos = await executor.unsafe<{
                ledger_balance: string;
                entry_count: number;
            }>(
                `SELECT
                    COALESCE(
                        SUM(
                            CASE
                                WHEN direction = 'CREDIT' THEN amount
                                ELSE -amount
                            END
                        ),
                        0
                    )::numeric(19,2)::text AS ledger_balance,
                    COUNT(*)::int AS entry_count
                 FROM wallet_ledger_entries
                 WHERE wallet_id = $1`,
                [walletId],
            );

            const saldoLedger = saldos[0].ledger_balance;
            const consistente = carteira.balance === saldoLedger;

            const resultado = {
                walletId: carteira.id,
                balance: {
                    amount: carteira.balance,
                    currency: carteira.currency.trim(),
                },
                ledgerBalance: {
                    amount: saldoLedger,
                    currency: carteira.currency.trim(),
                },
                difference: {
                    amount: (
                        Dinheiro.criar({
                            amount: carteira.balance,
                            currency: carteira.currency.trim(),
                        }).subtrair(
                            Dinheiro.criar({
                                amount: saldoLedger,
                                currency: carteira.currency.trim(),
                            }),
                        )
                    ).toString(),
                    currency: carteira.currency.trim(),
                },
                version: carteira.version,
                ledgerEntries: saldos[0].entry_count,
                consistent: consistente,
                checkedAt: new Date().toISOString(),
            };

            if (!consistente) {
                this.logger.warn(
                    JSON.stringify({
                        event: 'WALLET_RECONCILIATION_DIVERGENCE',
                        walletId,
                        balance: carteira.balance,
                        ledgerBalance: saldoLedger,
                        difference: resultado.difference.amount,
                    }),
                );
            }

            return resultado;
        });

        this.metricas.registrarReconciliacao(
            resultado.consistent ? 'consistent' : 'divergent',
        );

        return resultado;
    }

    private codigoPostgres(erro: unknown): string | undefined {
        if (
        typeof erro === 'object' &&
        erro !== null &&
        'code' in erro &&
        typeof erro.code === 'string'
        ) {
        return erro.code;
        }

        return undefined;
    }
}
