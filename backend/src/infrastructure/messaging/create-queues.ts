import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';

const client = new SQSClient({
  endpoint: process.env.AWS_ENDPOINT ?? 'http://localhost:4566',
  region: process.env.AWS_REGION ?? 'us-east-1',
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
  },
});

// Cria a fila se não existir. Chamar de novo com os mesmos atributos não causa erro.
async function criarFila(nome: string, atributos: Record<string, string> = {}): Promise<string> {
  const resposta = await client.send(
    new CreateQueueCommand({
      QueueName: nome,
      Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'false', ...atributos },
    }),
  );
  return resposta.QueueUrl!;
}

// DLQ primeiro, porque a fila principal precisa do ARN dela.
const dlqUrl = await criarFila('wager-transactions-dlq.fifo');
const dlqAttrs = await client.send(
  new GetQueueAttributesCommand({ QueueUrl: dlqUrl, AttributeNames: ['QueueArn'] }),
);
const dlqArn = dlqAttrs.Attributes!.QueueArn!;

const transacoesUrl = await criarFila('wager-transactions.fifo', {
  VisibilityTimeout: '30',
  RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: '5' }),
});

const eventosUrl = await criarFila('wager-events.fifo');

console.log('Filas prontas:');
console.log('  transações:', transacoesUrl);
console.log('  DLQ:       ', dlqUrl);
console.log('  eventos:   ', eventosUrl);