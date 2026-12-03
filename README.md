# Processador Distribuído de Apostas

Backend em NestJS para processamento distribuído de transações de apostas, com controle financeiro transacional, razão imutável, idempotência persistente e mensageria SQS.

O projeto foi desenvolvido como solução para o desafio técnico **Distributed Wagering Processor**.

As decisões de arquitetura, garantias de consistência e limitações conhecidas estão documentadas em [ARCHITECTURE.md](ARCHITECTURE.md).

## Tecnologias

- **Bun 1.x** — runtime, gerenciamento de dependências e testes.
- **TypeScript** — tipagem estrita.
- **NestJS 12** — estrutura da aplicação e API HTTP.
- **PostgreSQL 16** — persistência transacional e fonte da verdade.
- **MikroORM 7** — acesso ao banco e migrações.
- **MiniStack** — emulador local do Amazon SQS.
- **Docker Compose** — inicialização da infraestrutura e da aplicação.
- **decimal.js** — operações financeiras com precisão decimal.

## Pré-requisitos

- Windows 10/11, Linux ou macOS.
- Docker Desktop ou Docker Engine com Docker Compose.
- Bun 1.x (necessário para execução local e testes).
- Git.

## Como executar

Os comandos abaixo consideram o PowerShell no Windows.

Existem duas formas de executar o projeto: pelo Docker Compose, que inicia todo o ambiente, ou diretamente com Bun, indicado para desenvolvimento e depuração.

### 1. Execução completa com Docker Compose

Na raiz do repositório, execute:

```powershell
docker compose up --build -d
```

O Docker Compose inicia os seguintes serviços:

- PostgreSQL 16 na porta `5432`.
- MiniStack na porta `4566`.
- API NestJS na porta `3000`.

O container da aplicação realiza automaticamente as seguintes etapas:

1. Aguarda o PostgreSQL ficar saudável.
2. Tenta aplicar as migrations do banco de dados.
3. Aguarda a disponibilidade do MiniStack por meio de tentativas de criação das filas.
4. Cria e configura as filas SQS e a DLQ.
5. Inicia a API NestJS em modo de produção.

A API ficará disponível em:

`http://localhost:3000`

Para acompanhar os logs da aplicação:

```powershell
docker compose logs -f app
```

Para consultar o estado dos serviços:

```powershell
docker compose ps
```

Para acompanhar os logs de todos os serviços:

```powershell
docker compose logs -f
```

Para reconstruir a imagem e reiniciar os serviços:

```powershell
docker compose up --build -d
```

Para encerrar os serviços:

```powershell
docker compose down
```

Os volumes do PostgreSQL e do MiniStack são persistentes. Para remover também os dados armazenados nesses volumes:

```powershell
docker compose down -v
```

**Atenção:** o comando `docker compose down -v` remove os volumes e apaga os dados persistidos do ambiente local.

### 2. Execução local com Bun

Essa opção permite executar a API diretamente no ambiente de desenvolvimento, mantendo PostgreSQL e MiniStack em containers.

#### 2.1. Iniciar a infraestrutura

Na raiz do repositório:

```powershell
docker compose up -d postgres ministack
```

O Compose inicia:

- PostgreSQL 16 na porta `5432`.
- MiniStack na porta `4566`.

#### 2.2. Instalar as dependências

```powershell
Set-Location .\backend
bun install
```

#### 2.3. Configurar as variáveis de ambiente

Crie o arquivo `.env` somente se ele ainda não existir:

```powershell
if (-not (Test-Path .env)) {
    Copy-Item .env.example .env
}
```

Confira as configurações antes de iniciar a aplicação.

#### Banco de dados

As variáveis de conexão com o PostgreSQL devem corresponder à configuração da infraestrutura local:

- `DATABASE_HOST=localhost`
- `DATABASE_PORT=5432`
- `DATABASE_USER=app`
- `DATABASE_PASSWORD=local_dev_only`
- `DATABASE_NAME=app_db`

A variável `DATABASE_URL_TEST` deve apontar para o banco exclusivo de testes, `app_test`.

#### Cliente SQS

O cliente SQS utiliza as seguintes variáveis:

| Variável | Finalidade |
|---|---|
| `AWS_ENDPOINT` | Endpoint do serviço SQS. No ambiente local, utiliza o MiniStack. |
| `AWS_REGION` | Região AWS utilizada pelo cliente. |
| `AWS_ACCESS_KEY_ID` | Identificador da credencial de acesso. |
| `AWS_SECRET_ACCESS_KEY` | Chave secreta da credencial de acesso. |

#### Filas e consumo de mensagens

| Variável | Obrigatória | Padrão | Finalidade |
|---|---|---|---|
| `AWS_TRANSACTIONS_QUEUE_URL` | Não | Descoberta automática | URL da fila `wager-transactions.fifo`, utilizada pelo consumidor de transações. |
| `AWS_EVENTS_QUEUE_URL` | Não | Descoberta automática | URL da fila `wager-events.fifo`, utilizada pela publicação de eventos da Outbox. |
| `SQS_WAIT_TIME_SECONDS` | Não | `5` | Tempo de espera da recepção de mensagens, em segundos. |
| `SQS_VISIBILITY_TIMEOUT_SECONDS` | Não | `120` | Tempo de invisibilidade da mensagem após sua recepção, em segundos. |

As variáveis `AWS_TRANSACTIONS_QUEUE_URL` e `AWS_EVENTS_QUEUE_URL` são opcionais. Quando não são informadas, a aplicação consulta o SQS para resolver as URLs pelos nomes das filas.

Isso permite utilizar a configuração local sem precisar informar manualmente as URLs, desde que as filas tenham sido criadas.

#### 2.4. Aplicar as migrações

Execute dentro de `backend`:

