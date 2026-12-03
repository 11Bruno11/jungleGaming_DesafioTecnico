import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  SetQueueAttributesCommand,
} from '@aws-sdk/client-sqs';

import { criarClienteSqs } from './cliente-sqs.js';

const client = criarClienteSqs();

async function criarFila(
  nome: string,
  atributos: Record<string, string> = {},
): Promise<string> {
  const resposta = await client.send(
    new CreateQueueCommand({
      QueueName: nome,
      Attributes: {
        FifoQueue: 'true',
        ContentBasedDeduplication: 'false',
        ...atributos,
      },
    }),
  );

  if (!resposta.QueueUrl) {
    throw new Error(`Não foi possível criar ou localizar a fila ${nome}.`);
  }

  return resposta.QueueUrl;
}

try {
  const dlqUrl = await criarFila('wager-transactions-dlq.fifo');

  const dlqAttrs = await client.send(
    new GetQueueAttributesCommand({
      QueueUrl: dlqUrl,
      AttributeNames: ['QueueArn'],
    }),
  );

  const dlqArn = dlqAttrs.Attributes?.QueueArn;

  if (!dlqArn) {
    throw new Error('Não foi possível obter o ARN da DLQ.');
  }

  const transacoesUrl = await criarFila(
    'wager-transactions.fifo',
  );

  await client.send(
    new SetQueueAttributesCommand({
      QueueUrl: transacoesUrl,
      Attributes: {
        VisibilityTimeout: '120',
        RedrivePolicy: JSON.stringify({
          deadLetterTargetArn: dlqArn,
          maxReceiveCount: '5',
        }),
      },
    }),
  );

  const eventosUrl = await criarFila('wager-events.fifo');

  console.log('Filas prontas:');
  console.log('  transações:', transacoesUrl);
  console.log('  DLQ:       ', dlqUrl);
  console.log('  eventos:   ', eventosUrl);
  console.log('  visibilidade das transações: 120 segundos');
  console.log('  tentativas máximas: 5');
} finally {
  client.destroy();
}
