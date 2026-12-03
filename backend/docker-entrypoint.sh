
#!/bin/sh
set -eu

MAX_ATTEMPTS="${STARTUP_MAX_ATTEMPTS:-30}"
RETRY_DELAY_SECONDS="${STARTUP_RETRY_DELAY_SECONDS:-2}"

retry() {
    description="$1"
    shift

    attempt=1

    until "$@"; do
        if [ "$attempt" -ge "$MAX_ATTEMPTS" ]; then
            echo "ERRO: não foi possível concluir: $description"
            return 1
        fi

        echo "Aguardando dependência para: $description (tentativa $attempt/$MAX_ATTEMPTS)"
        attempt=$((attempt + 1))
        sleep "$RETRY_DELAY_SECONDS"
    done

    echo "Concluído: $description"
}

retry "aplicação das migrations do banco" bun run migration:up
retry "criação e configuração das filas SQS" bun run infra:filas

echo "Iniciando a API..."
exec bun dist/main.js