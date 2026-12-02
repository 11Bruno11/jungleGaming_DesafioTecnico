
export interface IdentidadeAutenticada {
  sujeito: string;
  emissor: string;
  papeis: string[];
}

export interface ProvedorIdentidadePort {
  validarToken(token: string): Promise<IdentidadeAutenticada | null>;
}