```powershell
bun run migration:up
```

#### 2.5. Criar as filas SQS

```powershell
bun run infra:filas
```

São criadas as filas:

- `wager-transactions.fifo`
- `wager-transactions-dlq.fifo`
- `wager-events.fifo`

A fila principal possui política de redirecionamento para a DLQ após o limite configurado de tentativas.

#### 2.6. Iniciar a aplicação

```powershell
bun run start:dev
```

A API ficará disponível em:

`http://localhost:3000`

## Endpoints disponíveis

| Método | Endpoint | Finalidade |
|---|---|---|
| POST | `/wallets` | Criar carteira |
| GET | `/wallets/:walletId` | Consultar carteira |
| GET | `/wallets/:walletId/ledger` | Consultar lançamentos do razão |
| POST | `/wallets/:walletId/reconciliation` | Reconciliar saldo e razão |
| POST | `/wagering/transactions` | Processar transação de aposta |
| GET | `/wagering/transactions/:transactionId` | Consultar transação pelo identificador interno |
| GET | `/providers/:providerId/wagering/transactions/:externalTransactionId` | Consultar transação pelo identificador externo |
| GET | `/health/live` | Verificar disponibilidade do processo |
| GET | `/health/ready` | Verificar prontidão do serviço |
| GET | `/metrics` | Consultar métricas Prometheus |

A criação e o processamento de transações seguem as validações e regras de negócio descritas em [ARCHITECTURE.md](ARCHITECTURE.md).

## Testes

Execute os comandos dentro de `backend`.

### Testes unitários

```powershell
bun run test:unit
```

Testam regras de domínio, dinheiro, carteira, estados, eventos, métricas e componentes isolados.

### Testes E2E

```powershell
bun run test:e2e
```

Validam a inicialização HTTP e os endpoints de raiz, saúde e métricas.

### Testes de integração

Os testes de integração utilizam PostgreSQL e MiniStack. É necessário iniciar a infraestrutura e configurar `DATABASE_URL_TEST` no `.env`.

O banco de testes utilizado é `app_test`. Caso ainda não exista, crie-o a partir da raiz do repositório:

```powershell
docker compose exec postgres createdb -U app app_test
```

Execute os arquivos de integração **um por vez**, aguardando cada execução terminar antes de iniciar a próxima. Alguns testes limpam tabelas compartilhadas do banco de testes.

```powershell
bun test .\test\integration\constraints.test.ts
bun test .\test\integration\outbox.test.ts
bun test .\test\integration\servico-financeiro.test.ts
bun test .\test\integration\sqs.test.ts
```

Os testes validam constraints do PostgreSQL, atomicidade financeira, idempotência, concorrência, reversões, Inbox, Outbox, recuperação de referências e integração com SQS.

**Importante:** os testes de integração verificam o nome do banco de dados antes de executar operações de limpeza. Não configure `DATABASE_URL_TEST` para apontar para o banco de desenvolvimento.

## Qualidade e compilação

```powershell
bun run lint
bun run build
```

O lint pode apresentar avisos `typescript(await-thenable)` em expectativas assíncronas dos testes de integração. Esses avisos não representam erros de compilação e devem ser distinguidos de falhas reais.

## Funcionalidades implementadas

- Valores monetários representados como texto decimal, sem uso de ponto flutuante para operações financeiras.
- Carteiras por jogador e moeda, com controle de saldo e versão.
- Razão financeiro imutável, com lançamentos de crédito e débito.
- Máquina de estados das transações.
- Idempotência persistente por chave e validação do conteúdo da requisição.
- Controle de concorrência por carteira no PostgreSQL.
- Processamento de BET, WIN, LOSS, REFUND e ROLLBACK.
- Tratamento de referências ainda não disponíveis e reprocessamento automático.
- Inbox para deduplicação persistente de mensagens.
- Outbox transacional com reserva concorrente e publicação SQS.
- Consumidor SQS com confirmação após processamento.
- DLQ configurada para mensagens que excedem o limite de tentativas.
- Endpoints de saúde e métricas Prometheus.
- Reconciliação entre saldo da carteira e lançamentos do razão.
- Encerramento gracioso dos serviços de consumo e publicação.

## Estrutura do projeto

```text
projeto_JungleGaming/
├── backend/
│   ├── src/
│   │   ├── application/       # Casos de uso financeiros
│   │   ├── domain/            # Entidades, regras e eventos de domínio
│   │   ├── infrastructure/    # Banco, SQS, métricas e saúde
│   │   ├── interfaces/        # Controllers e interfaces HTTP
│   │   └── migrations/        # Migrações versionadas
│   ├── test/
│   │   ├── unit/
│   │   ├── integration/
│   │   └── app.e2e.test.ts
│   ├── Dockerfile
│   ├── docker-entrypoint.sh
│   └── .dockerignore
├── infrastructure/
├── docker-compose.yml
├── README.md
└── ARCHITECTURE.md
```

## Validação manual

Validação manual HTTP realizada em 02/12/2026:

- Criação de carteira com saldo inicial de R$ 100,00: HTTP 201.
- Processamento de aposta BET de R$ 20,00: HTTP 201, status PROCESSED.
- Repetição da mesma requisição com a mesma chave de idempotência: HTTP 200, mesma transação e sem novo débito.
- Consulta da carteira: saldo persistido de R$ 80,00 e versão 2.
- Consulta do ledger: um crédito inicial de R$ 100,00 e um débito de R$ 20,00.
- Consulta da transação: status PROCESSED e saldo observado de R$ 80,00.

## Decisões de arquitetura

Consulte [ARCHITECTURE.md](ARCHITECTURE.md) para entender as decisões de consistência financeira, concorrência, idempotência, reversões, Inbox, Outbox e recuperação de falhas.