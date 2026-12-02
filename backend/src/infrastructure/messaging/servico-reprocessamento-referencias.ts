import {
    Injectable,
    Logger,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';

import { ServicoFinanceiro } from '../../application/servico-financeiro.js';

@Injectable()
export class ServicoReprocessamentoReferencias {
    private readonly logger = new Logger(
        ServicoReprocessamentoReferencias.name,
    );

    private executando = false;

    constructor(
        private readonly financeiro: ServicoFinanceiro,
    ) {}

    @Interval(5000)
    async executar(): Promise<void> {
        if (this.executando) {
            return;
        }

        this.executando = true;

        try {
            const resultado =
                await this.financeiro.reprocessarReferenciasPendentes();

            if (resultado.processadas || resultado.rejeitadas) {
                this.logger.log(
                    `Referências pendentes: ${resultado.processadas} processadas, ` +
                    `${resultado.rejeitadas} rejeitadas.`,
                );
            }
        } catch (erro) {
            this.logger.error(
                'Falha ao reprocessar referências pendentes.',
                erro instanceof Error ? erro.stack : String(erro),
            );
        } finally {
            this.executando = false;
        }
    }
}