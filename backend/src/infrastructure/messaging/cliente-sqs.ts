import { SQSClient } from '@aws-sdk/client-sqs';

// Mesmas variáveis usadas pelo create-queues.ts e pelos testes de SQS.
// Quando o caso de uso e os consumidores estiverem prontos, o código pode
// migrar para esta fábrica.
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