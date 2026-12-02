import { describe, expect, test } from 'bun:test';
import * as client from '@prometheus-io/client';

describe('smoke do @prometheus-io/client', () => {
  test('cria um counter, incrementa e aparece no registro', async () => {
    const contador = new client.Counter({
      name: 'smoke_total',
      help: 'teste de fumaça',
      labelNames: ['status'],
    });

    contador.inc({ status: 'ok' });

    const texto = await client.register.metrics();
    expect(texto).toContain('smoke_total');

    client.register.clear();
  });
});