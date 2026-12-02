import { Injectable } from '@nestjs/common';
import * as client from '@prometheus-io/client';

@Injectable()
export class MetricasService {
  private readonly registro = new client.Registry();

  private readonly transacoesTotal = new client.Counter({
    name: 'wager_transactions_total',
    help: 'Transações processadas, por status e tipo.',
    labelNames: ['status', 'kind'],
    registers: [this.registro],
  });

  private readonly duplicatasTotal = new client.Counter({
    name: 'wager_duplicates_total',
    help: 'Requisições idempotentes identificadas como replay.',
    labelNames: ['origem'],
    registers: [this.registro],
  });

  private readonly retriesTotal = new client.Counter({
    name: 'wager_retries_total',
    help: 'Reentregas de mensagens SQS após falha no processamento.',
    registers: [this.registro],
  });

  private readonly dlqTotal = new client.Counter({
    name: 'wager_dlq_messages_total',
    help: 'Mensagens que atingiram o limite de tentativas e seguiram para a DLQ.',
    registers: [this.registro],
  });

  private readonly conflitosLockTotal = new client.Counter({
    name: 'wager_lock_conflicts_total',
    help: 'Conflitos de concorrência resolvidos via idempotência (23505).',
    registers: [this.registro],
  });

  private readonly outboxLagSegundos = new client.Histogram({
    name: 'outbox_lag_seconds',
    help: 'Tempo entre o evento ocorrer e ser publicado no SQS.',
    buckets: [0.1, 0.5, 1, 5, 15, 30, 60, 120],
    registers: [this.registro],
  });

  private readonly processamentoSegundos = new client.Histogram({
    name: 'wager_processing_seconds',
    help: 'Duração do processamento de uma transação de aposta.',
    labelNames: ['kind'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
    registers: [this.registro],
  });

  registrarTransacao(status: string, kind: string): void {
    this.transacoesTotal.inc({ status, kind });
  }

  registrarDuplicata(origem: 'http' | 'sqs'): void {
    this.duplicatasTotal.inc({ origem });
  }

  registrarRetry(): void {
    this.retriesTotal.inc();
  }

  registrarEnvioParaDlq(): void {
    this.dlqTotal.inc();
  }

  registrarConflitoDeLock(): void {
    this.conflitosLockTotal.inc();
  }

  observarOutboxLag(segundos: number): void {
    this.outboxLagSegundos.observe(segundos);
  }

  iniciarTemporizador(kind: string): () => void {
    return this.processamentoSegundos.startTimer({ kind });
  }

  async metricsText(): Promise<string> {
    return this.registro.metrics();
  }

  get contentType(): string {
    return this.registro.contentType;
  }
}