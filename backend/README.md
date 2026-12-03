# Backend — Jungle Gaming

Este diretório contém a API e os componentes de processamento financeiro do projeto Jungle Gaming.

A documentação principal está na raiz do repositório:

- [README principal](../README.md): instalação, configuração, execução, filas e testes.
- [Arquitetura](../ARCHITECTURE.md): domínio financeiro, persistência, concorrência, idempotência, Inbox, Outbox e recuperação de falhas.

## Comandos principais

Execute os comandos abaixo neste diretório:

```powershell
bun install
bun run migration:up
bun run infra:filas
bun run start:dev
```

Consulte o README principal para conhecer as variáveis de ambiente, os endpoints da API e os comandos de validação.
