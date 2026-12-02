import { Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs';

import { criarClienteSqs } from '../messaging/cliente-sqs.js';

const TEMPO_LIMITE_MS = 2000;

export type ResultadoVerificacao = 'ok' | 'erro';

export interface ResultadoSaude {
  status: ResultadoVerificacao;
  verificacoes: {
    banco: ResultadoVerificacao;
    sqs: ResultadoVerificacao;
  };
}

// Impede que uma dependência travada segure a resposta do health check.
function comLimiteDeTempo<T>(promessa: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limite = new Promise<never>((_, rejeita) => {
    timer = setTimeout(() => rejeita(new Error('tempo limite excedido')), ms);
  });
  return Promise.race([promessa, limite]).finally(() => clearTimeout(timer));
}

@Injectable()
export class VerificadorSaudeService {
  private readonly sqs: SQSClient = criarClienteSqs();

  constructor(private readonly orm: MikroORM) {}

  async verificarProntidao(): Promise<ResultadoSaude> {
    const [banco, sqs] = await Promise.all([this.verificarBanco(), this.verificarSqs()]);
    const tudoOk = banco && sqs;

    return {
      status: tudoOk ? 'ok' : 'erro',
      verificacoes: {
        banco: banco ? 'ok' : 'erro',
        sqs: sqs ? 'ok' : 'erro',
      },
    };
  }

  private async verificarBanco(): Promise<boolean> {
    try {
      await comLimiteDeTempo(
        this.orm.em.getConnection().execute('SELECT 1'),
        TEMPO_LIMITE_MS,
      );
      return true;
    } catch {
      return false;
    }
  }

  private async verificarSqs(): Promise<boolean> {
    try {
      await comLimiteDeTempo(
        this.sqs.send(new GetQueueUrlCommand({ QueueName: 'wager-transactions.fifo' })),
        TEMPO_LIMITE_MS,
      );
      return true;
    } catch {
      return false;
    }
  }
}