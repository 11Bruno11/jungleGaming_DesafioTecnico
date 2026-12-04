import {
    Injectable,
    Module,
    OnModuleDestroy,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
    MikroORM,
    PostgreSqlDriver,
} from '@mikro-orm/postgresql';

import { ServicoFinanceiro } from '../../src/application/servico-financeiro.js';
import { MetricasService } from '../../src/infrastructure/observabilidade/metricas.service.js';
import { ServicoConsumidorSqs } from '../../src/infrastructure/messaging/servico-consumidor-sqs.js';

const databaseUrl = process.env.DATABASE_URL_TEST;

if (!databaseUrl) {
    throw new Error('DATABASE_URL_TEST não foi definida.');
}

process.on('SIGTERM', () => {
    process.stdout.write('SIGTERM_RECEBIDO\n');
});

const orm = await MikroORM.init({
    driver: PostgreSqlDriver,
    clientUrl: databaseUrl,
    entities: [],
    discovery: {
        warnWhenNoEntities: false,
    },
});

const metricas = new MetricasService();
const financeiro = new ServicoFinanceiro(orm, metricas);
const consumidor = new ServicoConsumidorSqs(financeiro, metricas);

const processarApostaOriginal =
    ServicoFinanceiro.prototype.processarAposta.bind(financeiro);

financeiro.processarAposta = async (...argumentos) => {
    process.stdout.write('PROCESSAMENTO_INICIADO\n');

    await new Promise<void>((resolver) => {
        setTimeout(resolver, 1500);
    });

    process.stdout.write('CHAMANDO_PROCESSAMENTO_FINANCEIRO\n');

    try {
        const resultado = await processarApostaOriginal(...argumentos);

        process.stdout.write('PROCESSAMENTO_FINANCEIRO_CONCLUIDO\n');

        return resultado;
    } catch (erro) {
        process.stderr.write(
            `PROCESSAMENTO_FINANCEIRO_ERRO: ${
                erro instanceof Error
                    ? `${erro.name}: ${erro.message}`
                    : String(erro)
            }\n`,
        );

        throw erro;
    }
};

@Injectable()
class EncerramentoTeste implements OnModuleDestroy {
    async onModuleDestroy(): Promise<void> {
        process.stdout.write('HOOK_ENCERRAMENTO_INICIADO\n');

        await consumidor.onModuleDestroy();

        process.stdout.write('CONSUMIDOR_ENCERRADO\n');

        await orm.close(true);

        process.stdout.write('ORM_ENCERRADO\n');
    }
}

@Module({
    providers: [
        {
            provide: EncerramentoTeste,
            useClass: EncerramentoTeste,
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

const execucao = consumidor.consumirMensagens();

process.stdout.write('CONSUMIDOR_PRONTO\n');

await execucao;

process.stdout.write('EXECUCAO_CONSUMIDOR_FINALIZADA\n');