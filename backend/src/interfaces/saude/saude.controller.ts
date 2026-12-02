import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';

import { VerificadorSaudeService } from '../../infrastructure/saude/verificador-saude.service.js';

@Controller('health')
export class SaudeController {
  constructor(private readonly verificador: VerificadorSaudeService) {}

  // Liveness: o processo está vivo. Não verifica dependências de propósito:
  // se o banco cair e o live falhar, o orquestrador reinicia a aplicação
  // à toa, sem resolver nada.
  @Get('live')
  viva() {
    return { status: 'ok' };
  }

  // Readiness: a instância pode receber tráfego. Responde 503 quando
  // Postgres ou SQS não estão alcançáveis, para que o balanceador tire
  // a instância de rotação.
  @Get('ready')
  async pronta() {
    const resultado = await this.verificador.verificarProntidao();

    if (resultado.status === 'erro') {
      throw new ServiceUnavailableException(resultado);
    }
    return resultado;
  }
}