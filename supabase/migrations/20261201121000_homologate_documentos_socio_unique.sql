-- ==============================================================================
-- HOTFIX DOCUMENTAL: Homologación de unicidad (socio_id, tipo) en documentos_socio
-- ==============================================================================
-- Objetivo:
--   Garantizar la existencia de la restricción única (socio_id, tipo)
--   ('documentos_socio_unique_socio_tipo') en Integration, homologando con
--   Producción/PG17, sin crear restricciones redundantes y deteniéndose de forma
--   segura si existen pares duplicados sin sanear.
--
-- Dependencias:
--   Ejecutar DESPUÉS del saneamiento de pares duplicados en public.documentos_socio.
--   Compatible con el modelo de 1 fila activa por (socio_id, tipo) e historial
--   archivado en public.documentos_socio_versiones.
--
-- Reversibilidad:
--   ALTER TABLE public.documentos_socio DROP CONSTRAINT IF EXISTS documentos_socio_unique_socio_tipo;
-- ==============================================================================

DO $$
DECLARE
    v_dup_count integer;
    v_has_unique boolean;
BEGIN
    SELECT count(*) INTO v_dup_count
    FROM (
        SELECT socio_id, tipo
        FROM public.documentos_socio
        GROUP BY socio_id, tipo
        HAVING count(*) > 1
    ) d;

    IF v_dup_count > 0 THEN
        RAISE EXCEPTION 'ABORT: Existen % pares (socio_id, tipo) duplicados en public.documentos_socio. Ejecutar saneamiento previo antes de homologar unicidad.', v_dup_count;
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relname = 'documentos_socio'
          AND c.contype = 'u'
          AND c.conname IN ('documentos_socio_unique_socio_tipo', 'unique_socio_tipo')
    ) INTO v_has_unique;

    IF NOT v_has_unique THEN
        ALTER TABLE public.documentos_socio
            ADD CONSTRAINT documentos_socio_unique_socio_tipo UNIQUE (socio_id, tipo);
    END IF;
END $$;
