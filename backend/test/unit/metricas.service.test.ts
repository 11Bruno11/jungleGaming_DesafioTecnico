import { describe, expect, test } from 'bun:test';

import { MetricasService } from '../../src/infrastructure/observabilidade/metricas.service.js';

describe('MetricasService', () => {
    test('registra contadores e histogramas de observabilidade', async () => {
        const metricas = new MetricasService();

        metricas.registrarTransacao('PROCESSED', 'BET');
        metricas.registrarDuplicata('sqs');
        metricas.registrarRetry();
        metricas.registrarElegibilidadeParaDlq();
        metricas.registrarConflitoDeLock();
        metricas.observarOutboxLag(1.2);

        metricas.registrarReprocessamentoReferencia('processed');
        metricas.registrarReprocessamentoReferencia('rejected');
        metricas.registrarReconciliacao('consistent');
        metricas.registrarReconciliacao('divergent');

        const pararTemporizador = metricas.iniciarTemporizador('BET');
        pararTemporizador();

        const resultado = await metricas.metricsText();

        expect(resultado).toContain(
            'wager_transactions_total{status="PROCESSED",kind="BET"} 1',
        );
        expect(resultado).toContain(
            'wager_duplicates_total{origem="sqs"} 1',
        );
        expect(resultado).toContain('wager_retries_total 1');
        expect(resultado).toContain(
            'wager_dlq_eligible_messages_total 1',
        );
        expect(resultado).toContain('wager_lock_conflicts_total 1');
        expect(resultado).toContain('outbox_lag_seconds_count 1');
        expect(resultado).toContain(
            'wager_processing_seconds_count{kind="BET"} 1',
        );
        expect(resultado).toContain(
            'wager_reference_reprocessing_total{result="processed"} 1',
        );
        expect(resultado).toContain(
            'wager_reference_reprocessing_total{result="rejected"} 1',
        );
        expect(resultado).toContain(
            'wallet_reconciliations_total{result="consistent"} 1',
        );
        expect(resultado).toContain(
            'wallet_reconciliations_total{result="divergent"} 1',
        );
    });
});
