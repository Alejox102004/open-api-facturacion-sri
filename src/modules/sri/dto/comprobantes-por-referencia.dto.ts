import { IsIn, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/** Tipos de comprobante que se emiten con referencia externa. */
export const TIPOS_CON_REFERENCIA = ['01', '04'] as const;

export class QueryComprobantesPorReferenciaDto {
  @ApiProperty({ description: 'RUC del emisor', example: '0401932181001' })
  @IsString()
  @Matches(/^\d{13}$/, { message: 'ruc debe tener 13 dígitos' })
  ruc: string;

  @ApiProperty({
    description: 'Referencia externa con la que se emitió (p. ej. venta:123)',
    example: 'venta:123',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  referenciaExterna: string;

  @ApiPropertyOptional({
    description: 'Tipo de comprobante: 01 factura (por defecto), 04 nota de crédito',
    enum: TIPOS_CON_REFERENCIA,
    default: '01',
  })
  @IsOptional()
  @IsIn(TIPOS_CON_REFERENCIA as unknown as string[])
  tipo?: string;

  @ApiPropertyOptional({
    description:
      'true: incluye también las referencias derivadas <referencia>:<sufijo> ' +
      '(p. ej. venta:123:reemision:20261207)',
    default: false,
  })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true' || value === '1')
  incluirDerivadas?: boolean;

  @ApiPropertyOptional({
    description:
      'Clave de acceso que el cliente ya confirmó que el SRI no tiene y va a ' +
      'abandonar: no se concilia ni cuenta como vigente (sí se lista)',
  })
  @IsOptional()
  @Matches(/^\d{49}$/, { message: 'excluirClave debe tener 49 dígitos' })
  excluirClave?: string;
}

export interface ComprobantePorReferenciaDto {
  claveAcceso: string;
  referenciaExterna: string;
  estado: string;
  fechaAutorizacion: string | null;
  numeroAutorizacion: string | null;
  secuencial: string;
  createdAt: string | null;
}

export interface ComprobantesPorReferenciaResponseDto {
  referenciaExterna: string;
  tipo: string;
  /**
   * Comprobante que todavía cuenta para esta referencia, ya conciliado con el
   * SRI: AUTORIZADO, o PENDIENTE si puede autorizarse (en proceso en el SRI,
   * aún no registrado allí o sin poder consultarlo). null si no hay ninguno y
   * se puede emitir otro sin riesgo de duplicar.
   */
  vigente: {
    claveAcceso: string;
    estado: 'AUTORIZADO' | 'PENDIENTE';
    fechaAutorizacion: string | null;
    numeroAutorizacion: string | null;
  } | null;
  /** Hay una emisión con esta referencia esperando en la cola (sin clave aún). */
  enCola: boolean;
  /** Todos los comprobantes de la referencia, del más reciente al más antiguo. */
  comprobantes: ComprobantePorReferenciaDto[];
}
