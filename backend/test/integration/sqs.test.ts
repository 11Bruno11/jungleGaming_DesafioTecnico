import { describe, expect, test } from 'bun:test';
import {
  CreateQueueCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';

const client = new SQSClient({
  endpoint: process.env.AWS_ENDPOINT ?? 'http://localhost:4566',
  region: process.env.AWS_REGION ?? 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
});

describe('SQS (MiniStack)', () => {
  test('envia e recebe mensagem na fila FIFO de transações', async () => {
    const { QueueUrl } = await client.send(
      new CreateQueueCommand({
        QueueName: 'wager-transactions-test.fifo',
        Attributes: {
          FifoQueue: 'true',
          ContentBasedDeduplication: 'false',
        },
      }),
    );
    const corpo = JSON.stringify({ messageId: `teste-${Date.now()}`, type: 'SmokeTest' });

    await client.send(
      new SendMessageCommand({
        QueueUrl,
        MessageBody: corpo,
        MessageGroupId: 'smoke',
        MessageDeduplicationId: `smoke-${Date.now()}`,
      }),
    );

    const { Messages = [] } = await client.send(
      new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 2 }),
    );
    const recebida = Messages.find((m) => m.Body === corpo);
    expect(recebida).toBeDefined();

    await client.send(
      new DeleteMessageCommand({ QueueUrl, ReceiptHandle: recebida!.ReceiptHandle! }),
    );
  });
});