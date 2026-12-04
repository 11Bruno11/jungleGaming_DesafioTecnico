# Arquitetura — Processador Distribuído de Apostas

Documento de decisões técnicas do processador distribuído de apostas. O objetivo é explicar como o sistema protege a consistência financeira diante de concorrência, duplicidade de mensagens, falhas de infraestrutura e reinicializações.

## 1. Visão geral

O sistema recebe transações de apostas por HTTP e SQS. O processamento financeiro é centralizado no serviço de aplicação, compartilhado pelos dois canais.

Cada operação que altera o saldo é executada em uma transação SQL, mantendo carteira, transação, razão financeiro e evento de integração consistentes.

A publicação de eventos utiliza o padrão Outbox: o evento é persistido junto com a alteração financeira e publicado no SQS posteriormente.

### Componentes

- **API HTTP:** controllers NestJS para carteiras, transações, saúde e métricas.
- **Serviço financeiro:** concentra os casos de uso e as regras de persistência.
- **PostgreSQL 16:** fonte da verdade para saldos, transações, razão, Inbox e Outbox.
- **Consumidor SQS:** recebe mensagens e utiliza o mesmo serviço financeiro da API.
- **Inbox:** impede o reprocessamento de mensagens já confirmadas.
- **Outbox:** registra eventos na mesma transação da operação financeira.
- **Publicador da Outbox:** envia eventos ao SQS e controla reservas e tentativas.
- **Worker de referências:** reprocessa transações que aguardam uma referência ainda inexistente.
- **MiniStack:** emulador local do SQS.

## 2. Stack e decisões de ambiente

- **Bun 1.x:** runtime, gerenciador de pacotes e test runner.
- **TypeScript:** desenvolvimento com tipagem estrita.
- **NestJS 12:** módulos, injeção de dependências e endpoints HTTP.
- **MikroORM 7:** acesso ao PostgreSQL, transações e migrações versionadas.
- **PostgreSQL 16:** persistência relacional e controle transacional.
- **MiniStack:** emulador local do Amazon SQS.
- **Docker Compose:** orquestração do PostgreSQL, MiniStack e aplicação.
- **Docker:** empacotamento da aplicação NestJS.
- **decimal.js:** operações monetárias com precisão decimal.
- **Prometheus:** exposição de métricas da aplicação.

O Docker Compose inicia os três serviços principais:

1. PostgreSQL, com verificação de disponibilidade e volume persistente.
2. MiniStack, com estado persistente e suporte às filas SQS.
3. Aplicação NestJS, construída a partir do Dockerfile do backend.

A aplicação utiliza um script de inicialização que aguarda as dependências, executa as migrations, cria e configura as filas SQS e inicia a API.

O serviço da aplicação possui healthcheck baseado no endpoint `/health/ready` e política de reinicialização `unless-stopped`.

### 2.1 Topologia distribuída validada

Além da instância principal disponibilizada pelo Docker Compose, foram iniciados dois containers independentes utilizando a mesma imagem e configuração da aplicação:

| Instância | Porta HTTP no host | Porta interna |
|---|---:|---:|
| API 1 | 3000 | 3000 |
| API 2 | 3001 | 3000 |
| API 3 | 3002 | 3000 |

As três instâncias compartilham o PostgreSQL e o MiniStack, mas executam processos NestJS independentes, com seus próprios serviços, conexões e ciclos de publicação da Outbox.

As três instâncias foram verificadas individualmente pelo endpoint `/health/ready`, retornando HTTP 200 e indicando PostgreSQL e SQS saudáveis.

Essa topologia foi utilizada nos testes de concorrência HTTP distribuída descritos na seção 12.

## 3. Dinheiro e precisão financeira

Valores monetários são transportados como texto decimal, por exemplo, `"25.00"`.

Decisões:

- Não utilizar `number`, `float` ou `double` para cálculos financeiros.
- Utilizar `decimal.js` para operações aritméticas.
- Persistir valores em colunas `numeric(19,2)`.
- Aceitar somente valores não negativos na entrada dos contratos.
- Rejeitar notação científica, valores vazios, `NaN`, `Infinity`, vírgula decimal e mais de duas casas decimais.
- Normalizar valores para duas casas decimais.
- Não permitir que uma operação financeira gere saldo negativo.

