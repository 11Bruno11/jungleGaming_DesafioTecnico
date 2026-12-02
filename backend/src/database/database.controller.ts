
import { Controller, Get } from '@nestjs/common';
import { DatabaseService } from './database.service.js';

@Controller('database')
export class DatabaseController {
  constructor(private readonly databaseService: DatabaseService) {}

  @Get('health')
  async verificarSaude() {
    const resultado = await this.databaseService.verificarConexao();

    return {
      status: 'ok',
      mensagem: 'Conexão com PostgreSQL realizada com sucesso',
      banco: resultado,
    };
  }
}
