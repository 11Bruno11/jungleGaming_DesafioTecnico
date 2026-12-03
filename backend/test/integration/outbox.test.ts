import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { SQL } from 'bun';

import { WalletBalanceChanged } from '../../src/domain/eventos/wallet-balance-changed.js';
import { RepositorioOutbox } from '../../src/infrastructure/messaging/outbox-repository.js';
import { PublicadorOutbox } from '../../src/infrastructure/messaging/outbox-publisher.js';
import {
  CreateQueueCommand,
  DeleteMessageCommand,
  DeleteQueueCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { criarClienteSqs } from '../../src/infrastructure/messaging/cliente-sqs.js';

const databaseUrl = process.env.DATABASE_URL_TEST;

if (!databaseUrl) {
  throw new Error(
    'DATABASE_URL_TEST não definida. Os testes exigem o banco app_test.',
  );
}

let nomeBanco: string;

try {
  nomeBanco = new URL(databaseUrl).pathname.replace(/^\//, '');
} catch {
  throw new Error('DATABASE_URL_TEST contém uma URL inválida.');
}

if (nomeBanco !== 'app_test') {
  throw new Error(
    `Banco de testes inseguro: "${nomeBanco}". Esperado exclusivamente app_test.`,
  );
}

const banco = new SQL(databaseUrl);
const repositorio = new RepositorioOutbox();
const eventosCriados: string[] = [];

function criarEvento(aggregateId = randomUUID()): WalletBalanceChanged {
  const eventId = randomUUID();

  eventosCriados.push(eventId);

  return new WalletBalanceChanged({
    eventId,
    aggregateId,
    correlationId: randomUUID(),
    occurredAt: new Date('2026-12-02T12:00:00.000Z'),
    data: {
      walletId: randomUUID(),
      transactionId: randomUUID(),
      direction: 'DEBIT',
      money: { amount: '25.00', currency: 'BRL' },
      balanceBefore: { amount: '100.00', currency: 'BRL' },
      balanceAfter: { amount: '75.00', currency: 'BRL' },
      walletVersion: 2,
    },
  });
}

function criarExecutorIsolado(
  aggregateId: string,
  conexao: SQL = banco,
) {
  return {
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
          throw new Error(
            'Não foi possível aplicar o isolamento por aggregate_id na consulta da Outbox.',
          );
        }

        return conexao.unsafe<T>(
          consultaIsolada,
          [...parametros, aggregateId],
        );
      }

      return conexao.unsafe<T>(consulta, parametros);
    },
  };
}

afterEach(async () => {
  if (eventosCriados.length > 0) {
    await banco.unsafe(
      'DELETE FROM outbox_messages WHERE id = ANY($1::uuid[])',
      [eventosCriados],
    );

    eventosCriados.length = 0;
  }
});