A classe de dinheiro permite resultados intermediários negativos quando necessários à aritmética. A regra de saldo não negativo é protegida pela carteira, pelo serviço financeiro e por constraints no banco.

## 4. Carteira e razão financeiro

Uma carteira pertence a um jogador e a uma moeda.

A constraint `UNIQUE (player_id, currency)` impede a criação de carteiras duplicadas para a mesma combinação.

A carteira mantém:

- Identificador do jogador.
- Moeda.
- Saldo atual.
- Versão para controle de alterações.

A versão começa em 1 e é incrementada quando o saldo muda.

### Razão imutável

Toda alteração de saldo gera um lançamento no razão (`wallet_ledger_entries`).

Cada lançamento registra, entre outros dados:

- Carteira.
- Transação relacionada.
- Direção: crédito ou débito.
- Valor.
- Saldo anterior.
- Saldo posterior.

A consistência aritmética é garantida pela regra:

`saldo anterior + crédito - débito = saldo posterior`

O banco possui constraint para verificar a aritmética e trigger que impede `UPDATE` e `DELETE` dos lançamentos.

O saldo da carteira pode ser reconciliado com o histórico do razão. Divergências são registradas para observabilidade; a reconciliação não corrige o saldo silenciosamente.

## 5. Máquina de estados das transações

Estados utilizados:

- `PENDING`
- `PENDING_REFERENCE`
- `PROCESSED`
- `REJECTED`
- `FAILED`

Os estados `PROCESSED`, `REJECTED` e `FAILED` são terminais.

Transições permitidas:

| Estado atual | Próximos estados permitidos |
|---|---|
| `PENDING` | `PROCESSED`, `REJECTED`, `PENDING_REFERENCE`, `FAILED` |
| `PENDING_REFERENCE` | `PROCESSED`, `REJECTED`, `FAILED` |
| `PROCESSED` | Nenhum |
| `REJECTED` | Nenhum |
| `FAILED` | Nenhum |

Transições inválidas geram erro de domínio. O banco também impede alterações de transações que já chegaram a um estado terminal.

`OPENING` é uma operação interna utilizada na criação de carteira, não um tipo de transação recebido pela API de apostas.

## 6. Garantias no schema PostgreSQL

As regras críticas não dependem exclusivamente do código da aplicação.

O schema possui garantias como:

- Unicidade de carteira por jogador e moeda.
- Saldo da carteira não negativo.
- Unicidade da chave de idempotência.
- Unicidade de `(provider_id, external_transaction_id)`.
- Obrigatoriedade de referência para `REFUND` e `ROLLBACK`.
- Validação de status e tipo da transação.
- Índice único parcial para impedir mais de um lançamento por transação e carteira, conforme a regra definida no schema.
- Índice único parcial sobre `reference_transaction_id` para impedir mais de uma reversão processada (`REFUND` ou `ROLLBACK`) sobre a mesma transação de referência.
- Proteção contra alteração de transações finalizadas.
- Proteção contra alteração e exclusão de lançamentos do razão.
- Constraint de consistência aritmética dos lançamentos.
- Chave primária composta por `(consumer_name, message_id)` na Inbox.

As constraints e triggers são verificadas por testes de integração contra PostgreSQL.

## 7. Interpretações adotadas para as regras do desafio

### 7.1 Reversões

Uma transação de referência só pode receber uma reversão processada. A regra vale em conjunto para `REFUND` e `ROLLBACK`: não é permitido processar as duas operações contra a mesma referência, nem repetir qualquer uma delas.

O controle é implementado por um índice único parcial sobre `reference_transaction_id`, aplicado às transações dos tipos `REFUND` e `ROLLBACK` com status `PROCESSED`.

Um `ROLLBACK` pode referenciar uma transação `REFUND` já processada. Isso permite reverter o crédito realizado pelo reembolso sem criar uma segunda reversão diretamente sobre a aposta original.

Exemplo de cadeia válida:

`BET → REFUND → ROLLBACK(REFUND)`

