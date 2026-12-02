import { describe, expect, test } from 'bun:test';
import { Logger } from '@nestjs/common';

import { ServicoPublicacaoOutbox } from '../../src/infrastructure/messaging/servico-publicacao-outbox.js';

interface ServicoSobTeste {
  logger: Logger;
  encerrando: boolean;
  execucaoEmAndamento: Promise<void> | null;
  clienteSqs: { destroy: () => void };
  publicarEventosPendentes(): Promise<void>;
  onModuleDestroy(): Promise<void>;
}

function criarServicoSobTeste(): ServicoSobTeste {
  const servico = Object.create(
    ServicoPublicacaoOutbox.prototype,
  ) as ServicoSobTeste;

  servico.logger = new Logger(ServicoPublicacaoOutbox.name);

  return servico;
}

describe('encerramento do serviço de publicação da Outbox', () => {
  test('aguarda a publicação em andamento antes de destruir o cliente SQS', async () => {
    const servico = criarServicoSobTeste();

    let concluirPublicacao!: () => void;
    let clienteDestruido = false;

    const publicacao = new Promise<void>((resolve) => {
      concluirPublicacao = resolve;
    });

    servico.encerrando = false;
    servico.execucaoEmAndamento = publicacao;
    servico.clienteSqs = {
      destroy: () => {
        clienteDestruido = true;
      },
    };

    const encerramento = servico.onModuleDestroy();

    expect(servico.encerrando).toBe(true);
    expect(clienteDestruido).toBe(false);

    concluirPublicacao();
    await encerramento;

    expect(clienteDestruido).toBe(true);
  });

  test('não inicia uma nova publicação depois que o encerramento começa', async () => {
    const servico = criarServicoSobTeste();

    servico.encerrando = true;
    servico.execucaoEmAndamento = null;

    await servico.publicarEventosPendentes();

    expect(servico.execucaoEmAndamento).toBeNull();
  });
});
