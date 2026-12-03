import { SQSClient } from '@aws-sdk/client-sqs';

// Centraliza a configuração do cliente SQS utilizado pela aplicação,
// pelos consumidores, pela publicação da Outbox e pelas verificações de saúde.
export function criarClienteSqs(): SQSClient {
  return new SQSClient({
    endpoint: process.env.AWS_ENDPOINT ?? 'http://localhost:4566',
    region: process.env.AWS_REGION ?? 'us-east-1',
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
    },
  });
}
