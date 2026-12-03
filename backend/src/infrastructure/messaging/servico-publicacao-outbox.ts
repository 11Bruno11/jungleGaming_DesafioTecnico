import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { MikroORM } from '@mikro-orm/postgresql';

import { criarClienteSqs } from './cliente-sqs.js';
import {
  criarPublicadorOutbox,
  type PublicadorOutbox,
} from './outbox-publisher.js';
import {
  RepositorioOutbox,
  type ExecutorSqlOutbox,
} from './outbox-repository.js';
import { MetricasService } from '../observabilidade/metricas.service.js';

const INTERVALO_PUBLICACAO_MS = 5000;

@Injectable()
export class ServicoPublicacaoOutbox implements OnModuleDestroy {
  private readonly logger = new Logger(ServicoPublicacaoOutbox.name);
  private readonly clienteSqs = criarClienteSqs();
  private readonly repositorio = new RepositorioOutbox();

  private publicador: PublicadorOutbox | null = null;
  private encerrando = false;
  private execucaoEmAndamento: Promise<void> | null = null;

  private readonly executor: ExecutorSqlOutbox = {
    unsafe: async <T = Record<string, unknown>>(
      consulta: string,
      parametros?: unknown[],
    ): Promise<T[]> => {
      const parametrosOriginais = parametros ?? [];
      const parametrosFormatados: unknown[] = [];

      const consultaFormatada = consulta.replace(
        /\$(\d+)/g,
        (_marcador, indice: string) => {
          const posicao = Number(indice) - 1;

          if (
            !Number.isInteger(posicao) ||
            posicao < 0 ||
            posicao >= parametrosOriginais.length
          ) {
            throw new Error(
              `Placeholder SQL inválido ou sem parâmetro associado: $${indice}.`,
            );
          }

          parametrosFormatados.push(parametrosOriginais[posicao]);

          return '?';
        },
      );

      const resultado: unknown = await this.orm.em
        .getConnection()
        .execute(consultaFormatada, parametrosFormatados, 'all');

      if (Array.isArray(resultado)) {
        return resultado as T[];
      }

      const linhas = (resultado as { rows?: T[] } | null)?.rows;

      if (Array.isArray(linhas)) {
        return linhas;
      }

      throw new Error('O banco retornou um resultado SQL inválido.');
    },
  };

  constructor(
    private readonly orm: MikroORM,
    private readonly metricas: MetricasService,
  ) {}

  @Interval(INTERVALO_PUBLICACAO_MS)
  async publicarEventosPendentes(): Promise<void> {
    if (this.encerrando || this.execucaoEmAndamento) {
      return;
    }

    const execucao = this.executarPublicacao();
    this.execucaoEmAndamento = execucao;

    try {
      await execucao;
    } finally {
      if (this.execucaoEmAndamento === execucao) {
        this.execucaoEmAndamento = null;
      }
    }
  }

  private async executarPublicacao(): Promise<void> {
    try {
      if (!this.publicador) {
        this.publicador = await criarPublicadorOutbox(
          this.repositorio,
          this.clienteSqs,
        );

        this.logger.log('Publicador da Outbox inicializado.');
      }

      const resultado = await this.publicador.publicarPendentes(this.executor);

      for (const lag of resultado.lagsSegundosPublicados) {
        this.metricas.observarOutboxLag(lag);
      }

      if (resultado.reservados > 0) {
        this.logger.log(
          `Outbox: ${resultado.publicados} publicados, ` +
            `${resultado.falhas} falhas, ` +
            `${resultado.reservados} reservados.`,
        );
      }
    } catch (erro) {
      this.publicador = null;

      const detalhe =
        erro instanceof Error ? (erro.stack ?? erro.message) : String(erro);

      this.logger.error(
        'Falha ao publicar eventos pendentes da Outbox.',
        detalhe,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.encerrando = true;

    if (this.execucaoEmAndamento) {
      this.logger.log(
        'Aguardando a conclusão da publicação da Outbox antes de encerrar.',
      );

      await this.execucaoEmAndamento;
    }

    this.clienteSqs.destroy();
    this.logger.log('Cliente SQS da Outbox encerrado.');
  }
}