A cadeia mantém uma única reversão processada para cada referência. A constraint no PostgreSQL protege a regra inclusive quando há concorrência entre instâncias.

### 7.2 Operação OPENING

A operação `OPENING` é interna à criação da carteira. Ela registra o crédito inicial no razão e não é recebida como uma aposta externa.

### 7.3 Carteira inexistente

A consulta de carteira inexistente retorna o erro HTTP correspondente a recurso não encontrado, sem criar registros implicitamente.

### 7.4 Referência ausente

Quando uma transação depende de uma referência que ainda não existe, ela pode ser persistida como `PENDING_REFERENCE`.

Um worker consulta periodicamente as transações pendentes e tenta processá-las novamente. O mecanismo possui controle de tentativas e prazo de expiração. Quando os limites são excedidos, a transação é finalizada como rejeitada, com código de falha.

## 8. Idempotência e concorrência

### 8.1 Idempotência persistente

A idempotência é controlada no PostgreSQL, não em memória.

A requisição de processamento utiliza uma chave de idempotência obrigatória e um hash do conteúdo de negócio.

Comportamento:

- Mesma chave e mesmo payload: replay da resposta original.
- Mesma chave e payload diferente: conflito.
- A resposta original preserva o saldo observado no momento do processamento, utilizando o campo persistido `observed_balance`.

O hash é calculado sobre a representação canônica do payload, evitando diferenças causadas apenas pela ordem das propriedades JSON.

### 8.2 Controle de concorrência

O processamento bloqueia a carteira envolvida com `SELECT ... FOR UPDATE`.

Isso serializa operações concorrentes sobre a mesma carteira, sem bloquear globalmente as demais carteiras.

Exemplo:

- Saldo inicial: R$ 100,00.
- Duas apostas simultâneas de R$ 80,00.
- Resultado esperado: uma aposta processada, uma rejeitada e saldo final de R$ 20,00.

O teste de integração valida esse cenário. O mesmo comportamento também foi comprovado por requisições HTTP concorrentes distribuídas entre duas instâncias reais da API.

Também são testadas várias requisições concorrentes com a mesma chave de idempotência, garantindo que o débito não seja duplicado.

### 8.3 Idempotência entre processos

A garantia de idempotência não depende de variáveis em memória ou de um mecanismo local de exclusão mútua.

As instâncias compartilham o PostgreSQL, que controla a unicidade e a persistência da operação. Assim, requisições recebidas por processos diferentes podem reconhecer a mesma operação já processada e devolver seu resultado original.

O campo `idempotentReplay` permite identificar respostas recuperadas por replay.

## 9. Regras de processamento financeiro

| Tipo | Efeito |
|---|---|
| `BET` | Debita o valor se houver saldo suficiente |
| `WIN` | Credita o valor |
| `LOSS` | Finaliza sem alterar saldo ou gerar lançamento financeiro |
| `REFUND` | Credita o valor da aposta de referência, respeitando as regras de reversão |
| `ROLLBACK` | Reverte o efeito da transação de referência, respeitando as regras de reversão |

As operações de reversão exigem referência válida, compatibilidade de jogador, provedor, carteira, moeda e rodada, além de valor correspondente ao da transação original.

Reversões que provocariam saldo negativo são rejeitadas.

Rejeições de negócio são persistidas como resultado da transação, em vez de serem tratadas como falhas transitórias que desfazem todo o processamento.

## 10. Inbox, Outbox e SQS

### 10.1 Inbox

A Inbox utiliza a chave composta `(consumer_name, message_id)`.

O registro da mensagem e o processamento financeiro são feitos atomicamente. Assim, uma mensagem entregue novamente não provoca um segundo efeito financeiro.

A mensagem SQS só é confirmada após o commit do processamento.

### 10.2 Outbox

Os eventos de integração são registrados na mesma transação SQL que altera o estado financeiro.

Isso evita publicar eventos antes do commit ou perder eventos de operações confirmadas.

O publicador:

1. Reserva registros pendentes utilizando `FOR UPDATE SKIP LOCKED`.
2. Incrementa o número de tentativas.
3. Define uma reserva temporária por meio de `next_attempt_at`.
4. Publica no SQS.
5. Marca o registro como publicado somente após o envio bem-sucedido.
6. Registra falhas e agenda nova tentativa com backoff.

