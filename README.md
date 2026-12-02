# Processador Distribuído de Apostas

Backend em NestJS para processar transações de apostas com saldo, razão imutável, idempotência e mensageria por SQS. As decisões de projeto estão em [ARCHITECTURE.md](ARCHITECTURE.md).

## Pré-requisitos

- Windows 10/11 ou Linux/macOS
- [Docker Desktop](https://www.docker.com/products/docker-desktop/) em execução
- [Bun](https://bun.sh) 1.x
- Git

## Como rodar

Na raiz do repositório:

```bash
# 1. Sobe PostgreSQL 16 e MiniStack (SQS local)
docker compose up -d

# 2. Entra no backend e instala as dependências
cd backend
bun install

# 3. Cria o arquivo de variáveis (só se ainda não existir)
cp .env.example .env

# 4. Aplica as migrations
bunx mikro-orm migration:up --config ./src/mikro-orm.config.ts

# 5. Cria as filas SQS (FIFO e DLQ)
bun src/infrastructure/messaging/create-queues.ts

# 6. Sobe a aplicação
bun run start:dev
```

No Windows (PowerShell), troque `cp` por `Copy-Item`.

A aplicação sobe em `http://localhost:3000`.

## Testes

Dentro de `backend/`:

```bash
bun run test:unit          # regras de domínio, sem banco nem fila
bun run test:integration   # Postgres e SQS reais, sem mocks
```

Os testes de integração precisam dos containers do passo 1 em execução e das filas do passo 5.

## Verificação rápida

```bash
curl http://localhost:3000/database/health
```

Deve retornar `"status": "ok"` e os dados do banco.

## Estrutura

```
backend/
  src/
    domain/                 regras de negócio puras (Dinheiro, Carteira, LancamentoRazao, TransacaoAposta)
    infrastructure/         mensageria (SQS)
    migrations/             schema versionado e reversível
    database/               verificação de conexão
  test/
    unit/                   testes de domínio
    integration/            testes de banco e fila reais
```

## Estado atual

Pronto:
- Dinheiro sem `number`, com validação de entrada e aritmética exata
- Carteira com débito e crédito, versão e lançamento no razão
- Máquina de estados da transação
- Schema com constraints, unicidade, não-negatividade e razão imutável (testados contra o Postgres)
- Filas SQS FIFO e DLQ, com teste de envio e recebimento

Pendente:
- Caso de uso com lock por carteira e idempotência persistente
- Endpoints de transações e de carteira
- Consumidor SQS com inbox e DLQ
- Publicador da outbox
- Health `live` e `ready`
- Dockerfile e serviço da aplicação no `docker-compose.yml`

## Decisões

Consulte [ARCHITECTURE.md](ARCHITECTURE.md) para o motivo de cada escolha, inclusive as interpretações adotadas nas regras ambíguas.