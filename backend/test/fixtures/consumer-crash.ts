import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql';
import { DeleteMessageCommand, SQSClient } from '@aws-sdk/client-sqs';

import { ServicoFinanceiro } from '../../src/application/servico-financeiro.js';
import { MetricasService } from '../../src/infrastructure/observabilidade/metricas.service.js';
import { ServicoConsumidorSqs } from '../../src/infrastructure/messaging/servico-consumidor-sqs.js';

const databaseUrl = process.env.DATABASE_URL_TEST;
const queueUrl = process.env.AWS_TRANSACTIONS_QUEUE_URL;

if (!databaseUrl || !queueUrl) {
    throw new Error('Configuração incompleta para o teste de crash do consumidor.');
}

const orm = await MikroORM.init({
    driver: PostgreSqlDriver,
    clientUrl: databaseUrl,
    entities: [],
    discovery: {
        warnWhenNoEntities: false,
    },
});

const financeiro = new ServicoFinanceiro(
    orm,
    new MetricasService(),
);

const consumidor = new ServicoConsumidorSqs(
    financeiro,
    new MetricasService(),
);

const cliente = (
    consumidor as unknown as {
        cliente: SQSClient;
    }
).cliente;

const enviarOriginal = cliente.send.bind(cliente);

// Interrompe o processo quando o consumidor tenta confirmar a mensagem.
// Nesse ponto, processarAposta já retornou e a transação PostgreSQL foi
// confirmada. O DeleteMessage não chega a ser enviado ao MiniStack.
Object.defineProperty(cliente, 'send', {
    configurable: true,
    value: async (comando: unknown, ...argumentos: unknown[]) => {
        if (comando instanceof DeleteMessageCommand) {
            process.exit(73);
        }

        return enviarOriginal(
            comando as never,
            ...argumentos as never[],
        );
    },
});

await consumidor.consumirMensagens();

// Se o consumidor retornar sem tentar confirmar a mensagem,
// o ponto de interrupção esperado não foi alcançado.
process.exit(74);