A reserva permite múltiplos publicadores independentes, utilizando conexões PostgreSQL distintas, sem reservar simultaneamente o mesmo registro.

A reserva possui prazo de expiração. Se o processo publicador morrer antes de concluir a atualização do registro, outro ciclo poderá recuperar o evento quando o prazo expirar.

Foram validados cenários de concorrência com dois publicadores independentes processando 100 eventos, sem perda ou sobreposição de reservas na execução testada.

### 10.3 Entrega pelo menos uma vez

Existe uma janela em que o SQS pode aceitar a mensagem, mas o processo falhar antes de marcar a Outbox como publicada.

Nesse caso, o evento poderá ser enviado novamente.

Esse comportamento é compatível com a estratégia `at-least-once` (entrega pelo menos uma vez). Não existe garantia geral de `exactly-once` entre PostgreSQL e SQS.

A fila FIFO utiliza o identificador do evento como identificador de deduplicação. Isso permite ao SQS suprimir envios repetidos dentro de sua janela de deduplicação, mas não substitui a idempotência persistente dos consumidores.

Os consumidores devem deduplicar eventos utilizando identificadores persistentes.

As filas de transações também utilizam FIFO, com agrupamento por agregado. A correção financeira não depende exclusivamente da ordenação ou da deduplicação nativa do SQS.

A recuperação após falha entre o envio ao SQS e a atualização de `published_at` foi validada por teste de integração. Também foi testada a interrupção abrupta de um processo Bun independente exatamente nessa janela, seguida da recuperação por outro publicador.

### 10.4 Retentativas e DLQ

A fila principal `wager-transactions.fifo` possui política de redirecionamento para `wager-transactions-dlq.fifo`, configurada com limite de cinco recebimentos.

Erros de processamento não confirmados permitem nova entrega. A política de redrive do SQS encaminha mensagens que excedem o limite configurado para a DLQ.

A fila `wager-events.fifo` é o destino dos eventos publicados pela Outbox.

### 10.5 Encerramento gracioso e interrupção abrupta

O consumidor e o publicador impedem o início de novos ciclos durante o encerramento e aguardam a execução em andamento antes de destruir seus clientes SQS.

No publicador da Outbox, esse comportamento é coberto por testes unitários específicos.

O encerramento gracioso é diferente de uma interrupção abrupta. O primeiro permite que o serviço aguarde o processamento em andamento; o segundo simula a perda imediata do processo, sem executar sua rotina de encerramento.

O cenário de interrupção abrupta foi validado com um processo Bun independente encerrado por `process.exit(73)` após o envio ao SQS e antes da marcação da Outbox. Após a expiração da reserva, outro publicador recuperou o evento e concluiu a publicação.

## 11. API e observabilidade

A API disponibiliza operações para:

- Criar e consultar carteiras.
- Consultar lançamentos do razão com paginação por cursor.
- Processar transações de apostas.
- Consultar transações por identificador interno ou externo.
- Reconciliar saldo e razão.
- Verificar disponibilidade e prontidão.
- Expor métricas Prometheus.

A prontidão verifica a conectividade com PostgreSQL e SQS.

A aplicação expõe métricas relacionadas ao processamento financeiro, idempotência, tentativas, publicação da Outbox e tempo de processamento.

A reconciliação registra divergências entre o saldo persistido e o saldo reconstruído pelo razão, sem realizar reparos silenciosos.

## 12. Estratégia de testes

### 12.1 Testes unitários

Comando:

`bun run test:unit`

Validam regras de domínio, dinheiro, carteira, estados, eventos, métricas e comportamento isolado do publicador e do encerramento dos serviços.

### 12.2 Testes de integração

Comandos individuais:

- `bun test test/integration/constraints.test.ts`
- `bun test test/integration/outbox.test.ts`
- `bun test test/integration/servico-financeiro.test.ts`
- `bun test test/integration/sqs.test.ts`

Utilizam PostgreSQL e MiniStack reais no ambiente local, sem substituir o banco por mocks nos testes de integração financeira.

