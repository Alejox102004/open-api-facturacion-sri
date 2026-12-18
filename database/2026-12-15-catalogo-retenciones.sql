-- Catálogo de retenciones vigente desde el 1 de marzo de 2026 (INVPRO-31).
--
-- Reemplaza el catálogo inicial, que tenía conceptos y porcentajes que no
-- correspondían y casilleros del formulario 104 (721, 723, 725...) en lugar de
-- los códigos de retención de IVA de la tabla 20 de la ficha técnica.
--
-- Fuentes oficiales:
--  * Renta: "Porcentajes de retención impuesto a la renta" (hoja "Retenciones
--    Marzo 2026", Res. NAC-DGERCGC26-00000009) y tabla 3 del catálogo del ATS,
--    https://www.sri.gob.ec/en/formularios-e-instructivos1
--  * IVA: tabla 20 de la ficha técnica de comprobantes electrónicos offline 2.34
--    y Res. NAC-DGERCGC20-00000061.
--
-- Se puede ejecutar más de una vez. Para aplicarlo en una base existente:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/2026-12-15-catalogo-retenciones.sql
-- y reiniciar el microservicio (el catálogo se guarda en memoria).

BEGIN;

UPDATE public.catalogo_retenciones
SET activo = false, vigente_hasta = DATE '2026-02-28', updated_at = now()
WHERE tipo IN ('RENTA', 'IVA') AND vigente_desde < DATE '2026-03-01' AND activo;

INSERT INTO public.catalogo_retenciones
  (tipo, codigo, descripcion, porcentaje, vigente_desde, vigente_hasta, activo)
VALUES
  ('RENTA', '303', 'Honorarios profesionales y demás pagos por servicios relacionados con el título profesional', 10.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '303A', 'Servicios profesionales prestados por sociedades residentes', 5.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '304', 'Servicios donde predomina el intelecto, no relacionados con el título profesional', 10.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '304A', 'Comisiones y demás pagos por servicios donde predomina el intelecto, no relacionados con el título profesional', 10.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '304B', 'Pagos a notarios y registradores de la propiedad y mercantil por sus actividades como tales', 10.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '304C', 'Pagos a deportistas, entrenadores, árbitros y cuerpo técnico por sus actividades como tales', 10.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '304D', 'Pagos a artistas por sus actividades como tales', 10.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '304E', 'Honorarios y demás pagos por servicios de docencia', 10.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '307', 'Servicios donde predomina la mano de obra', 3.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '308', 'Utilización o aprovechamiento de la imagen o renombre', 10.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '309', 'Servicios prestados por medios de comunicación y agencias de publicidad', 3.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '310', 'Servicio de transporte privado de pasajeros o transporte público o privado de carga', 1.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '311', 'Pagos a través de liquidación de compra (nivel cultural o rusticidad)', 3.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '312', 'Transferencia de bienes muebles de naturaleza corporal', 2.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '312A', 'Compra al productor de bienes de origen agrícola, avícola, pecuario, apícola, cunícola, bioacuático, forestal y carnes en estado natural', 1.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '312C', 'Compra al comercializador de bienes de origen agrícola, avícola, pecuario, apícola, cunícola, bioacuático, forestal y carnes en estado natural', 1.75, DATE '2026-03-01', NULL, true),
  ('RENTA', '314A', 'Regalías por concepto de franquicias, pago a personas naturales', 10.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '314B', 'Cánones, derechos de autor, marcas, patentes y similares, pago a personas naturales', 10.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '314C', 'Regalías por concepto de franquicias, pago a sociedades', 10.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '314D', 'Cánones, derechos de autor, marcas, patentes y similares, pago a sociedades', 10.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '319', 'Cuotas de arrendamiento mercantil (prestado por sociedades), inclusive la de opción de compra', 2.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '320', 'Arrendamiento de bienes inmuebles', 10.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '322', 'Seguros y reaseguros (primas y cesiones)', 2.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '332', 'Otras compras de bienes y servicios no sujetas a retención (incluye régimen RIMPE - negocios populares)', 0.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '332B', 'Compra de bienes inmuebles', 0.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '332C', 'Transporte público de pasajeros', 0.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '332G', 'Pagos con tarjeta de crédito', 0.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '332I', 'Pago a través de convenio de débito (clientes IFI)', 0.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '343', 'Otras retenciones aplicables el 1% (incluye régimen RIMPE - emprendedores)', 1.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '343A', 'Energía eléctrica', 2.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '343B', 'Actividades de construcción de obra material inmueble, urbanización, lotización o actividades similares', 2.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '343C', 'Recepción de botellas plásticas no retornables de PET', 2.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '3440', 'Otras retenciones aplicables el 3%', 3.00, DATE '2026-03-01', NULL, true),
  ('RENTA', '3482', 'Comisiones a sociedades, nacionales o extranjeras residentes', 5.00, DATE '2026-03-01', NULL, true),
  ('IVA', '9', 'Retención 10% IVA (bienes, entre contribuyentes especiales)', 10.00, DATE '2026-03-01', NULL, true),
  ('IVA', '10', 'Retención 20% IVA (servicios, entre contribuyentes especiales)', 20.00, DATE '2026-03-01', NULL, true),
  ('IVA', '1', 'Retención 30% IVA (bienes)', 30.00, DATE '2026-03-01', NULL, true),
  ('IVA', '11', 'Retención 50% IVA', 50.00, DATE '2026-03-01', NULL, true),
  ('IVA', '2', 'Retención 70% IVA (servicios)', 70.00, DATE '2026-03-01', NULL, true),
  ('IVA', '3', 'Retención 100% IVA', 100.00, DATE '2026-03-01', NULL, true),
  ('IVA', '7', 'Retención en cero', 0.00, DATE '2026-03-01', NULL, true),
  ('IVA', '8', 'No procede retención', 0.00, DATE '2026-03-01', NULL, true)
ON CONFLICT (tipo, codigo, vigente_desde) DO UPDATE SET
  descripcion = EXCLUDED.descripcion,
  porcentaje = EXCLUDED.porcentaje,
  vigente_hasta = EXCLUDED.vigente_hasta,
  activo = EXCLUDED.activo,
  updated_at = now();

COMMIT;
