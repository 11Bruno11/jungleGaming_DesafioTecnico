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

financeiro.processarAposta = async (...argumentos) => {
    process.stdout.write('PROCESSAMENTO_INICIADO\n');

    await new Promise<void>((resolver) => {
        setTimeout(resolver, 1500);
    });

    const resultado = await processarApostaOriginal(...argumentos);

    process.stdout.write('PROCESSAMENTO_FINANCEIRO_CONCLUIDO\n');

    return resultado;
};

const processarApostaOriginal = ServicoFinanceiro.prototype.processarAposta.bind(
    financeiro,
);

@Injectable()
class EncerramentoTeste implements OnModuleDestroy {
    async onModuleDestroy(): Promise<void> {
        await consumidor.onModuleDestroy();
        await orm.close(true);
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