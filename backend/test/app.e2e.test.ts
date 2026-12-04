import {
  afterAll,
  beforeAll,
  describe,
  expect,
  test,
} from 'bun:test';
import {
  ConflictException,
  Controller,
  Get,
  ValidationPipe,
  type INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppController } from '../src/app.controller.js';
import { AppService } from '../src/app.service.js';
import { SaudeController } from '../src/interfaces/saude/saude.controller.js';
import { VerificadorSaudeService } from '../src/infrastructure/saude/verificador-saude.service.js';
import { MetricasController } from '../src/infrastructure/observabilidade/metricas.controller.js';
import { MetricasService } from '../src/infrastructure/observabilidade/metricas.service.js';
import { FiltroFalhasTransitorias } from '../src/interfaces/http/filtro-falhas-transitorias.filter.js';
import type { ResultadoSaude } from '../src/infrastructure/saude/verificador-saude.service.js';

@Controller('_test/falhas')
class ControladorFalhasTeste {
  @Get('postgres')
  falhaPostgres() {
    throw Object.assign(new Error('Conexão perdida.'), {
      code: '08006',
    });
  }

  @Get('rede')
  falhaRedeEncapsulada() {
    const causa = Object.assign(new Error('Conexão interrompida.'), {
      code: 'ECONNRESET',
    });

    throw new Error('Falha no driver.', { cause: causa });
  }

  @Get('conflito')
  conflito() {
    throw new ConflictException({
      code: 'TEST_CONFLICT',
      message: 'Conflito de teste.',
    });
  }

  @Get('inesperada')
  falhaInesperada() {
    throw new Error('Falha inesperada de teste.');
  }
}

describe('E2E da aplicação HTTP', () => {
  let aplicacao: INestApplication | undefined;

  let resultadoProntidao: ResultadoSaude = {
    status: 'ok',
    verificacoes: {
      banco: 'ok',
      sqs: 'ok',
    },
  };

  const obterServidor = () => {
    if (!aplicacao) {
      throw new Error('A aplicação de teste não foi inicializada.');
    }

    return aplicacao.getHttpServer();
  };

  beforeAll(async () => {
    const modulo = await Test.createTestingModule({
      controllers: [
        AppController,
        SaudeController,
        MetricasController,
        ControladorFalhasTeste,
      ],
      providers: [
        AppService,
        MetricasService,
        {
          provide: VerificadorSaudeService,
          useValue: {
            verificarProntidao: () => Promise.resolve(resultadoProntidao),
          },
        },

      ],
    }).compile();

    aplicacao = modulo.createNestApplication();

    aplicacao.useGlobalFilters(
      new FiltroFalhasTransitorias(aplicacao.getHttpAdapter()),
    );

    aplicacao.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );

    await aplicacao.init();
  });

  afterAll(async () => {
    await aplicacao?.close();
  });

  test('GET / retorna a resposta do controller principal', async () => {
    await request(obterServidor())
        .get('/')
        .expect(200)
        .expect('Hello World!');
  }, 15_000);

  test('GET /health/live confirma que a aplicação está ativa', async () => {
    await request(obterServidor())
      .get('/health/live')
      .expect(200)
      .expect({ status: 'ok' });
  });

  test('GET /health/ready retorna sucesso quando as dependências estão disponíveis', async () => {
    resultadoProntidao = {
      status: 'ok',
      verificacoes: {
        banco: 'ok',
        sqs: 'ok',
      },
    };

    await request(obterServidor())
      .get('/health/ready')
      .expect(200)
      .expect({
        status: 'ok',
        verificacoes: {
          banco: 'ok',
          sqs: 'ok',
        },
      });
  });

  test('GET /health/ready retorna 503 quando uma dependência falha', async () => {
    resultadoProntidao = {
      status: 'erro',
      verificacoes: {
        banco: 'ok',
        sqs: 'erro',
      },
    };

    await request(obterServidor())
      .get('/health/ready')
      .expect(503)
      .expect((resposta) => {
        expect(resposta.body.status).toBe('erro');
        expect(resposta.body.verificacoes).toEqual({
          banco: 'ok',
          sqs: 'erro',
        });
      });
  });

  test('GET /metrics disponibiliza métricas no formato Prometheus', async () => {
    await request(obterServidor())
      .get('/metrics')
      .expect(200)
      .expect('Content-Type', /text\/plain/)
      .expect((resposta) => {
        expect(resposta.text).toContain('wager_transactions_total');
        expect(resposta.text).toContain('outbox_lag_seconds');
      });
  });

  test('falha transitória do PostgreSQL retorna 503 e Retry-After', async () => {
    await request(obterServidor())
      .get('/_test/falhas/postgres')
      .expect(503)
      .expect('Retry-After', '3')
      .expect({
        statusCode: 503,
        code: 'TRANSIENT_DEPENDENCY_FAILURE',
        message: 'Serviço temporariamente indisponível. Tente novamente.',
      });
  });

  test('falha de rede encapsulada retorna 503', async () => {
    await request(obterServidor())
      .get('/_test/falhas/rede')
      .expect(503)
      .expect('Retry-After', '3');
  });

  test('conflito HTTP mantém o status 409', async () => {
    await request(obterServidor())
      .get('/_test/falhas/conflito')
      .expect(409)
      .expect({
        code: 'TEST_CONFLICT',
        message: 'Conflito de teste.',
      });
  });

  test('erro inesperado continua retornando HTTP 500', async () => {
    await request(obterServidor())
      .get('/_test/falhas/inesperada')
      .expect(500);
  });
});