describe('repositório da Outbox', () => {
  test('registra o evento com seu envelope completo', async () => {
    const evento = criarEvento();

    await repositorio.registrar(banco, evento);

    const linhas = await banco.unsafe<
      {
        id: string;
        aggregate_id: string;
        event_type: string;
        payload: Record<string, unknown>;
        occurred_at: Date;
      }
    >(
      `SELECT id, aggregate_id, event_type, payload, occurred_at
       FROM outbox_messages
       WHERE id = $1`,
      [evento.eventId],
    );

    expect(linhas).toHaveLength(1);
    expect(linhas[0].id).toBe(evento.eventId);
    expect(linhas[0].aggregate_id).toBe(evento.aggregateId);
    expect(linhas[0].event_type).toBe('WalletBalanceChanged');
    expect(JSON.parse(linhas[0].payload as unknown as string)).toEqual(evento.toJSON());
  });

  test('reserva eventos pendentes e incrementa as tentativas', async () => {
    const evento = criarEvento();
    const executorEvento = criarExecutorIsolado(evento.aggregateId);

    const agora = new Date();

    await repositorio.registrar(banco, evento);

    const primeiraBusca = await repositorio.buscarPendentes(executorEvento, {
      agora,
      limite: 10,
      duracaoReservaMs: 60_000,
    });

    expect(primeiraBusca).toHaveLength(1);
    expect(primeiraBusca[0].id).toBe(evento.eventId);
    expect(primeiraBusca[0].attempts).toBe(1);

    const segundaBusca = await repositorio.buscarPendentes(executorEvento, {
      agora,
      limite: 10,
      duracaoReservaMs: 60_000,
    });

    expect(segundaBusca).toHaveLength(0);
  });

  test('permite nova tentativa depois que a reserva expira', async () => {
    const evento = criarEvento();
    const executorEvento = criarExecutorIsolado(evento.aggregateId);

    const agora = new Date();

    await repositorio.registrar(banco, evento);

    await repositorio.buscarPendentes(executorEvento, {
      agora,
      duracaoReservaMs: 60_000,
    });

    const novaBusca = await repositorio.buscarPendentes(executorEvento, {
      agora: new Date(agora.getTime() + 61_000),
      duracaoReservaMs: 60_000,
    });

    expect(novaBusca).toHaveLength(1);
    expect(novaBusca[0].attempts).toBe(2);
  });

  test('registra a falha e permite nova tentativa após o prazo informado', async () => {
    const evento = criarEvento();
    const executorEvento = criarExecutorIsolado(evento.aggregateId);

    const agora = new Date();

    await repositorio.registrar(banco, evento);

    await repositorio.buscarPendentes(executorEvento, {
      agora,
      duracaoReservaMs: 60_000,
    });

    const tentarNovamenteEm = new Date(agora.getTime() + 5_000);

    const atualizado = await repositorio.registrarFalha(
      banco,
      evento.eventId,
      tentarNovamenteEm,
    );

    expect(atualizado).toBe(true);

    const buscaAntesDoPrazo = await repositorio.buscarPendentes(executorEvento, {
      agora: new Date(agora.getTime() + 4_000),
    });

    expect(buscaAntesDoPrazo).toHaveLength(0);

    const buscaDepoisDoPrazo = await repositorio.buscarPendentes(executorEvento, {
      agora: new Date(agora.getTime() + 6_000),
    });

    expect(buscaDepoisDoPrazo).toHaveLength(1);
    expect(buscaDepoisDoPrazo[0].attempts).toBe(2);
  });

  test('marca como publicado e impede nova reserva', async () => {
    const evento = criarEvento();
    const executorEvento = criarExecutorIsolado(evento.aggregateId);

    const agora = new Date();

    await repositorio.registrar(banco, evento);

    await repositorio.buscarPendentes(executorEvento, {
      agora,
      duracaoReservaMs: 60_000,
    });

    const publicado = await repositorio.marcarPublicado(
      banco,
      evento.eventId,
      agora,
    );

    expect(publicado).toBe(true);

    const segundaPublicacao = await repositorio.marcarPublicado(
      banco,
      evento.eventId,
      agora,
    );

    expect(segundaPublicacao).toBe(false);

    const pendentes = await repositorio.buscarPendentes(executorEvento, {
      agora: new Date(agora.getTime() + 120_000),
    });

    expect(pendentes).toHaveLength(0);
  });

  test('duas conexões concorrentes reservam eventos sem sobreposição', async () => {
    const aggregateId = randomUUID();

    const eventos = Array.from(
      { length: 4 },
      () => criarEvento(aggregateId),
    );

    const conexaoUm = new SQL(databaseUrl);
    const conexaoDois = new SQL(databaseUrl);

    try {
      for (const evento of eventos) {
        await repositorio.registrar(banco, evento);
      }

      const repositorioUm = criarExecutorIsolado(
        aggregateId,
        conexaoUm,
      );

      const repositorioDois = criarExecutorIsolado(
        aggregateId,
        conexaoDois,
      );

      const agora = new Date();

      const [reservaUm, reservaDois] = await Promise.all([
        repositorio.buscarPendentes(repositorioUm, {
          agora,
          limite: 2,
          duracaoReservaMs: 60_000,
        }),
        repositorio.buscarPendentes(repositorioDois, {
          agora,
          limite: 2,
          duracaoReservaMs: 60_000,
        }),
      ]);

      const idsUm = reservaUm.map((evento) => evento.id);
      const idsDois = reservaDois.map((evento) => evento.id);

      expect(reservaUm).toHaveLength(2);
      expect(reservaDois).toHaveLength(2);

      expect(new Set(idsUm).size).toBe(2);
      expect(new Set(idsDois).size).toBe(2);

      expect(idsUm.filter((id) => idsDois.includes(id))).toHaveLength(0);

      expect([...idsUm, ...idsDois].sort()).toEqual(
        eventos.map((evento) => evento.eventId).sort(),
      );
    } finally {
      await Promise.all([
        conexaoUm.close(),
        conexaoDois.close(),
      ]);
    }
  });
});