O banco de testes é separado (`app_test`). Os testes que limpam tabelas compartilhadas devem ser executados sequencialmente, não em paralelo.

Os cenários cobertos incluem:

- Constraints e triggers do banco.
- Criação de carteira e lançamento inicial.
- Débitos, créditos e rejeições.
- Idempotência e conflito de payload.
- Concorrência sobre a mesma carteira.
- Concorrência com a mesma chave de idempotência.
- Consulta e paginação do razão.
- Reconciliação.
- REFUND e ROLLBACK.
- Referências pendentes e reprocessamento.
- Inbox, atomicidade e redelivery.
- Reserva e publicação da Outbox.
- Reserva concorrente entre conexões PostgreSQL independentes.
- Concorrência entre dois publicadores independentes processando 100 eventos.
- Recuperação após falha entre o envio ao SQS e a marcação da Outbox.
- Interrupção abrupta real de um processo publicador e recuperação por outro processo.
- Envio, recebimento e redirecionamento de mensagens SQS para DLQ.

### 12.3 Testes HTTP distribuídos com três instâncias reais

Em 03/12/2026, foram executados testes manuais de integração HTTP utilizando três processos independentes da API, nas portas 3000, 3001 e 3002.

As três instâncias retornaram HTTP 200 no endpoint `/health/ready`, confirmando conectividade com PostgreSQL e SQS.

#### Cenário A — cinquenta requisições simultâneas da mesma aposta

Foi criada uma carteira com saldo inicial de R$ 100,00. Em seguida, 50 requisições HTTP foram iniciadas sem aguardar individualmente a conclusão das anteriores.

Todas utilizaram:

- O mesmo `providerId`.
- O mesmo `externalTransactionId`.
- A mesma chave `Idempotency-Key`.
- O mesmo jogador e carteira.
- O mesmo payload de aposta `BET` de R$ 80,00.

A distribuição foi realizada em round-robin:

| Instância | Porta | Requisições |
|---|---:|---:|
| API 1 | 3000 | 17 |
| API 2 | 3001 | 17 |
| API 3 | 3002 | 16 |
| **Total** | | **50** |

Resultados HTTP coletados individualmente:

| Resultado | Quantidade |
|---|---:|
| HTTP 201 — processamento original | 1 |
| HTTP 200 — replay idempotente | 49 |
| Total de respostas | 50 |

As 50 respostas retornaram:

- `status`: `PROCESSED`.
- O mesmo `transactionId`.
- Uma resposta original com `idempotentReplay: false`.
- 49 respostas com `idempotentReplay: true`.

O identificador de transação retornado nas 50 respostas foi:

`6bcefcfd-6636-419e-8a40-4b477e0b4133`

A consulta posterior à API confirmou uma única transação persistida para o identificador externo utilizado.

O ledger apresentou exatamente dois lançamentos:

1. Crédito inicial de R$ 100,00.
2. Débito único de R$ 80,00, associado à transação processada.

O saldo final foi R$ 20,00, versão 2.

A reconciliação retornou:

| Campo | Resultado |
|---|---:|
| Saldo da carteira | R$ 20,00 |
| Saldo reconstruído pelo ledger | R$ 20,00 |
| Diferença | R$ 0,00 |
| Lançamentos | 2 |
| `consistent` | `true` |

Esse cenário comprova a idempotência persistente entre três processos HTTP independentes, com 50 respostas efetivamente coletadas e somente um efeito financeiro.

#### Cenário B — duas apostas distintas concorrendo pelo mesmo saldo

Foi criada outra carteira com saldo inicial de R$ 100,00.

Duas requisições HTTP distintas, cada uma solicitando uma aposta `BET` de R$ 80,00, foram enviadas concorrentemente para instâncias diferentes:

| Requisição | Instância | Resposta HTTP | Resultado |
|---|---:|---:|---|
| Aposta A | 3000 | 201 | `PROCESSED` |
| Aposta B | 3001 | 422 | `REJECTED` |

A transação rejeitada apresentou `failureCode: INSUFFICIENT_FUNDS`.

As duas transações foram persistidas, cada uma com seu identificador externo e sua própria chave de idempotência.

A consulta do ledger confirmou:

