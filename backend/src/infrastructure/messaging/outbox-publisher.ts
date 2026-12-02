import {
  GetQueueUrlCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';

import {
  type ExecutorSqlOutbox,
  type EventoPendenteOutbox,
  type OpcoesBuscaOutbox,
} from './outbox-repository.js';

interface EnviadorSqsOutbox {
  enviar(comando: SendMessageCommand): Promise<unknown>;
}

interface RepositorioOutboxPorta {
  buscarPendentes(
    executor: ExecutorSqlOutbox,
    opcoes?: OpcoesBuscaOutbox,
  ): Promise<EventoPendenteOutbox[]>;

  marcarPublicado(
    executor: ExecutorSqlOutbox,
    eventoId: string,
    publicadoEm?: Date,
  ): Promise<boolean>;

  registrarFalha(
    executor: ExecutorSqlOutbox,
    eventoId: string,
    tentarNovamenteEm: Date,
  ): Promise<boolean>;
}

export interface OpcoesPublicacaoOutbox {
  limite?: number;
  duracaoReservaMs?: number;
  intervaloInicialMs?: number;
  intervaloMaximoMs?: number;
}

export interface ResultadoPublicacaoOutbox {
  reservados: number;
  publicados: number;
  falhas: number;
  lagsSegundosPublicados: number[];
}

export class PublicadorOutbox {
  constructor(
    private readonly repositorio: RepositorioOutboxPorta,
    private readonly enviador: EnviadorSqsOutbox,
    private readonly urlFila: string,
    private readonly opcoes: OpcoesPublicacaoOutbox = {},
  ) {
    if (!urlFila.trim()) {
      throw new Error('A URL da fila de eventos é obrigatória.');
    }
  }

  async publicarPendentes(
    executor: ExecutorSqlOutbox,
  ): Promise<ResultadoPublicacaoOutbox> {
    const eventos = await this.repositorio.buscarPendentes(executor, {
      limite: this.opcoes.limite ?? 10,
      duracaoReservaMs: this.opcoes.duracaoReservaMs ?? 30_000,
    });

    const resultado: ResultadoPublicacaoOutbox = {
      reservados: eventos.length,
      publicados: 0,
      falhas: 0,
      lagsSegundosPublicados: [],
    };

    for (const evento of eventos) {
      const comando = new SendMessageCommand({
        QueueUrl: this.urlFila,
        MessageBody: JSON.stringify(evento.payload),
        MessageGroupId: evento.aggregate_id,
        MessageDeduplicationId: evento.id,
      });

      try {
        await this.enviador.enviar(comando);
      } catch {
        resultado.falhas += 1;

        const intervaloInicial = this.opcoes.intervaloInicialMs ?? 1_000;
        const intervaloMaximo = this.opcoes.intervaloMaximoMs ?? 60_000;

        const atraso = Math.min(
          intervaloInicial * 2 ** Math.max(0, evento.attempts - 1),
          intervaloMaximo,
        );

        await this.repositorio.registrarFalha(
          executor,
          evento.id,
          new Date(Date.now() + atraso),
        );

        continue;
      }

      const agoraPublicacao = new Date();
      const marcado = await this.repositorio.marcarPublicado(
        executor,
        evento.id,
        agoraPublicacao,
      );

      if (marcado) {
        resultado.publicados += 1;
        resultado.lagsSegundosPublicados.push(
          (agoraPublicacao.getTime() - evento.occurred_at.getTime()) / 1000,
        );
      } else {
        resultado.falhas += 1;
      }
    }

    return resultado;
  }
}

export async function criarPublicadorOutbox(
  repositorio: RepositorioOutboxPorta,
  cliente: SQSClient,
): Promise<PublicadorOutbox> {
  const urlConfigurada = process.env.AWS_EVENTS_QUEUE_URL;

  let urlFila = urlConfigurada;

  if (!urlFila) {
    const resposta = await cliente.send(
      new GetQueueUrlCommand({
        QueueName: 'wager-events.fifo',
      }),
    );

    urlFila = resposta.QueueUrl;
  }

  if (!urlFila) {
    throw new Error('Não foi possível localizar a fila wager-events.fifo.');
  }

  return new PublicadorOutbox(
    repositorio,
    {
      enviar: (comando) => cliente.send(comando),
    },
    urlFila,
  );
}

