import { Controller, Get, Header } from '@nestjs/common';
import { MetricasService } from './metricas.service.js';

@Controller('metrics')
export class MetricasController {
  constructor(private readonly metricas: MetricasService) {}

  @Get()
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  async obter(): Promise<string> {
    return this.metricas.metricsText();
  }
}