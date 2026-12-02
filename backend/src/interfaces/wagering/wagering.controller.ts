import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  IsDefined,
  IsIn,
  IsNotEmpty,
  IsString,
  IsUUID,
  Matches,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import type { Response } from 'express';

import { TipoAposta } from '../../domain/transacao-aposta.js';
import { ServicoFinanceiro } from '../../application/servico-financeiro.js';
import { MetricasService } from '../../infrastructure/observabilidade/metricas.service.js';

class DinheiroDto {
  @IsString()
  @Matches(/^(0|[1-9]\d{0,16})(\.\d{1,2})?$/)
  amount!: string;

  @IsString()
  @Matches(/^[A-Z]{3}$/)
  currency!: string;
}

class CriarCarteiraDto {
  @IsUUID()
  playerId!: string;

  @IsDefined()
  @ValidateNested()
  @Type(() => DinheiroDto)
  initialBalance!: DinheiroDto;
}

class CriarApostaDto {
  @IsString()
  @IsNotEmpty()
  providerId!: string;

  @IsString()
  @IsNotEmpty()
  externalTransactionId!: string;

  @IsUUID()
  playerId!: string;

  @IsUUID()
  walletId!: string;

  @IsString()
  @IsNotEmpty()
  roundId!: string;

  @IsString()
  @IsNotEmpty()
  gameId!: string;

  @IsIn([
    TipoAposta.Aposta,
    TipoAposta.Ganho,
    TipoAposta.Perda,
    TipoAposta.Reembolso,
    TipoAposta.Estorno,
  ])
  kind!: TipoAposta;

  @ValidateIf(
    (dados: CriarApostaDto) =>
      dados.kind === TipoAposta.Reembolso ||
      dados.kind === TipoAposta.Estorno,
  )
  @IsString()
  @IsNotEmpty()
  referenceExternalTransactionId?: string;

  @IsDefined()
  @ValidateNested()
  @Type(() => DinheiroDto)
  money!: DinheiroDto;
}

@Controller()
export class WageringController {
    constructor(
    private readonly financeiro: ServicoFinanceiro,
    private readonly metricas: MetricasService,
  ) {}

  @Post('wallets')
  async criarCarteira(@Body() dados: CriarCarteiraDto) {
    return this.financeiro.criarCarteira(dados);
  }

  @Get('wallets/:walletId')
  async consultarCarteira(
    @Param('walletId', new ParseUUIDPipe({ version: 'all' }))
    walletId: string,
  ) {
    return this.financeiro.consultarCarteira(walletId);
  }

  @Get('wallets/:walletId/ledger')
  async consultarLedger(
    @Param('walletId', new ParseUUIDPipe({ version: 'all' }))
    walletId: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limite?: string,
  ) {
    return this.financeiro.consultarLedger(walletId, cursor, limite);
  }

  @Get('wagering/transactions/:transactionId')
  async consultarTransacao(
    @Param('transactionId', new ParseUUIDPipe({ version: 'all' }))
    transactionId: string,
  ) {
    return this.financeiro.consultarTransacao(transactionId);
  }

  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  async consultarTransacaoPorProvedor(
    @Param('providerId') providerId: string,
    @Param('externalTransactionId') externalTransactionId: string,
  ) {
    return this.financeiro.consultarTransacaoPorProvedor(
      providerId,
      externalTransactionId,
    );
  }

  @Post('wallets/:walletId/reconciliation')
  async reconciliarCarteira(
    @Param('walletId', new ParseUUIDPipe({ version: 'all' }))
    walletId: string,
  ) {
    return this.financeiro.reconciliarCarteira(walletId);
  }

  @Post('wagering/transactions')
  async criarTransacao(
    @Body() dados: CriarApostaDto,
    @Headers('idempotency-key') chave: string,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Res({ passthrough: true }) resposta: Response,
  ) {
    const resultado = await (async () => {
      const pararTemporizador =
        this.metricas.iniciarTemporizador(dados.kind);

      try {
        return await this.financeiro.processarAposta(
          chave,
          dados,
          correlationId,
        );
      } finally {
        pararTemporizador();
      }
    })();

    this.metricas.registrarTransacao(resultado.status, dados.kind);
    if (resultado.idempotentReplay) {
      this.metricas.registrarDuplicata('http');
    }

    resposta.status(resultado.httpStatus);

    const { httpStatus: _httpStatus, ...corpo } = resultado;

    return corpo;
  }
}