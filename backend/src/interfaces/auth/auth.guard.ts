import {
  CanActivate,
  ExecutionContext,
  Injectable,
} from '@nestjs/common';

@Injectable()
export class AuthGuard implements CanActivate {
  canActivate(_context: ExecutionContext): boolean {
    // Autenticação temporariamente desabilitada conforme escopo do desafio.
    // Este guard será conectado ao ProvedorIdentidadePort futuramente.
    return true;
  }
}