describe('recuperação do publicador da Outbox', () => {
  test('reenvia evento ao SQS real após falha na marcação de publicado', async () => {
    const evento = criarEvento();
    const executorEvento = criarExecutorIsolado(evento.aggregateId);
    const cliente = criarClienteSqs();

    let urlFila: string | undefined;

    try {
      const fila = await cliente.send(
        new CreateQueueCommand({
          QueueName: `outbox-recuperacao-${randomUUID()}.fifo`,
          Attributes: {
            FifoQueue: 'true',
            ContentBasedDeduplication: 'false',
          },
        }),
      );

      if (!fila.QueueUrl) {
        throw new Error('Não foi possível criar a fila temporária.');
      }

      urlFila = fila.QueueUrl;

      await repositorio.registrar(banco, evento);

      const instanteInicial = new Date();
      const instanteRecuperacao = new Date(
        instanteInicial.getTime() + 31_000,
      );

      type Executor = Parameters<
        typeof repositorio.buscarPendentes
      >[0];

      type Opcoes = NonNullable<
        Parameters<typeof repositorio.buscarPendentes>[1]
      >;

      let chamadasBusca = 0;
      let falhouMarcacao = false;

      const repositorioComFalha = {
        buscarPendentes: (
          _executor: Executor,
          opcoes?: Opcoes,
        ) => {
          const agora =
            chamadasBusca++ === 0
              ? instanteInicial
              : instanteRecuperacao;

          return repositorio.buscarPendentes(executorEvento, {
            ...opcoes,
            agora,
          });
        },

        marcarPublicado: async (
          executor: Executor,
          eventoId: string,
          publicadoEm?: Date,
        ) => {
          if (!falhouMarcacao) {
            falhouMarcacao = true;

            throw new Error(
              'Falha simulada após aceitação do envio pelo SQS.',
            );
          }

          return repositorio.marcarPublicado(
            executor,
            eventoId,
            publicadoEm,
          );
        },

        registrarFalha: (
          executor: Executor,
          eventoId: string,
          tentarNovamenteEm: Date,
        ) =>
          repositorio.registrarFalha(
            executor,
            eventoId,
            tentarNovamenteEm,
          ),
      };

      const comandosEnviados: SendMessageCommand[] = [];

      const enviador = {
        enviar: async (comando: SendMessageCommand) => {
          comandosEnviados.push(comando);
          return cliente.send(comando);
        },
      };

      const publicador = new PublicadorOutbox(
        repositorioComFalha,
        enviador,
        urlFila,
        {
          duracaoReservaMs: 30_000,
        },
      );

      let erroPublicacao: unknown;

      try {
        await publicador.publicarPendentes(banco);
      } catch (erro) {
        erroPublicacao = erro;
      }

      expect(erroPublicacao).toBeInstanceOf(Error);
      expect((erroPublicacao as Error).message).toBe(
        'Falha simulada após aceitação do envio pelo SQS.',
      );

      const estadoAposFalha = await banco.unsafe<{
        attempts: number;
        next_attempt_at: Date | null;
        published_at: Date | null;
      }>(
        `SELECT attempts, next_attempt_at, published_at
         FROM outbox_messages
         WHERE id = $1`,
        [evento.eventId],
      );

      expect(estadoAposFalha).toHaveLength(1);
      expect(estadoAposFalha[0].attempts).toBe(1);
      expect(estadoAposFalha[0].next_attempt_at).not.toBeNull();
      expect(estadoAposFalha[0].published_at).toBeNull();

      expect(comandosEnviados).toHaveLength(1);

      // A reserva expira no relógio do PostgreSQL, sem espera real.
      const resultadoRecuperacao =
        await publicador.publicarPendentes(banco);

      expect(resultadoRecuperacao.reservados).toBe(1);
      expect(resultadoRecuperacao.publicados).toBe(1);
      expect(resultadoRecuperacao.falhas).toBe(0);

      expect(comandosEnviados).toHaveLength(2);

      // As duas tentativas usam o mesmo identificador e conteúdo.
      expect(
        comandosEnviados[0].input.MessageDeduplicationId,
      ).toBe(evento.eventId);

      expect(
        comandosEnviados[1].input.MessageDeduplicationId,
      ).toBe(evento.eventId);

      expect(
        comandosEnviados[0].input.MessageBody,
      ).toBe(comandosEnviados[1].input.MessageBody);

      expect(
        comandosEnviados[0].input.MessageGroupId,
      ).toBe(evento.aggregateId);

      expect(
        comandosEnviados[1].input.MessageGroupId,
      ).toBe(evento.aggregateId);

      // Confirma que o SQS realmente disponibiliza a mensagem.
      const recebimento = await cliente.send(
        new ReceiveMessageCommand({
          QueueUrl: urlFila,
          MaxNumberOfMessages: 10,
          MessageSystemAttributeNames: ['MessageGroupId'],
          WaitTimeSeconds: 2,
        }),
      );

      const mensagens = recebimento.Messages ?? [];

      expect(mensagens).toHaveLength(1);

      const mensagem = mensagens[0];

      expect(mensagem.Body).toBe(
        comandosEnviados[0].input.MessageBody,
      );

      expect(mensagem.Attributes?.MessageGroupId).toBe(evento.aggregateId);

      expect(mensagem.ReceiptHandle).toBeDefined();

      await cliente.send(
        new DeleteMessageCommand({
          QueueUrl: urlFila,
          ReceiptHandle: mensagem.ReceiptHandle!,
        }),
      );

      // Após consumir a mensagem, não deve existir uma duplicata.
      const segundaRecepcao = await cliente.send(
        new ReceiveMessageCommand({
          QueueUrl: urlFila,
          MaxNumberOfMessages: 10,
          MessageSystemAttributeNames: ['MessageGroupId'],
          WaitTimeSeconds: 2,
        }),
      );

      expect(segundaRecepcao.Messages ?? []).toHaveLength(0);

      const estadoFinal = await banco.unsafe<{
        attempts: number;
        published_at: Date | null;
        next_attempt_at: Date | null;
      }>(
        `SELECT attempts, published_at, next_attempt_at
         FROM outbox_messages
         WHERE id = $1`,
        [evento.eventId],
      );

      expect(estadoFinal).toHaveLength(1);
      expect(estadoFinal[0].attempts).toBe(2);
      expect(estadoFinal[0].published_at).not.toBeNull();
      expect(estadoFinal[0].next_attempt_at).toBeNull();
    } finally {
      try {
        if (urlFila) {
          await cliente.send(
            new DeleteQueueCommand({
              QueueUrl: urlFila,
            }),
          );
        }
      } finally {
        cliente.destroy();
      }
    }
  });
});

