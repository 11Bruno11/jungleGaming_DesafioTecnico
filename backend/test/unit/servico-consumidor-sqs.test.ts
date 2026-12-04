import {
    BadRequestException,
    HttpException,
    InternalServerErrorException,
} from '@nestjs/common';
import { describe, expect, test } from 'bun:test';
import pino from 'pino';

import {
    ServicoConsumidorSqs,
    ErroMensagemPermanente,
    calcularAtrasoRetrySegundos,
    classificarErroConsumidor,
} from '../../src/infrastructure/messaging/servico-consumidor-sqs.js';

interface ServicoSobTeste {
    logger: ReturnType<typeof pino>;
    encerrando: boolean;
    consumoEmAndamento: Promise<void> | null;
    cliente: { destroy: () => void };
    consumirMensagens(): Promise<void>;
    onModuleDestroy(): Promise<void>;
}

function criarServicoSobTeste(): ServicoSobTeste {
    const servico = Object.create(
        ServicoConsumidorSqs.prototype,
    ) as ServicoSobTeste;

    servico.logger = pino({ enabled: false });

    return servico;
}

describe('classificação de erros do consumidor SQS', () => {
    test('classifica erros de estrutura da mensagem como permanentes', () => {
        const erro = new ErroMensagemPermanente(
            'Mensagem inválida.',
        );

        expect(classificarErroConsumidor(erro)).toBe('permanente');
    });

    test('classifica erros HTTP 4xx comuns como permanentes', () => {
        expect(
            classificarErroConsumidor(
                new BadRequestException('Requisição inválida.'),
            ),
        ).toBe('permanente');
    });

    test('classifica HTTP 408, 425 e 429 como transitórios', () => {
        const erros = [408, 425, 429];

        for (const status of erros) {
            expect(
                classificarErroConsumidor(
                    new HttpException(
                        `Erro HTTP ${status}.`,
                        status,
                    ),
                ),
            ).toBe('transitorio');
        }
    });

    test('classifica erros HTTP 5xx como transitórios', () => {
        expect(
            classificarErroConsumidor(
                new InternalServerErrorException(
                    'Falha interna.',
                ),
            ),
        ).toBe('transitorio');
    });

    test('classifica erros de domínio como permanentes', () => {
        const erro = new Error('Erro de domínio.');
        erro.name = 'ErroDeDominio';

        expect(classificarErroConsumidor(erro)).toBe(
            'permanente',
        );
    });

    test('classifica erros desconhecidos como transitórios', () => {
        expect(
            classificarErroConsumidor(
                new Error('Falha inesperada.'),
            ),
        ).toBe('transitorio');
    });
});

describe('backoff do consumidor SQS', () => {
    test('aumenta progressivamente o intervalo de retry', () => {
        expect(calcularAtrasoRetrySegundos(1)).toBe(2);
        expect(calcularAtrasoRetrySegundos(2)).toBe(4);
        expect(calcularAtrasoRetrySegundos(3)).toBe(8);
        expect(calcularAtrasoRetrySegundos(4)).toBe(16);
    });

    test('limita o intervalo máximo a 30 segundos', () => {
        expect(calcularAtrasoRetrySegundos(5)).toBe(30);
        expect(calcularAtrasoRetrySegundos(6)).toBe(30);
        expect(calcularAtrasoRetrySegundos(100)).toBe(30);
    });

    test('usa o primeiro intervalo para tentativas inválidas', () => {
        expect(calcularAtrasoRetrySegundos(0)).toBe(2);
        expect(calcularAtrasoRetrySegundos(-1)).toBe(2);
        expect(calcularAtrasoRetrySegundos(1.5)).toBe(2);
    });
});

describe('encerramento do consumidor SQS', () => {
    test('aguarda o consumo em andamento antes de destruir o cliente SQS', async () => {
        const servico = criarServicoSobTeste();

        let concluirConsumo!: () => void;
        let clienteDestruido = false;

        const consumo = new Promise<void>((resolve) => {
            concluirConsumo = resolve;
        });

        servico.encerrando = false;
        servico.consumoEmAndamento = consumo;
        servico.cliente = {
            destroy: () => {
                clienteDestruido = true;
            },
        };

        const encerramento = servico.onModuleDestroy();

        expect(servico.encerrando).toBe(true);
        expect(clienteDestruido).toBe(false);

        concluirConsumo();
        await encerramento;

        expect(clienteDestruido).toBe(true);
    });

    test('não inicia um novo ciclo de consumo depois que o encerramento começa', async () => {
        const servico = criarServicoSobTeste();

        servico.encerrando = true;
        servico.consumoEmAndamento = null;

        await servico.consumirMensagens();

        expect(servico.consumoEmAndamento).toBeNull();
    });

    test('não inicia outro ciclo enquanto já existe um consumo em andamento', async () => {
        const servico = criarServicoSobTeste();
        const consumoEmAndamento = Promise.resolve();

        servico.encerrando = false;
        servico.consumoEmAndamento = consumoEmAndamento;

        await servico.consumirMensagens();

        expect(servico.consumoEmAndamento).toBe(
            consumoEmAndamento,
        );
    });
});