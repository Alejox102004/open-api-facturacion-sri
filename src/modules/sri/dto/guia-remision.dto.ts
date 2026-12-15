import {
  IsString,
  IsOptional,
  IsArray,
  ValidateNested,
  Matches,
  IsEnum,
  IsNumber,
  Min,
  IsNotEmpty,
  MaxLength,
} from 'class-validator';
import { EsFechaValida } from './fecha-valida.validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  EmisorDto,
  CampoAdicionalDto,
  DetalleAdicionalDto,
} from './common.dto';
import { Ambiente, TipoEmision } from '../constants';

/**
 * Detalle de un producto en la guía de remisión
 */
export class DetalleGuiaRemisionDto {
  // Opcional en el XSD de la guía (ficha técnica): máx. 25 caracteres.
  @ApiPropertyOptional({ description: 'Código interno del producto' })
  @IsOptional()
  @IsString()
  @MaxLength(25)
  codigoInterno?: string;

  @ApiPropertyOptional({ description: 'Código adicional del producto' })
  @IsOptional()
  @IsString()
  codigoAdicional?: string;

  @ApiProperty({ description: 'Descripción del producto' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  descripcion: string;

  @ApiProperty({ description: 'Cantidad del producto' })
  @IsNumber()
  @Min(0)
  cantidad: number;

  @ApiPropertyOptional({
    description: 'Detalles adicionales del producto',
    type: [DetalleAdicionalDto],
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DetalleAdicionalDto)
  detallesAdicionales?: DetalleAdicionalDto[];
}

/**
 * Información del destinatario
 */
export class DestinatarioDto {
  // El XSD de la guía (v1.1.0) NO tiene este campo: solo se usa para validar
  // la identificación y se guarda en la base; no va en el XML. Si se omite,
  // se deduce por la longitud (13 = RUC, 10 = cédula).
  @ApiPropertyOptional({
    description:
      'Tipo de identificación del destinatario (04=RUC, 05=Cédula, 06=Pasaporte). No va en el XML.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{2}$/, {
    message: 'El tipo de identificación debe tener 2 dígitos',
  })
  tipoIdentificacionDestinatario?: string;

  @ApiProperty({ description: 'Razón social del destinatario' })
  @IsString()
  @IsNotEmpty()
  razonSocialDestinatario: string;

  @ApiProperty({ description: 'Identificación del destinatario' })
  @IsString()
  @IsNotEmpty()
  identificacionDestinatario: string;

  @ApiProperty({ description: 'Dirección del destinatario' })
  @IsString()
  @IsNotEmpty()
  dirDestinatario: string;

  @ApiPropertyOptional({
    description: 'Email del destinatario para envío automático',
  })
  @IsOptional()
  @IsString()
  emailDestinatario?: string;

  @ApiProperty({ description: 'Motivo del traslado (máx. 300)' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  motivoTraslado: string;

  @ApiPropertyOptional({ description: 'Número de documento aduanero único' })
  @IsOptional()
  @IsString()
  docAduaneroUnico?: string;

  @ApiPropertyOptional({
    description:
      'Código del establecimiento destino (3 dígitos). En traslados entre establecimientos del mismo contribuyente es el código del establecimiento que recibe.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{3}$/, {
    message: 'El código del establecimiento destino debe tener 3 dígitos',
  })
  codEstabDestino?: string;

  @ApiPropertyOptional({ description: 'Ruta de destino (máx. 300)' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  ruta?: string;

  @ApiPropertyOptional({ description: 'Código documento sustento' })
  @IsOptional()
  @IsString()
  codDocSustento?: string;

  @ApiPropertyOptional({ description: 'Número documento sustento' })
  @IsOptional()
  @IsString()
  numDocSustento?: string;

  @ApiPropertyOptional({
    description: 'Número de autorización documento sustento',
  })
  @IsOptional()
  @IsString()
  numAutDocSustento?: string;

  @ApiPropertyOptional({ description: 'Fecha de emisión documento sustento' })
  @IsOptional()
  @IsString()
  fechaEmisionDocSustento?: string;

  @ApiProperty({
    description: 'Detalles de productos',
    type: [DetalleGuiaRemisionDto],
  })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DetalleGuiaRemisionDto)
  detalles: DetalleGuiaRemisionDto[];
}

/**
 * DTO para crear una Guía de Remisión
 */
export class CreateGuiaRemisionDto {
  @ApiPropertyOptional({
    description: 'Ambiente de emisión',
    enum: Ambiente,
    default: Ambiente.PRUEBAS,
  })
  @IsOptional()
  @IsEnum(Ambiente)
  ambiente?: Ambiente;

  @ApiPropertyOptional({
    description: 'Tipo de emisión',
    enum: TipoEmision,
    default: TipoEmision.NORMAL,
  })
  @IsOptional()
  @IsEnum(TipoEmision)
  tipoEmision?: TipoEmision;

  @ApiPropertyOptional({
    description:
      'Fecha de emisión (dd/mm/yyyy). Por omisión, hoy en Ecuador. Va en la clave de acceso; fechaIniTransporte no puede ser anterior (ficha técnica, error 82).',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{2}\/\d{2}\/\d{4}$/, {
    message: 'La fecha debe tener el formato dd/mm/yyyy',
  })
  fechaEmision?: string;

  @ApiProperty({ description: 'Fecha de inicio de transporte (dd/mm/yyyy)' })
  @IsString()
  @Matches(/^\d{2}\/\d{2}\/\d{4}$/, {
    message: 'La fecha debe tener el formato dd/mm/yyyy',
  })
  @EsFechaValida()
  fechaIniTransporte: string;

  @ApiProperty({ description: 'Fecha de fin de transporte (dd/mm/yyyy)' })
  @IsString()
  @Matches(/^\d{2}\/\d{2}\/\d{4}$/, {
    message: 'La fecha debe tener el formato dd/mm/yyyy',
  })
  @EsFechaValida()
  fechaFinTransporte: string;

  @ApiPropertyOptional({
    description: 'Número secuencial de la guía (auto-generado si se omite)',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{1,9}$/, {
    message: 'El secuencial debe ser numérico de hasta 9 dígitos',
  })
  secuencial?: string;

  @ApiProperty({ description: 'Información del emisor', type: EmisorDto })
  @ValidateNested()
  @Type(() => EmisorDto)
  emisor: EmisorDto;

  @ApiProperty({ description: 'Dirección de partida' })
  @IsString()
  @IsNotEmpty()
  dirPartida: string;

  // Identificación del transportista: RUC, cédula o pasaporte según
  // tipoIdentificacionTransportista (máx. 13). Transporte propio: cédula del
  // conductor o RUC del propio emisor.
  @ApiProperty({
    description: 'Identificación del transportista (RUC, cédula o pasaporte)',
  })
  @IsString()
  @Matches(/^[A-Za-z0-9]{3,13}$/, {
    message:
      'La identificación del transportista debe tener entre 3 y 13 caracteres alfanuméricos',
  })
  rucTransportista: string;

  @ApiProperty({ description: 'Tipo de identificación del transportista' })
  @IsString()
  @Matches(/^\d{2}$/, {
    message: 'El tipo de identificación debe tener 2 dígitos',
  })
  tipoIdentificacionTransportista: string;

  @ApiProperty({ description: 'Razón social del transportista' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  razonSocialTransportista: string;

  @ApiProperty({ description: 'Placa del vehículo (máx. 20)' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  placa: string;

  @ApiProperty({ description: 'Destinatarios', type: [DestinatarioDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DestinatarioDto)
  destinatarios: DestinatarioDto[];

  @ApiPropertyOptional({
    description: 'Información adicional',
    type: [CampoAdicionalDto],
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CampoAdicionalDto)
  infoAdicional?: CampoAdicionalDto[];

  @ApiPropertyOptional({
    description:
      'Referencia del sistema cliente (p. ej. transferencia:15). Con la misma referencia no se emite una segunda guía mientras la anterior esté autorizada o en proceso.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  referenciaExterna?: string;
}

/**
 * Respuesta de emisión de Guía de Remisión
 */
export class GuiaRemisionResponseDto {
  @ApiProperty({ description: 'Indica si la operación fue exitosa' })
  success: boolean;

  @ApiProperty({ description: 'Clave de acceso de 49 dígitos' })
  claveAcceso: string;

  @ApiProperty({ description: 'Estado del comprobante' })
  estado: string;

  @ApiPropertyOptional({ description: 'Fecha de autorización' })
  fechaAutorizacion?: string;

  @ApiPropertyOptional({ description: 'Número de autorización' })
  numeroAutorizacion?: string;

  @ApiPropertyOptional({ description: 'XML del comprobante autorizado' })
  xmlAutorizado?: string;

  @ApiPropertyOptional({ description: 'Mensajes del SRI' })
  mensajes?: any[];
}