describe('concorrência entre publicadores independentes da Outbox', () => {
  test('dois publicadores processam 100 eventos sem perda ou duplicação', async () => {
    const aggregateId = randomUUID();

    const eventos = Array.from(
      { length: 100 },
      () => criarEvento(aggregateId),
    );

    const conexaoUm = new SQL(databaseUrl);
    const conexaoDois = new SQL(databaseUrl);

    const clienteUm = criarClienteSqs();
    const clienteDois = criarClienteSqs();

    let urlFila: string | undefined;

    try {
      const fila = await clienteUm.send(
        new CreateQueueCommand({
          QueueName: `outbox-concorrencia-${randomUUID()}.fifo`,
          Attributes: {
            FifoQueue: 'true',
            ContentBasedDeduplication: 'false',
          },
        }),
      );

      if (!fila.QueueUrl) {
        throw new Error('Não foi possível criar a fila temporária.');
      }

      urlFila = fila.QueueUrl;

      for (const evento of eventos) {
        await repositorio.registrar(banco, evento);
      }

      const publicadorUm = new PublicadorOutbox(
        new RepositorioOutbox(),
        {
          enviar: (comando) => clienteUm.send(comando),
        },
        urlFila,
        {
          limite: 50,
          duracaoReservaMs: 120_000,
        },
      );

      const publicadorDois = new PublicadorOutbox(
        new RepositorioOutbox(),
        {
          enviar: (comando) => clienteDois.send(comando),
        },
        urlFila,
        {
          limite: 50,
          duracaoReservaMs: 120_000,
        },
      );

      // Os dois publicadores iniciam a reserva simultaneamente,
      // usando conexões PostgreSQL e clientes SQS independentes.
      const [resultadoUm, resultadoDois] = await Promise.all([
        publicadorUm.publicarPendentes(conexaoUm),
        publicadorDois.publicarPendentes(conexaoDois),
      ]);

      expect(resultadoUm.reservados).toBe(50);
      expect(resultadoDois.reservados).toBe(50);

      expect(resultadoUm.publicados).toBe(50);
      expect(resultadoDois.publicados).toBe(50);

      expect(resultadoUm.falhas).toBe(0);
      expect(resultadoDois.falhas).toBe(0);

      expect(
        resultadoUm.publicados + resultadoDois.publicados,
      ).toBe(100);

      // Consulta a fila em lotes e remove as mensagens recebidas,
      // permitindo verificar todos os eventos, não apenas os primeiros dez.
      const idsRecebidos: string[] = [];

      for (let tentativa = 0; tentativa < 20; tentativa += 1) {
        const recebimento = await clienteUm.send(
          new ReceiveMessageCommand({
            QueueUrl: urlFila,
            MaxNumberOfMessages: 10,
            WaitTimeSeconds: 1,
          }),
        );

        const mensagens = recebimento.Messages ?? [];

        if (mensagens.length === 0) {
          break;
        }

        for (const mensagem of mensagens) {
          if (!mensagem.Body || !mensagem.ReceiptHandle) {
            throw new Error(
              'A fila retornou uma mensagem sem corpo ou ReceiptHandle.',
            );
          }

          const payload = JSON.parse(mensagem.Body) as {
            eventId?: string;
          };

          if (!payload.eventId) {
            throw new Error(
              'Uma mensagem publicada não possui eventId.',
            );
          }

          idsRecebidos.push(payload.eventId);

          await clienteUm.send(
            new DeleteMessageCommand({
              QueueUrl: urlFila,
              ReceiptHandle: mensagem.ReceiptHandle,
            }),
          );
        }
      }

      const idsEsperados = eventos
        .map((evento) => evento.eventId)
        .sort();

      expect(idsRecebidos).toHaveLength(100);
      expect(new Set(idsRecebidos).size).toBe(100);
      expect([...idsRecebidos].sort()).toEqual(idsEsperados);

      // Confirma também que todos os registros foram marcados
      // como publicados no PostgreSQL.
      const registros = await banco.unsafe<{
        id: string;
        published_at: Date | null;
        next_attempt_at: Date | null;
      }>(
        `SELECT id, published_at, next_attempt_at
         FROM outbox_messages
         WHERE id = ANY($1::uuid[])`,
        [idsEsperados],
      );

      expect(registros).toHaveLength(100);
      expect(
        registros.every((registro) => registro.published_at !== null),
      ).toBe(true);

      expect(
        registros.every((registro) => registro.next_attempt_at === null),
      ).toBe(true);
    } finally {
      try {
        if (urlFila) {
          await clienteUm.send(
            new DeleteQueueCommand({
              QueueUrl: urlFila,
            }),
          );
        }
      } finally {
        await Promise.all([
          conexaoUm.close(),
          conexaoDois.close(),
        ]);

        clienteUm.destroy();
        clienteDois.destroy();
      }
    }
  });
});

