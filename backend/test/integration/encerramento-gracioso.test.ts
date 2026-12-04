import { spawn } from 'node:child_process';

import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';

const fixture = fileURLToPath(
    new URL('../fixtures/sigterm-references.ts', import.meta.url),
);

async function aguardarCondicao(
    condicao: () => boolean,
    descricao: string,
    timeoutMs = 10000,
): Promise<void> {
    const inicio = Date.now();

    while (!condicao()) {
        if (Date.now() - inicio >= timeoutMs) {
            throw new Error(`Tempo esgotado aguardando: ${descricao}`);
        }

        await new Promise<void>((resolver) => {
            setTimeout(resolver, 25);
        });
    }
}

test.skipIf(process.platform === 'win32')(
    'SIGTERM aguarda o reprocessamento de referências pendentes terminar',
    async () => {
    const processo = spawn(process.execPath, [fixture], {
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    let saida = '';
    let erros = '';

    processo.stdout.setEncoding('utf8');
    processo.stderr.setEncoding('utf8');

    processo.stdout.on('data', (dados: string) => {
        saida += dados;
    });

    processo.stderr.on('data', (dados: string) => {
        erros += dados;
    });

    const encerramento = new Promise<{
        codigo: number | null;
        sinal: NodeJS.Signals | null;
    }>((resolver, rejeitar) => {
        processo.once('error', rejeitar);

        processo.once('close', (codigo, sinal) => {
            resolver({
                codigo,
                sinal,
            });
        });
    });

    try {
        await aguardarCondicao(
            () => saida.includes('REPROCESSAMENTO_INICIADO'),
            'início do reprocessamento',
        );

        expect(saida).toContain('PROCESSO_PRONTO');

        const sinalEnviado = processo.kill('SIGTERM');

        expect(sinalEnviado).toBe(true);

        await aguardarCondicao(
            () => saida.includes('REPROCESSAMENTO_CONCLUIDO'),
            'conclusão do reprocessamento após SIGTERM',
        );

        const resultado = await new Promise<{
            codigo: number | null;
            sinal: NodeJS.Signals | null;
        }>((resolver, rejeitar) => {
            const temporizador = setTimeout(() => {
                rejeitar(
                    new Error(
                        'O processo não encerrou após concluir o reprocessamento.',
                    ),
                );
            }, 10000);

            encerramento.then(
                (valor) => {
                    clearTimeout(temporizador);
                    resolver(valor);
                },
                (erro) => {
                    clearTimeout(temporizador);
                    rejeitar(erro);
                },
            );
        });

        // O NestJS pode reenviar o SIGTERM após concluir os hooks.
        expect(resultado.codigo).toBeNull();
        expect(resultado.sinal).toBe('SIGTERM');

        expect(erros).toBe('');

        expect(saida.indexOf('REPROCESSAMENTO_INICIADO')).toBeLessThan(
            saida.indexOf('REPROCESSAMENTO_CONCLUIDO'),
        );
    } finally {
        if (processo.exitCode === null && processo.signalCode === null) {
            processo.kill('SIGKILL');
        }
    }
}, 20_000);