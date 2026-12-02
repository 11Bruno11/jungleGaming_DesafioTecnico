import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import { ScheduleModule } from '@nestjs/schedule';

import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { SaudeController } from './interfaces/saude/saude.controller.js';
import { WageringController } from './interfaces/wagering/wagering.controller.js';
import { AuthGuard } from './interfaces/auth/auth.guard.js';
import { VerificadorSaudeService } from './infrastructure/saude/verificador-saude.service.js';
import { ServicoPublicacaoOutbox } from './infrastructure/messaging/servico-publicacao-outbox.js';
import { ServicoFinanceiro } from './application/servico-financeiro.js';
import { ServicoReprocessamentoReferencias } from './infrastructure/messaging/servico-reprocessamento-referencias.js';
import { ServicoConsumidorSqs } from './infrastructure/messaging/servico-consumidor-sqs.js';
import { MetricasController } from './infrastructure/observabilidade/metricas.controller.js';
import { MetricasService } from './infrastructure/observabilidade/metricas.service.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),

    ScheduleModule.forRoot(),

    MikroOrmModule.forRootAsync({
      driver: PostgreSqlDriver,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        host: config.getOrThrow<string>('DATABASE_HOST'),
        port: Number(config.getOrThrow<string>('DATABASE_PORT')),
        user: config.getOrThrow<string>('DATABASE_USER'),
        password: config.getOrThrow<string>('DATABASE_PASSWORD'),
        dbName: config.getOrThrow<string>('DATABASE_NAME'),
        autoLoadEntities: true,
        discovery: {
          warnWhenNoEntities: false,
        },
      }),
    }),
  ],
  controllers: [
    AppController,
    SaudeController,
    WageringController,
    MetricasController,
  ],
  providers: [
    AppService,
    VerificadorSaudeService,
    ServicoPublicacaoOutbox,
    ServicoFinanceiro,
    ServicoReprocessamentoReferencias,
    ServicoConsumidorSqs,
    MetricasService,
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
})
export class AppModule {}
