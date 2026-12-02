import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppController } from '../src/app.controller.js';
import { AppService } from '../src/app.service.js';
import { SaudeController } from '../src/interfaces/saude/saude.controller.js';
import { VerificadorSaudeService } from '../src/infrastructure/saude/verificador-saude.service.js';
import { MetricasController } from '../src/infrastructure/observabilidade/metricas.controller.js';
import { MetricasService } from '../src/infrastructure/observabilidade/metricas.service.js';
import type { ResultadoSaude } from '../src/infrastructure/saude/verificador-saude.service.js';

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
      controllers: [AppController, SaudeController, MetricasController],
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
  });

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
});
