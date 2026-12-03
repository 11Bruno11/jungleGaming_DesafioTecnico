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

function converterDataOutbox(
  valor: Date | string | null,
  campo: string,
): Date | null {
  if (valor === null) {
    return null;
  }

  const data = valor instanceof Date ? valor : new Date(valor);

  if (Number.isNaN(data.getTime())) {
    throw new Error(
      `A Outbox retornou uma data inválida no campo "${campo}".`,
    );
  }

  return data;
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
      `WITH parametros AS (
         SELECT
           $1::timestamptz AS agora,
           $2::integer AS limite,
           $3::integer AS duracao_reserva_ms
       ),
       eventos_selecionados AS (
         SELECT evento.id
         FROM outbox_messages AS evento
         CROSS JOIN parametros
         WHERE evento.published_at IS NULL
           AND (
             evento.next_attempt_at IS NULL
             OR evento.next_attempt_at <= parametros.agora
           )
         ORDER BY evento.occurred_at ASC, evento.id ASC
         FOR UPDATE OF evento SKIP LOCKED
         LIMIT (SELECT limite FROM parametros)
       )
       UPDATE outbox_messages AS evento
       SET
         attempts = evento.attempts + 1,
         next_attempt_at =
           parametros.agora +
           (parametros.duracao_reserva_ms * interval '1 millisecond')
       FROM eventos_selecionados, parametros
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
      occurred_at: converterDataOutbox(
        linha.occurred_at,
        'occurred_at',
      )!,
      next_attempt_at: converterDataOutbox(
        linha.next_attempt_at,
        'next_attempt_at',
      ),
      published_at: converterDataOutbox(
        linha.published_at,
        'published_at',
      ),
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