describe('interrupção real do processo publicador da Outbox', () => {
  test('recupera evento após encerramento abrupto depois do envio ao SQS', async () => {
    const evento = criarEvento();
    const cliente = criarClienteSqs();

    let urlFila: string | undefined;

    try {
      const fila = await cliente.send(
        new CreateQueueCommand({
          QueueName: `outbox-crash-${randomUUID()}.fifo`,
          Attributes: {
            FifoQueue: 'true',
            ContentBasedDeduplication: 'false',
          },
        }),
      );

      if (!fila.QueueUrl) {
        throw new Error('Não foi possível criar a fila temporária.');
      }

      urlFila = fila.QueueUrl;

      await repositorio.registrar(banco, evento);

      // Inicia outro processo Bun, com conexão PostgreSQL e cliente SQS próprios.
      const processo = Bun.spawn(
        [
          process.execPath,
          'run',
          'test/fixtures/outbox-publisher-crash.ts',
        ],
        {
          cwd: process.cwd(),
          env: {
            DATABASE_URL_TEST: databaseUrl,
            AWS_ENDPOINT: process.env.AWS_ENDPOINT ?? 'http://localhost:4566',
            AWS_REGION: process.env.AWS_REGION ?? 'us-east-1',
            AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID ?? 'test',
            AWS_SECRET_ACCESS_KEY:
              process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
            OUTBOX_TEST_AGGREGATE_ID: evento.aggregateId,
            OUTBOX_TEST_QUEUE_URL: urlFila,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );

      const codigoSaida = await processo.exited;
      const saida = await new Response(processo.stdout).text();
      const erros = await new Response(processo.stderr).text();

      if (codigoSaida !== 73) {
        throw new Error(
          [
            `O processo auxiliar terminou com código ${codigoSaida}, em vez de 73.`,
            `Saída: ${saida}`,
            `Erros: ${erros}`,
          ].join('\n'),
        );
      }

      // Confirma que o processo morreu após enviar, mas antes da marcação.
      const estadoAposInterrupcao = await banco.unsafe<{
        attempts: number;
        published_at: Date | null;
        next_attempt_at: Date | null;
      }>(
        `SELECT attempts, published_at, next_attempt_at
         FROM outbox_messages
         WHERE id = $1`,
        [evento.eventId],
      );

      expect(estadoAposInterrupcao).toHaveLength(1);
      expect(estadoAposInterrupcao[0].attempts).toBe(1);
      expect(estadoAposInterrupcao[0].published_at).toBeNull();
      expect(estadoAposInterrupcao[0].next_attempt_at).not.toBeNull();

      // Aguarda a expiração real da reserva feita pelo processo filho.
      await new Promise((resolver) => setTimeout(resolver, 1_200));

      const publicadorRecuperacao = new PublicadorOutbox(
        repositorio,
        {
          enviar: (comando) => cliente.send(comando),
        },
        urlFila!,
        {
          limite: 1,
          duracaoReservaMs: 30_000,
        },
      );

      const resultado = await publicadorRecuperacao.publicarPendentes(
        criarExecutorIsolado(evento.aggregateId),
      );

      expect(resultado.reservados).toBe(1);
      expect(resultado.publicados).toBe(1);
      expect(resultado.falhas).toBe(0);

      const estadoFinal = await banco.unsafe<{
        attempts: number;
        published_at: Date | null;
        next_attempt_at: Date | null;
      }>(
        `SELECT attempts, published_at, next_attempt_at
         FROM outbox_messages
         WHERE id = $1`,
        [evento.eventId],
      );

      expect(estadoFinal).toHaveLength(1);
      expect(estadoFinal[0].attempts).toBe(2);
      expect(estadoFinal[0].published_at).not.toBeNull();
      expect(estadoFinal[0].next_attempt_at).toBeNull();

      // O SQS FIFO deve disponibilizar apenas uma mensagem,
      // apesar das duas tentativas de envio com o mesmo ID.
      const recebimento = await cliente.send(
        new ReceiveMessageCommand({
          QueueUrl: urlFila,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: 2,
        }),
      );

      const mensagens = recebimento.Messages ?? [];

      expect(mensagens).toHaveLength(1);
      expect(JSON.parse(mensagens[0].Body!).eventId).toBe(evento.eventId);

      await cliente.send(
        new DeleteMessageCommand({
          QueueUrl: urlFila,
          ReceiptHandle: mensagens[0].ReceiptHandle!,
        }),
      );

      const segundaRecepcao = await cliente.send(
        new ReceiveMessageCommand({
          QueueUrl: urlFila,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: 2,
        }),
      );

      expect(segundaRecepcao.Messages ?? []).toHaveLength(0);
    } finally {
      try {
        if (urlFila) {
          await cliente.send(
            new DeleteQueueCommand({
              QueueUrl: urlFila,
            }),
          );
        }
      } finally {
        cliente.destroy();
      }
    }
  });
});
