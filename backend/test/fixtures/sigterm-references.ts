import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';

import { ServicoFinanceiro } from '../../src/application/servico-financeiro.js';
import { ServicoReprocessamentoReferencias } from '../../src/infrastructure/messaging/servico-reprocessamento-referencias.js';

class ServicoFinanceiroSimulado {
    async reprocessarReferenciasPendentes(): Promise<{
        processadas: number;
        rejeitadas: number;
    }> {
        process.stdout.write('REPROCESSAMENTO_INICIADO\n');

        await new Promise<void>((resolver) => {
            setTimeout(resolver, 1500);
        });

        process.stdout.write('REPROCESSAMENTO_CONCLUIDO\n');

        return {
            processadas: 1,
            rejeitadas: 0,
        };
    }
}

@Module({
    imports: [ScheduleModule.forRoot()],
    providers: [
        ServicoReprocessamentoReferencias,
        {
            provide: ServicoFinanceiro,
            useClass: ServicoFinanceiroSimulado,
        },
    ],
})
class ModuloTesteSigterm {}

const app = await NestFactory.createApplicationContext(
    ModuloTesteSigterm,
    {
        logger: false,
    },
);

app.enableShutdownHooks(['SIGTERM']);

const worker = app.get(ServicoReprocessamentoReferencias);

// Inicia uma execução real do worker dentro do contexto NestJS.
// O processo pai enviará SIGTERM enquanto ela estiver em andamento.
void worker.executar();

process.stdout.write('PROCESSO_PRONTO\n');