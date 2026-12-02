# Arquitetura

Documento de decisões do processador de apostas. Cada decisão tem o motivo e o custo, para que a escolha possa ser avaliada e questionada.

## 1. Visão geral

Serviço NestJS que recebe transações de apostas por HTTP e por fila SQS. Cada transação altera o saldo da carteira e gera um lançamento imutável no razão, tudo numa única transação SQL. Eventos de integração saem por uma tabela de outbox, somente após o commit.

Componentes:

- API HTTP (NestJS, Express)
- Consumidor SQS (mesmo caso de uso da API, com inbox)
- Publicador da outbox (múltiplos processos, com `SKIP LOCKED`)
- Worker de transações pendentes por referência
- PostgreSQL 16 como fonte da verdade
- MiniStack como emulador local do SQS

## 2. Stack e decisões de ambiente

- **Bun** como runtime, gerenciador de pacotes e test runner, exigido pelo desafio. Os testes usam `bun:test`.
- **NestJS 12** para módulos, injeção de dependências e rotas.
- **MikroORM 7** como ORM. Escolhido por Unit of Work, Identity Map e `transactional()` explícitos. O mapeamento das colunas `numeric` é lido como texto, para o valor nunca passar por `number`.
- **MiniStack** no lugar do LocalStack, porque o LocalStack passou a exigir plano pago para os serviços centrais.
- **Docker Compose** sobe Postgres e MiniStack com o mesmo comando em qualquer máquina.

## 3. Dinheiro

- Valor transportado como **texto decimal** (`"25.00"`), nunca como `number`.
- Biblioteca `decimal.js` com precisão de 40 dígitos, suficiente para qualquer operação entre valores de `numeric(19,2)`.
- A entrada aceita apenas valores sem sinal, com até 2 casas e até 17 dígitos inteiros. Notação científica, `NaN`, `Infinity` e vírgula decimal são rejeitados.
- Resultados negativos internos (por exemplo, uma subtração que cai abaixo de zero) são permitidos na classe, porque a regra de saldo fica na carteira. Só a entrada de contratos rejeita negativo.
- Zero é normalizado: nunca existe `-0.00`.
- No banco, o valor é `numeric(19,2)`. Não há `float` nem `double`.

## 4. Carteira e razão

- Uma carteira por jogador e moeda. Garantido por `UNIQUE (player_id, currency)`.
- A carteira **não acessa o banco**. O método `debitar` ou `creditar` devolve o lançamento, e a camada de persistência grava saldo, razão e transação juntos.
- `versao` começa em 1 e só incrementa quando o saldo muda.
- O lançamento só existe se `saldo anterior ± valor = saldo posterior`. A conferência é feita na classe e também pela constraint `ledger_arithmetic` no banco.
- O razão (`wallet_ledger_entries`) é imutável: uma trigger bloqueia `UPDATE` e `DELETE`.

## 5. Máquina de estados da transação

Estados: `PENDING`, `PENDING_REFERENCE`, `PROCESSED`, `REJECTED` e `FAILED`.

| De | Para |
|---|---|
| `PENDING` | `PROCESSED`, `REJECTED`, `PENDING_REFERENCE`, `FAILED` |
| `PENDING_REFERENCE` | `PROCESSED`, `REJECTED`, `FAILED` |
| `PROCESSED`, `REJECTED`, `FAILED` | nenhuma (estados finais) |

Qualquer transição fora dessa tabela lança `INVALID_STATE_TRANSITION`. No banco, uma trigger impede a alteração de transações finais.

## 6. Garantias no schema

Estas regras estão no banco, não só no código:

- `UNIQUE (player_id, currency)` na carteira
- `CHECK (balance >= 0)` na carteira
- `UNIQUE (idempotency_key)` e `UNIQUE (provider_id, external_transaction_id)`
- `CHECK` que exige referência em `REFUND` e `ROLLBACK`
- `CHECK` de status e tipo, com a lista exata de valores do contrato
- Índice único parcial: uma reversão por transação processada
- Trigger que bloqueia alteração de transação finalizada
- Trigger que bloqueia `UPDATE` e `DELETE` no razão
- `CHECK` da aritmética do lançamento
- Chave primária `(consumer_name, message_id)` na inbox

