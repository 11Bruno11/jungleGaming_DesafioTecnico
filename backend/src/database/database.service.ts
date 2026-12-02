
import { Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';

@Injectable()
export class DatabaseService {
  constructor(private readonly orm: MikroORM) {}

  async verificarConexao() {
    return this.orm.em.getConnection().execute(`
      SELECT
        current_database() AS banco,
        current_user AS usuario,
        NOW() AS horario_servidor
    `);
  }
}
