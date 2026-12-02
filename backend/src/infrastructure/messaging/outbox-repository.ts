export interface ExecutorSqlOutbox {
  unsafe<T = Record<string, unknown>>(
    consulta: string,
    parametros?: unknown[],
  ): PromiseLike<T[]>;
}

export interface EventoPendenteOutbox {
  id: string;
  aggregate_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  occurred_at: Date;
  attempts: number;
  next_attempt_at: Date | null;
  published_at: Date | null;
}

export interface OpcoesBuscaOutbox {
  agora?: Date;
  limite?: number;
  duracaoReservaMs?: number;
}

export class RepositorioOutbox {
  async registrar(
    executor: ExecutorSqlOutbox,
    evento: {
      eventId: string;
      aggregateId: string;
      eventType: string;
      occurredAt: Date;
      toJSON(): Record<string, unknown>;
    },
  ): Promise<void> {
    const payload = JSON.stringify(evento.toJSON());

    await executor.unsafe(
      `INSERT INTO outbox_messages
        (id, aggregate_id, event_type, payload, occurred_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [
        evento.eventId,
        evento.aggregateId,
        evento.eventType,
        payload,
        evento.occurredAt,
      ],
    );
  }

  async buscarPendentes(
    executor: ExecutorSqlOutbox,
    opcoes: OpcoesBuscaOutbox = {},
  ): Promise<EventoPendenteOutbox[]> {
    const agora = opcoes.agora ?? new Date();
    const limite = opcoes.limite ?? 10;
    const duracaoReservaMs = opcoes.duracaoReservaMs ?? 30_000;

    if (!Number.isInteger(limite) || limite < 1) {
      throw new Error('O limite de eventos deve ser um inteiro positivo.');
    }

    if (!Number.isInteger(duracaoReservaMs) || duracaoReservaMs < 1) {
      throw new Error('A duração da reserva deve ser positiva.');
    }

    const linhas = await executor.unsafe<EventoPendenteOutbox>(
      `WITH eventos_selecionados AS (
         SELECT id
         FROM outbox_messages
         WHERE published_at IS NULL
           AND (
             next_attempt_at IS NULL
             OR next_attempt_at <= $1
           )
         ORDER BY occurred_at ASC, id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT $2
       )
       UPDATE outbox_messages AS evento
       SET
         attempts = evento.attempts + 1,
         next_attempt_at = $1 + ($3 * interval '1 millisecond')
       FROM eventos_selecionados
       WHERE evento.id = eventos_selecionados.id
       RETURNING
         evento.id,
         evento.aggregate_id,
         evento.event_type,
         evento.payload,
         evento.occurred_at,
         evento.attempts,
         evento.next_attempt_at,
         evento.published_at`,
      [agora, limite, duracaoReservaMs],
    );

    return linhas.map((linha) => ({
      ...linha,
      payload:
        typeof linha.payload === 'string'
          ? JSON.parse(linha.payload) as Record<string, unknown>
          : linha.payload,
    }));
  }

  async marcarPublicado(
    executor: ExecutorSqlOutbox,
    eventoId: string,
    publicadoEm = new Date(),
  ): Promise<boolean> {
    const linhas = await executor.unsafe<{ id: string }>(
      `UPDATE outbox_messages
       SET published_at = $2,
           next_attempt_at = NULL
       WHERE id = $1
         AND published_at IS NULL
       RETURNING id`,
      [eventoId, publicadoEm],
    );

    return linhas.length > 0;
  }

  async registrarFalha(
    executor: ExecutorSqlOutbox,
    eventoId: string,
    tentarNovamenteEm: Date,
  ): Promise<boolean> {
    const linhas = await executor.unsafe<{ id: string }>(
      `UPDATE outbox_messages
       SET next_attempt_at = $2
       WHERE id = $1
         AND published_at IS NULL
       RETURNING id`,
      [eventoId, tentarNovamenteEm],
    );

    return linhas.length > 0;
  }
}

