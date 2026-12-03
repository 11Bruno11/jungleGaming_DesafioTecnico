import { SQL } from 'bun';
import { RepositorioOutbox } from '../../src/infrastructure/messaging/outbox-repository.js';
import { PublicadorOutbox } from '../../src/infrastructure/messaging/outbox-publisher.js';
import { criarClienteSqs } from '../../src/infrastructure/messaging/cliente-sqs.js';

const databaseUrl = process.env.DATABASE_URL_TEST;
const aggregateId = process.env.OUTBOX_TEST_AGGREGATE_ID;
const queueUrl = process.env.OUTBOX_TEST_QUEUE_URL;

if (!databaseUrl || !aggregateId || !queueUrl) {
  throw new Error('Configuração incompleta para o teste de interrupção da Outbox.');
}

const banco = new SQL(databaseUrl);
const cliente = criarClienteSqs();
const repositorio = new RepositorioOutbox();

const executorIsolado = {
  unsafe<T = Record<string, unknown>>(
    consulta: string,
    parametros: unknown[] = [],
  ): PromiseLike<T[]> {
    if (consulta.includes('WITH parametros AS')) {
      const consultaIsolada = consulta.replace(
        'WHERE evento.published_at IS NULL',
        'WHERE evento.published_at IS NULL AND evento.aggregate_id = $4',
      );

      if (consultaIsolada === consulta) {
        throw new Error('Não foi possível isolar o evento do teste.');
      }

      return banco.unsafe<T>(
        consultaIsolada,
        [...parametros, aggregateId],
      );
    }

    return banco.unsafe<T>(consulta, parametros);
  },
};

const repositorioComInterrupcao = {
  buscarPendentes: (
    _executor: Parameters<typeof repositorio.buscarPendentes>[0],
    opcoes?: Parameters<typeof repositorio.buscarPendentes>[1],
  ) => repositorio.buscarPendentes(executorIsolado, opcoes),

  marcarPublicado: async () => {
    // O SQS já aceitou a mensagem. Interrompe o processo
    // antes de atualizar published_at no PostgreSQL.
    process.exit(73);
  },

  registrarFalha: (
    _executor: Parameters<typeof repositorio.registrarFalha>[0],
    eventoId: string,
    tentarNovamenteEm: Date,
  ) =>
    repositorio.registrarFalha(
      banco,
      eventoId,
      tentarNovamenteEm,
    ),
};

const publicador = new PublicadorOutbox(
  repositorioComInterrupcao,
  {
    enviar: (comando) => cliente.send(comando),
  },
  queueUrl,
  {
    limite: 1,
    duracaoReservaMs: 1_000,
  },
);

await publicador.publicarPendentes(banco);

// Se chegar aqui, a interrupção não ocorreu no ponto esperado.
process.exit(74);