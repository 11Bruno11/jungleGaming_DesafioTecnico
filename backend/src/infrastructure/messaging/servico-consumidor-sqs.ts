import {
    Injectable,
    Logger,
    OnModuleDestroy,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import {
    DeleteMessageCommand,
    GetQueueUrlCommand,
    ReceiveMessageCommand,
    type Message,
} from '@aws-sdk/client-sqs';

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

@Injectable()
export class ServicoConsumidorSqs implements OnModuleDestroy {
    private readonly logger = new Logger(ServicoConsumidorSqs.name);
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
        const valor: unknown = JSON.parse(corpo);

        if (
            typeof valor !== 'object' ||
            valor === null ||
            Array.isArray(valor)
        ) {
            throw new Error('O corpo da mensagem deve ser um objeto JSON.');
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
                throw new Error(`Campo obrigatório inválido: ${campo}.`);
            }
        }

        const tiposValidos = Object.values(TipoAposta);

        if (
            typeof mensagem.kind !== 'string' ||
            !tiposValidos.includes(mensagem.kind as TipoAposta)
        ) {
            throw new Error('Tipo de aposta inválido.');
        }

        const dinheiro = mensagem.money;

        if (
            typeof dinheiro !== 'object' ||
            dinheiro === null ||
            Array.isArray(dinheiro)
        ) {
            throw new Error('O campo money é obrigatório.');
        }

        const money = dinheiro as Record<string, unknown>;

        if (
            typeof money.amount !== 'string' ||
            typeof money.currency !== 'string'
        ) {
            throw new Error('O campo money possui formato inválido.');
        }

        const kind = mensagem.kind as TipoAposta;

        if (
            mensagem.referenceExternalTransactionId !== undefined &&
            typeof mensagem.referenceExternalTransactionId !== 'string'
        ) {
            throw new Error('referenceExternalTransactionId inválido.');
        }

        if (
            (kind === TipoAposta.Reembolso ||
                kind === TipoAposta.Estorno) &&
            (typeof mensagem.referenceExternalTransactionId !== 'string' ||
                !mensagem.referenceExternalTransactionId.trim())
        ) {
            throw new Error(
                'Transações de reversão exigem referenceExternalTransactionId.',
            );
        }

        if (
            mensagem.correlationId !== undefined &&
            typeof mensagem.correlationId !== 'string'
        ) {
            throw new Error('correlationId inválido.');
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
            correlationId: mensagem.correlationId as string | undefined,
        };
    }

    private async processarMensagem(
        mensagem: Message,
        urlFila: string,
    ): Promise<void> {
        if (!mensagem.MessageId || !mensagem.ReceiptHandle || !mensagem.Body) {
            throw new Error(
                'Mensagem SQS sem identificador, recibo ou corpo.',
            );
        }

        const messageId = mensagem.MessageId;

        const { dados, correlationId } =
            this.interpretarMensagem(mensagem.Body);

        const chaveIdempotencia =
            `sqs:${dados.providerId}:${dados.externalTransactionId}`;

        const resultado = await (async () => {
            const pararTemporizador =
                this.metricas.iniciarTemporizador(dados.kind);

            try {
                return await this.financeiro.processarAposta(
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
        })();

        this.metricas.registrarTransacao(resultado.status, dados.kind);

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

        this.logger.log({
            message: 'Mensagem SQS processada e confirmada.',
            messageId,
            transactionId: resultado.transactionId,
            status: resultado.status,
            idempotentReplay: resultado.idempotentReplay,
        });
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
                    break;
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
                    await this.processarMensagem(mensagem, urlFila);
                } catch (erro) {
                    if (tentativaAtual >= LIMITE_TENTATIVAS_SQS) {
                        this.metricas.registrarElegibilidadeParaDlq();
                    }

                    const detalhe =
                        erro instanceof Error
                            ? erro.stack ?? erro.message
                            : String(erro);

                    this.logger.error(
                        `Falha ao processar mensagem ${mensagem.MessageId ?? 'sem ID'}. ` +
                        'A mensagem não será confirmada e poderá ser reenviada.',
                        detalhe,
                    );
                }
            }
        } catch (erro) {
            const detalhe =
                erro instanceof Error
                    ? erro.stack ?? erro.message
                    : String(erro);

            this.logger.error(
                'Falha ao consumir mensagens da fila de transações.',
                detalhe,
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
