import {
    Injectable,
    Logger,
    OnModuleDestroy,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';

import { ServicoFinanceiro } from '../../application/servico-financeiro.js';

@Injectable()
export class ServicoReprocessamentoReferencias implements OnModuleDestroy {
    private readonly logger = new Logger(
        ServicoReprocessamentoReferencias.name,
    );

    private encerrando = false;
    private executando = false;
    private execucaoEmAndamento: Promise<void> | null = null;

    constructor(
        private readonly financeiro: ServicoFinanceiro,
    ) {}

    @Interval(5000)
    async executar(): Promise<void> {
        if (this.encerrando || this.executando) {
            return;
        }

        this.executando = true;

        const execucao = this.executarReprocessamento();
        this.execucaoEmAndamento = execucao;

        try {
            await execucao;
        } finally {
            if (this.execucaoEmAndamento === execucao) {
                this.execucaoEmAndamento = null;
            }

            this.executando = false;
        }
    }

    private async executarReprocessamento(): Promise<void> {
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
        }
    }

    async onModuleDestroy(): Promise<void> {
        this.encerrando = true;

        if (this.execucaoEmAndamento) {
            this.logger.log(
                'Aguardando a conclusão do reprocessamento de referências pendentes.',
            );

            await this.execucaoEmAndamento;
        }
    }
}