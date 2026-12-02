import {
  ArgumentsHost,
  Catch,
  Logger,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { HttpServer } from '@nestjs/common';

const CODIGOS_POSTGRES_TRANSITORIOS = new Set([
  '40001',
  '40P01',
  '55P03',
  '57P01',
  '57P02',
  '57P03',
  '53300',
]);

const CODIGOS_REDE_TRANSITORIOS = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'EAI_AGAIN',
]);

@Catch()
export class FiltroFalhasTransitorias extends BaseExceptionFilter {
  private readonly adaptadorHttp: HttpServer;
  private readonly logger = new Logger(FiltroFalhasTransitorias.name);

  constructor(adaptadorHttp: HttpServer) {
    super(adaptadorHttp);
    this.adaptadorHttp = adaptadorHttp;
  }

  catch(erro: unknown, host: ArgumentsHost): void {
    const codigo = this.obterCodigoTransitorio(erro);

    if (!codigo) {
      super.catch(erro, host);
      return;
    }

    this.logger.warn(
      `Falha transitória de infraestrutura identificada: ${codigo}`,
    );

    const resposta = host.switchToHttp().getResponse();

    resposta.setHeader('Retry-After', '3');

    this.adaptadorHttp.reply(
      resposta,
      {
        statusCode: 503,
        code: 'TRANSIENT_DEPENDENCY_FAILURE',
        message: 'Serviço temporariamente indisponível. Tente novamente.',
      },
      503,
    );
  }

  private obterCodigoTransitorio(erro: unknown): string | undefined {
    let atual: unknown = erro;
    const visitados = new Set<object>();

    for (let profundidade = 0; profundidade < 5; profundidade++) {
      if (!atual || typeof atual !== 'object' || visitados.has(atual)) {
        break;
      }

      visitados.add(atual);

      const registro = atual as Record<string, unknown>;
      const codigo = registro.code;

      if (
        typeof codigo === 'string' &&
        (
          codigo.startsWith('08') ||
          CODIGOS_POSTGRES_TRANSITORIOS.has(codigo) ||
          CODIGOS_REDE_TRANSITORIOS.has(codigo)
        )
      ) {
        return codigo;
      }

      atual =
        registro.cause ??
        registro.driverException ??
        registro.originalError;
    }

    return undefined;
  }
}