- Um crédito inicial de R$ 100,00.
- Um único débito de R$ 80,00.
- Nenhum débito associado à aposta rejeitada.

O saldo final foi R$ 20,00, versão 2.

A reconciliação retornou diferença de R$ 0,00 e `consistent: true`.

Esse cenário comprova o controle de concorrência por carteira entre instâncias independentes, impedindo que duas apostas distintas consumam o mesmo saldo.

#### Conclusão dos testes HTTP distribuídos

Os dois cenários foram validados por HTTP contra a infraestrutura local com PostgreSQL, MiniStack e três processos reais da API.

As evidências demonstram:

- Idempotência persistente entre instâncias.
- Replay da resposta original.
- Ausência de débitos duplicados.
- Serialização de operações financeiras concorrentes sobre a mesma carteira.
- Persistência das transações processadas e rejeitadas.
- Consistência entre saldo e razão financeiro.

Esses testes são validações funcionais de concorrência distribuída. Não representam um benchmark de capacidade, throughput máximo ou teste de estresse prolongado.

### 12.4 Teste de carga HTTP com k6

Em 03/12/2026, foi executado um teste de carga HTTP utilizando Grafana k6 `v2.4.0`.

A imagem utilizada foi identificada pelo digest:

`grafana/k6@sha256:3d8e5c7f1d53ec59408c2ffbd9943602a0985ffcbd4a2430ec00f3ffca89796e`

O teste utilizou a topologia de três instâncias independentes descrita na seção 2.1. As instâncias compartilharam o mesmo PostgreSQL e MiniStack.

O script `backend/load-test/wagering.js` cria uma carteira por usuário virtual durante o `setup`. Cada usuário executa apostas `BET` de R$ 1,00, com identificadores externos e chaves de idempotência exclusivos.

A seleção das instâncias é feita em round-robin, alternando entre as três URLs configuradas.

#### Cenário A — piloto com um usuário virtual

Configuração:

- 1 usuário virtual.
- Duração de 5 segundos.
- Uma carteira criada antes do início das iterações.

Resultados:

| Indicador | Resultado |
|---|---:|
| Apostas processadas | 646 |
| Vazão de apostas | 128,17 apostas/s |
| Latência média | 7,36 ms |
| Latência mediana | 6,64 ms |
| Latência p90 | 8,74 ms |
| Latência p95 | 10,71 ms |
| Latência máxima | 45,85 ms |
| Falhas nas apostas | 0% |
| Checks aprovados | 100% |

#### Cenário B — carga com vinte usuários virtuais

Configuração:

- 20 usuários virtuais simultâneos.
- Duração de 60 segundos.
- 20 carteiras criadas durante o `setup`.
- Apostas de R$ 1,00 por iteração.
- Distribuição das requisições entre as três instâncias.

Resultados:

| Indicador | Resultado |
|---|---:|
| Carteiras criadas | 20 |
| Apostas processadas | 35.149 |
| Requisições HTTP totais | 35.169 |
| Vazão de apostas | 584,25 apostas/s |
| Vazão HTTP total | 584,59 requisições/s |
| Latência média das apostas | 33,68 ms |
| Latência mediana | 30,31 ms |
| Latência p90 | 52,32 ms |
| Latência p95 | 63,24 ms |
| Latência máxima | 290,26 ms |
| Falhas nas apostas | 0% |
| Falhas HTTP | 0% |
| Checks aprovados | 100% |

As vinte requisições de criação de carteira e as 35.149 requisições de aposta retornaram HTTP 201. Todas as apostas foram confirmadas com status `PROCESSED` e identificador de transação.

Os quatro thresholds definidos no script foram aprovados:

- `http_req_failed`: inferior a 1%.
- `checks`: superior a 99%.
- `wager_failures`: inferior a 1%.
- `wager_duration`: p95 inferior a 2.000 ms.

#### Interpretação e limites do benchmark

O teste demonstra que, na execução realizada, as três instâncias processaram conjuntamente 35.149 apostas em sessenta segundos, sem falhas observadas e com latência p95 de 63,24 ms.

A vazão medida de 584,25 apostas por segundo representa o resultado dessa configuração específica. Não deve ser interpretada como capacidade máxima do sistema.