Os testes de integração tentam violar cada uma delas e esperam erro do Postgres.

## 7. Interpretações adotadas

Pontos em que o README deixa margem:

- **Uma reversão por transação.** A regra 4 pode ser lida como "um REFUND e um ROLLBACK por aposta", o que creditaria duas vezes. Adotamos uma única reversão por referência, garantida pelo índice parcial no banco. Implementado no schema; a lógica do caso de uso ainda será escrita no Dia 2.
- **OPENING é interno.** Não entra pela fábrica de `TransacaoAposta`. Implementado no domínio.
- **Carteira inexistente retorna 404 sem persistir nada.** Planejado para a API. Ainda não implementado.
- **Referência ausente vira PENDING_REFERENCE.** O estado existe no domínio e no banco. O worker que reprocessa ainda não existe.

## 8. Idempotência e concorrência (a implementar)

Planejado para o Dia 2:

- Idempotência persistente: `INSERT ... ON CONFLICT`, comparando o hash do payload. Mesma chave com payload igual é replay; com payload diferente, conflito (409).
- Hash SHA-256 do JSON canônico, com chaves ordenadas, dos campos de negócio.
- Lock por carteira com `SELECT ... FOR UPDATE`. Nunca um lock global.
- Ordem fixa de travamento (inbox, carteira, transação) para evitar deadlock.
- Replay devolve o saldo observado no momento original, guardado em `observed_balance`.
- Rejeição de negócio é **persistida**, não lança exceção que desfaz a transação.

## 9. Mensageria (a implementar)

- Inbox por `(consumidor, messageId)`: a mensagem é processada uma vez, mesmo entregue duas vezes.
- Ack da mensagem SQS só depois do commit.
- Erro de negócio: ack. Erro transitório: nova tentativa com backoff. Erro permanente ou excesso de tentativas: DLQ.
- Outbox com `FOR UPDATE SKIP LOCKED`, para vários publicadores sem duplicar trabalho.
- Duplicata na publicação é aceita: o evento tem `eventId`, e o consumidor deduplica.

## 10. Testes

- **Unitários** (`bun run test:unit`): regras de dinheiro, carteira, lançamento e máquina de estados. Sem banco e sem mock de infraestrutura.
- **Integração** (`bun run test:integration`): constraints do Postgres e envio e recebimento no SQS real (MiniStack). Nenhum mock de banco ou de fila, como exige o desafio.

## 11. Limitações conhecidas

- Os testes de integração usam o banco de desenvolvimento e apagam as tabelas antes de cada teste. Planejado: banco separado para testes.
- Autenticação não implementada, conforme a priorização do desafio (peso zero). O AuthGuard está registrado globalmente via APP_GUARD, mas retorna true temporariamente e não valida tokens nem protege rotas. A interface ProvedorIdentidadePort define o ponto de extensão para integrar futuramente um provedor de identidade externo, por exemplo, com validação de JWT via JWKS. Nesta entrega, todos os endpoints permanecem acessíveis sem autenticação.
- Sem teste de carga ainda.


## 12. Persistência da infraestrutura local

O ambiente local utiliza Docker Compose para executar PostgreSQL 16 e MiniStack.

- PostgreSQL utiliza o volume nomeado `postgres_data`, montado em `/var/lib/postgresql/data`.
- MiniStack utiliza o volume nomeado `ministack_state`, montado em `/tmp/ministack-state`.
- A persistência do MiniStack é habilitada por `PERSIST_STATE=1`, com o diretório definido por `STATE_DIR=/tmp/ministack-state`.
- O serviço MiniStack utiliza `restart: unless-stopped`.

**Validação realizada:** as três filas (`wager-transactions.fifo`, `wager-transactions-dlq.fifo` e `wager-events.fifo`) foram criadas, o MiniStack foi parado normalmente e iniciado novamente. As três filas foram restauradas sem executar novamente o script de criação.

O endpoint `/health/ready` retornou HTTP 200 após a recuperação, com PostgreSQL e SQS saudáveis.

**Limitação:** ainda não foram validados cenários de encerramento abrupto, falha de energia ou corrupção dos arquivos de estado.
