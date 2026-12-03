import { describe, expect, test } from 'bun:test';
import { Logger } from '@nestjs/common';

import { ServicoConsumidorSqs } from '../../src/infrastructure/messaging/servico-consumidor-sqs.js';

interface ServicoSobTeste {
  logger: Logger;
  encerrando: boolean;
  consumoEmAndamento: Promise<void> | null;
  cliente: { destroy: () => void };
  consumirMensagens(): Promise<void>;
  onModuleDestroy(): Promise<void>;
}

function criarServicoSobTeste(): ServicoSobTeste {
  const servico = Object.create(
    ServicoConsumidorSqs.prototype,
  ) as ServicoSobTeste;

  servico.logger = new Logger(ServicoConsumidorSqs.name);

  return servico;
}

describe('encerramento do consumidor SQS', () => {
  test('aguarda o consumo em andamento antes de destruir o cliente SQS', async () => {
    const servico = criarServicoSobTeste();

    let concluirConsumo!: () => void;
    let clienteDestruido = false;

    const consumo = new Promise<void>((resolve) => {
      concluirConsumo = resolve;
    });

    servico.encerrando = false;
    servico.consumoEmAndamento = consumo;
    servico.cliente = {
      destroy: () => {
        clienteDestruido = true;
      },
    };

    const encerramento = servico.onModuleDestroy();

    expect(servico.encerrando).toBe(true);
    expect(clienteDestruido).toBe(false);

    concluirConsumo();
    await encerramento;

    expect(clienteDestruido).toBe(true);
  });

  test('não inicia um novo ciclo de consumo depois que o encerramento começa', async () => {
    const servico = criarServicoSobTeste();

    servico.encerrando = true;
    servico.consumoEmAndamento = null;

    await servico.consumirMensagens();

    expect(servico.consumoEmAndamento).toBeNull();
  });

  test('não inicia outro ciclo enquanto já existe um consumo em andamento', async () => {
    const servico = criarServicoSobTeste();
    const consumoEmAndamento = Promise.resolve();

    servico.encerrando = false;
    servico.consumoEmAndamento = consumoEmAndamento;

    await servico.consumirMensagens();

    expect(servico.consumoEmAndamento).toBe(consumoEmAndamento);
  });
});