A execução foi realizada em ambiente local Docker. As três instâncias compartilharam o mesmo host, banco PostgreSQL e MiniStack. Portanto, o resultado não equivale a um benchmark de produção, não isola a capacidade individual de cada instância e não comprova escalabilidade horizontal ilimitada.

Os critérios de latência e falha são thresholds do teste, não SLAs ou garantias operacionais.

### 12.5 Testes E2E

Comando:

`bun run test:e2e`

Validam a inicialização HTTP e os endpoints de raiz, saúde e métricas. Os testes de saúde utilizam dependências simuladas para isolar os controllers.

### 12.6 Compilação e lint

Comandos:

- `bun run build`
- `bun run lint`

Na validação geral mais recente:

- Build concluído com sucesso.
- Suíte completa: 164 testes aprovados, 0 falhas e 513 verificações.
- Lint: 0 erros e 18 avisos `typescript(await-thenable)` em expectativas assíncronas dos testes.

Os avisos do lint não foram ocultados pela remoção indiscriminada de `await`. Os testes assíncronos permanecem com suas esperas explícitas.

## 13. Limitações conhecidas

- **Autenticação:** não implementada, conforme priorização do desafio. O `AuthGuard` está registrado globalmente, mas retorna `true` temporariamente e não valida tokens. A interface `ProvedorIdentidadePort` define um ponto de extensão para futura integração com provedor externo. Nesta entrega, os endpoints permanecem acessíveis sem autenticação.
- **Teste de carga:** foi executado benchmark local com k6, vinte usuários virtuais e duração de sessenta segundos. O resultado medido foi de 35.149 apostas, 584,25 apostas/s e latência p95 de 63,24 ms, sem falhas observadas. Os resultados e as limitações estão descritos na seção 12.4. Não representam capacidade máxima nem desempenho de produção.
- **Entrega de eventos:** a integração PostgreSQL/SQS utiliza entrega pelo menos uma vez. A deduplicação FIFO possui janela limitada e não representa garantia geral de `exactly-once`.
- **Lint:** existem 18 avisos `typescript(await-thenable)` em expectativas assíncronas dos testes, sem erros de lint.
- **Persistência do MiniStack:** foi validada a restauração das filas após parada normal e reinicialização. Não foram validados cenários de corrupção do estado persistido ou falha de energia.
- **Autenticação e segurança de produção:** as credenciais e configurações do Compose são destinadas ao ambiente local de desenvolvimento. O ambiente de produção exige configuração própria de credenciais, autenticação e controles de segurança.
- **Paginação do ledger:** utiliza cursor por chave composta `(created_at, id)`, com ordenação determinística. Não representa uma fotografia imutável do histórico: lançamentos inseridos durante a navegação podem não aparecer nas páginas seguintes se forem mais recentes que o cursor. A paginação não oferece isolamento de snapshot entre requisições.

## 14. Persistência da infraestrutura local

O Docker Compose utiliza volumes nomeados:

- `postgres_data`, montado em `/var/lib/postgresql/data`.
- `ministack_state`, montado em `/tmp/ministack-state`.

A persistência do MiniStack é habilitada com `PERSIST_STATE=1` e `STATE_DIR=/tmp/ministack-state`. O serviço possui política de reinicialização `unless-stopped`.

O serviço PostgreSQL possui healthcheck com `pg_isready`. A aplicação aguarda a disponibilidade do banco e do MiniStack, executa as migrations, cria as filas e inicia a API.

A aplicação também possui healthcheck HTTP pelo endpoint `/health/ready`, permitindo acompanhar a prontidão das dependências.

**Validação realizada:** as três filas (`wager-transactions.fifo`, `wager-transactions-dlq.fifo` e `wager-events.fifo`) foram criadas. O MiniStack foi parado normalmente e iniciado novamente, e as filas foram restauradas sem executar novamente o script de criação.

O endpoint `/health/ready` retornou HTTP 200 após a recuperação, com PostgreSQL e SQS saudáveis.

**Limitação:** a persistência foi validada após parada normal e reinicialização. Não foram validados cenários de encerramento abrupto do próprio MiniStack, falha de energia ou corrupção dos arquivos de estado.