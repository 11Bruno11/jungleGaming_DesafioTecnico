import {
    Injectable,
    HttpException,
    OnModuleDestroy,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import {
    ChangeMessageVisibilityCommand,
    DeleteMessageCommand,
    GetQueueUrlCommand,
    ReceiveMessageCommand,
    type Message,
} from '@aws-sdk/client-sqs';
import pino from 'pino';

import { TipoAposta } from '../../domain/transacao-aposta.js';
import { MetricasService } from '../observabilidade/metricas.service.js';
import {
    ServicoFinanceiro,
    type DadosAposta,
} from '../../application/servico-financeiro.js';
import { criarClienteSqs } from './cliente-sqs.js';

const NOME_CONSUMIDOR = 'wager-transactions-v1';
const INTERVALO_CONSUMO_MS = 1000;

const TEMPO_ESPERA_SEGUNDOS = (): number =>
    Number(process.env.SQS_WAIT_TIME_SECONDS ?? 5);

const TEMPO_VISIBILIDADE_SEGUNDOS = (): number =>
    Number(process.env.SQS_VISIBILITY_TIMEOUT_SECONDS ?? 120);

const LIMITE_TENTATIVAS_SQS = 5;

const ATRASOS_RETRY_SEGUNDOS = [2, 4, 8, 16, 30] as const;

export type ClassificacaoErroConsumidor =
    | 'permanente'
    | 'transitorio';

/**
 * Erros de estrutura ou conteúdo da mensagem que não serão corrigidos
 * por uma nova tentativa de processamento.
 */
export class ErroMensagemPermanente extends Error {
    constructor(mensagem: string) {
        super(mensagem);
        this.name = 'ErroMensagemPermanente';
    }
}

/**
 * Erros desconhecidos são considerados transitórios por segurança.
 * Isso evita descartar mensagens quando não conhecemos a natureza
 * de uma falha.
 *
 * HTTP 408, 425 e 429 são transitórios, apesar de pertencerem à faixa 4xx:
 * representam timeout, processamento prematuro ou limitação de requisições.
 */
export function classificarErroConsumidor(
    erro: unknown,
): ClassificacaoErroConsumidor {
    if (erro instanceof ErroMensagemPermanente) {
        return 'permanente';
    }

    if (erro instanceof HttpException) {
        const status = erro.getStatus();

        if ([408, 425, 429].includes(status)) {
            return 'transitorio';
        }

        return status >= 400 && status < 500
            ? 'permanente'
            : 'transitorio';
    }

    if (
        erro instanceof Error &&
        erro.name === 'ErroDeDominio'
    ) {
        return 'permanente';
    }

    return 'transitorio';
}

/**
 * Calcula o tempo de invisibilidade progressivo para falhas transitórias.
 * O atraso é limitado a 30 segundos.
 */
export function calcularAtrasoRetrySegundos(
    tentativaAtual: number,
): number {
    const tentativaValida =
        Number.isInteger(tentativaAtual) && tentativaAtual > 0
            ? tentativaAtual
            : 1;

    const indice = Math.min(
        tentativaValida - 1,
        ATRASOS_RETRY_SEGUNDOS.length - 1,
    );

    return ATRASOS_RETRY_SEGUNDOS[indice];
}

interface ContextoMensagem {
    correlationId?: string;
    providerId?: string;
    walletId?: string;
}

function extrairContextoMensagem(
    corpo: string | undefined,
): ContextoMensagem {
    if (!corpo) {
        return {};
    }

    try {
        const valor: unknown = JSON.parse(corpo);

        if (
            typeof valor !== 'object' ||
            valor === null ||
            Array.isArray(valor)
        ) {
            return {};
        }

        const mensagem = valor as Record<string, unknown>;

        return {
            ...(typeof mensagem.correlationId === 'string'
                ? { correlationId: mensagem.correlationId }
                : {}),
            ...(typeof mensagem.providerId === 'string'
                ? { providerId: mensagem.providerId }
                : {}),
            ...(typeof mensagem.walletId === 'string'
                ? { walletId: mensagem.walletId }
                : {}),
        };
    } catch {
        return {};
    }
}

@Injectable()
export class ServicoConsumidorSqs implements OnModuleDestroy {
    private readonly logger = pino({
        level: process.env.LOG_LEVEL ?? 'info',
    });

    private readonly cliente = criarClienteSqs();

    private urlFila: string | null =
        process.env.AWS_TRANSACTIONS_QUEUE_URL ?? null;

    private encerrando = false;
    private consumoEmAndamento: Promise<void> | null = null;

    constructor(
        private readonly financeiro: ServicoFinanceiro,
        private readonly metricas: MetricasService,
    ) {}

    private async obterUrlFila(): Promise<string> {
        if (this.urlFila) {
            return this.urlFila;
        }

        const resposta = await this.cliente.send(
            new GetQueueUrlCommand({
                QueueName: 'wager-transactions.fifo',
            }),
        );

        if (!resposta.QueueUrl) {
            throw new Error(
                'Não foi possível localizar wager-transactions.fifo.',
            );
        }

        this.urlFila = resposta.QueueUrl;

        return this.urlFila;
    }

    private interpretarMensagem(corpo: string): {
        dados: DadosAposta;
        correlationId?: string;
    } {
        let valor: unknown;

        try {
            valor = JSON.parse(corpo);
        } catch {
            throw new ErroMensagemPermanente(
                'O corpo da mensagem não contém JSON válido.',
            );
        }

        if (
            typeof valor !== 'object' ||
            valor === null ||
            Array.isArray(valor)
        ) {
            throw new ErroMensagemPermanente(
                'O corpo da mensagem deve ser um objeto JSON.',
            );
        }

        const mensagem = valor as Record<string, unknown>;

        const camposTexto = [
            'providerId',
            'externalTransactionId',
            'playerId',
            'walletId',
            'roundId',
            'gameId',
        ];

        for (const campo of camposTexto) {
            if (
                typeof mensagem[campo] !== 'string' ||
                !(mensagem[campo] as string).trim()
            ) {
                throw new ErroMensagemPermanente(
                    `Campo obrigatório inválido: ${campo}.`,
                );
            }
        }

        const tiposValidos = Object.values(TipoAposta);

        if (
            typeof mensagem.kind !== 'string' ||
            !tiposValidos.includes(mensagem.kind as TipoAposta)
        ) {
            throw new ErroMensagemPermanente(
                'Tipo de aposta inválido.',
            );
        }

        const dinheiro = mensagem.money;

        if (
            typeof dinheiro !== 'object' ||
            dinheiro === null ||
            Array.isArray(dinheiro)
        ) {
            throw new ErroMensagemPermanente(
                'O campo money é obrigatório.',
            );
        }

        const money = dinheiro as Record<string, unknown>;

        if (
            typeof money.amount !== 'string' ||
            typeof money.currency !== 'string'
        ) {
            throw new ErroMensagemPermanente(
                'O campo money possui formato inválido.',
            );
        }

        const kind = mensagem.kind as TipoAposta;

        if (
            mensagem.referenceExternalTransactionId !== undefined &&
            typeof mensagem.referenceExternalTransactionId !== 'string'
        ) {
            throw new ErroMensagemPermanente(
                'referenceExternalTransactionId inválido.',
            );
        }

        if (
            (kind === TipoAposta.Reembolso ||
                kind === TipoAposta.Estorno) &&
            (typeof mensagem.referenceExternalTransactionId !== 'string' ||
                !mensagem.referenceExternalTransactionId.trim())
        ) {
            throw new ErroMensagemPermanente(
                'Transações de reversão exigem referenceExternalTransactionId.',
            );
        }

        if (
            mensagem.correlationId !== undefined &&
            typeof mensagem.correlationId !== 'string'
        ) {
            throw new ErroMensagemPermanente(
                'correlationId inválido.',
            );
        }

        return {
            dados: {
                providerId: mensagem.providerId as string,
                externalTransactionId:
                    mensagem.externalTransactionId as string,
                playerId: mensagem.playerId as string,
                walletId: mensagem.walletId as string,
                roundId: mensagem.roundId as string,
                gameId: mensagem.gameId as string,
                kind,
                money: {
                    amount: money.amount,
                    currency: money.currency,
                },
                referenceExternalTransactionId:
                    mensagem.referenceExternalTransactionId as
                        | string
                        | undefined,
            },
            correlationId: mensagem.correlationId as
                | string
                | undefined,
        };
    }

    private async processarMensagem(
        mensagem: Message,
        urlFila: string,
    ): Promise<void> {
        if (
            !mensagem.MessageId ||
            !mensagem.ReceiptHandle ||
            !mensagem.Body
        ) {
            throw new ErroMensagemPermanente(
                'Mensagem SQS sem identificador, recibo ou corpo.',
            );
        }

        const messageId = mensagem.MessageId;

        const { dados, correlationId } =
            this.interpretarMensagem(mensagem.Body);

        const chaveIdempotencia =
            `sqs:${dados.providerId}:${dados.externalTransactionId}`;

        const pararTemporizador =
            this.metricas.iniciarTemporizador(dados.kind);

        let resultado: Awaited<
            ReturnType<ServicoFinanceiro['processarAposta']>
        >;

        try {
            resultado = await this.financeiro.processarAposta(
                chaveIdempotencia,
                dados,
                correlationId,
                {
                    consumerName: NOME_CONSUMIDOR,
                    messageId,
                },
            );
        } finally {
            pararTemporizador();
        }

        this.metricas.registrarTransacao(
            resultado.status,
            dados.kind,
        );

        if (resultado.idempotentReplay) {
            this.metricas.registrarDuplicata('sqs');
        }

        // A confirmação ocorre somente depois do commit financeiro.
        await this.cliente.send(
            new DeleteMessageCommand({
                QueueUrl: urlFila,
                ReceiptHandle: mensagem.ReceiptHandle,
            }),
        );

        this.logger.info(
            {
                correlationId,
                messageId,
                transactionId: resultado.transactionId,
                walletId: dados.walletId,
                providerId: dados.providerId,
                status: resultado.status,
                idempotentReplay: resultado.idempotentReplay,
            },
            'Mensagem SQS processada e confirmada.',
        );
    }

    private async liberarMensagemDuranteEncerramento(
        mensagem: Message,
        urlFila: string,
    ): Promise<void> {
        if (!mensagem.ReceiptHandle) {
            return;
        }

        try {
            await this.cliente.send(
                new ChangeMessageVisibilityCommand({
                    QueueUrl: urlFila,
                    ReceiptHandle: mensagem.ReceiptHandle,
                    VisibilityTimeout: 0,
                }),
            );

            this.logger.info(
                {
                    messageId: mensagem.MessageId,
                },
                'Mensagem liberada para reprocessamento durante o encerramento.',
            );
        } catch (erro) {
            this.logger.warn(
                {
                    messageId: mensagem.MessageId,
                    errorType:
                        erro instanceof Error
                            ? erro.name
                            : 'UnknownError',
                },
                'Não foi possível liberar a mensagem durante o encerramento.',
            );
        }
    }

    private async tratarFalhaMensagem(
        mensagem: Message,
        urlFila: string,
        tentativaAtual: number,
        erro: unknown,
    ): Promise<void> {
        const classificacao = classificarErroConsumidor(erro);
        const contexto = extrairContextoMensagem(mensagem.Body);

        if (tentativaAtual >= LIMITE_TENTATIVAS_SQS) {
            this.metricas.registrarElegibilidadeParaDlq();
        }

        if (
            classificacao === 'transitorio' &&
            mensagem.ReceiptHandle
        ) {
            const atraso = calcularAtrasoRetrySegundos(
                tentativaAtual,
            );

            try {
                await this.cliente.send(
                    new ChangeMessageVisibilityCommand({
                        QueueUrl: urlFila,
                        ReceiptHandle: mensagem.ReceiptHandle,
                        VisibilityTimeout: atraso,
                    }),
                );

                this.logger.warn(
                    {
                        ...contexto,
                        messageId: mensagem.MessageId,
                        attempt: tentativaAtual,
                        errorType:
                            erro instanceof Error
                                ? erro.name
                                : 'UnknownError',
                        errorClass: classificacao,
                        retryVisibilitySeconds: atraso,
                    },
                    'Falha transitória no consumidor; mensagem agendada para nova tentativa.',
                );

                return;
            } catch (erroVisibilidade) {
                this.logger.error(
                    {
                        ...contexto,
                        messageId: mensagem.MessageId,
                        attempt: tentativaAtual,
                        errorType:
                            erroVisibilidade instanceof Error
                                ? erroVisibilidade.name
                                : 'UnknownError',
                    },
                    'Falha ao alterar a visibilidade da mensagem; será mantida a política padrão da fila.',
                );

                return;
            }
        }

        this.logger.error(
            {
                ...contexto,
                messageId: mensagem.MessageId,
                attempt: tentativaAtual,
                errorType:
                    erro instanceof Error
                        ? erro.name
                        : 'UnknownError',
                errorClass: classificacao,
                dlqEligible:
                    tentativaAtual >= LIMITE_TENTATIVAS_SQS,
            },
            classificacao === 'permanente'
                ? 'Erro permanente no processamento; mensagem será tratada pela política nativa de redrive.'
                : 'Falha no processamento; mensagem não será confirmada e poderá ser reenviada.',
        );
    }

    private async executarConsumo(): Promise<void> {
        try {
            const urlFila = await this.obterUrlFila();

            const resposta = await this.cliente.send(
                new ReceiveMessageCommand({
                    QueueUrl: urlFila,
                    MaxNumberOfMessages: 1,
                    WaitTimeSeconds: TEMPO_ESPERA_SEGUNDOS(),
                    VisibilityTimeout: TEMPO_VISIBILIDADE_SEGUNDOS(),
                    MessageSystemAttributeNames: [
                        'ApproximateReceiveCount',
                    ],
                }),
            );

            for (const mensagem of resposta.Messages ?? []) {
                if (this.encerrando) {
                    await this.liberarMensagemDuranteEncerramento(
                        mensagem,
                        urlFila,
                    );

                    // Continua para liberar todas as mensagens restantes
                    // caso o tamanho do lote seja aumentado futuramente.
                    continue;
                }

                const recebimentosInformados = Number(
                    mensagem.Attributes?.ApproximateReceiveCount ?? '1',
                );

                const tentativaAtual =
                    Number.isInteger(recebimentosInformados) &&
                    recebimentosInformados > 0
                        ? recebimentosInformados
                        : 1;

                if (tentativaAtual > 1) {
                    this.metricas.registrarRetry();
                }

                try {
                    await this.processarMensagem(
                        mensagem,
                        urlFila,
                    );
                } catch (erro) {
                    await this.tratarFalhaMensagem(
                        mensagem,
                        urlFila,
                        tentativaAtual,
                        erro,
                    );
                }
            }
        } catch (erro) {
            this.logger.error(
                {
                    errorType:
                        erro instanceof Error
                            ? erro.name
                            : 'UnknownError',
                },
                'Falha ao consumir mensagens da fila de transações.',
            );
        }
    }

    @Interval(INTERVALO_CONSUMO_MS)
    async consumirMensagens(): Promise<void> {
        if (this.encerrando || this.consumoEmAndamento) {
            return;
        }

        const execucao = this.executarConsumo();
        this.consumoEmAndamento = execucao;

        try {
            await execucao;
        } finally {
            if (this.consumoEmAndamento === execucao) {
                this.consumoEmAndamento = null;
            }
        }
    }

    async onModuleDestroy(): Promise<void> {
        this.encerrando = true;

        if (this.consumoEmAndamento) {
            await this.consumoEmAndamento;
        }

        this.cliente.destroy();
    }
}