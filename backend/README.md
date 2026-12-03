# Backend — Jungle Gaming

Este diretório contém a API e os componentes de processamento financeiro do projeto Jungle Gaming.

A documentação principal está na raiz do repositório:

- [README principal](../README.md): instalação, configuração, execução, filas e testes.
- [Arquitetura](../ARCHITECTURE.md): domínio financeiro, persistência, concorrência, idempotência, Inbox, Outbox e recuperação de falhas.

## Execução com Docker Compose

Na raiz do repositório, execute:

```powershell
docker compose up --build -d
```

O Docker Compose constrói a imagem da aplicação e inicia os serviços necessários:

- PostgreSQL 16.
- MiniStack para emulação do Amazon SQS.
- API NestJS.

O container da aplicação executa automaticamente:

1. Aplicação das migrations.
2. Criação e configuração das filas SQS e da DLQ.
3. Inicialização da API em modo de produção.

Para acompanhar os logs:

```powershell
docker compose logs -f app
```

Para consultar o estado dos serviços:

```powershell
docker compose ps
```

Para encerrar o ambiente:

```powershell
docker compose down
```

## Execução local com Bun

Para desenvolvimento, também é possível executar a API diretamente com Bun.

Com PostgreSQL e MiniStack iniciados pelo Docker Compose, execute neste diretório:

```powershell
bun install
```

Crie o arquivo `.env` a partir do exemplo, caso ainda não exista:

```powershell
if (-not (Test-Path .env)) {
    Copy-Item .env.example .env
}
```

Depois, aplique as migrations, crie as filas e inicie a API:

```powershell
bun run migration:up
bun run infra:filas
bun run start:dev
```

## Comandos principais

```powershell
bun run build
bun run lint
bun run test
bun run test:unit
bun run test:integration
bun run test:e2e
```

Consulte o README principal para conhecer as variáveis de ambiente, os endpoints da API e os comandos de validação.