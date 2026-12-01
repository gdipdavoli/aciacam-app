-- ==============================================================================
-- HOTFIX DOCUMENTAL: Expansión controlada de documentos_socio_tipo_check
-- ==============================================================================
-- Objetivo:
--   Alinear la restricción CHECK de public.documentos_socio con los 8 tipos
--   canónicos admitidos por la aplicación, preservando el valor histórico
--   'declaracionJurada' para evitar colisiones con 'declaracion_jurada'
--   sobre (socio_id, tipo).
--
-- Dependencias:
--   Compatible con 20261120140000_inc08_dispensation_eligibility_separation.sql
--   (que ya consulta 'contrato_autocultivo', 'contrato_madre' y 'contrato').
--
-- Reversibilidad (rollback manual si no existen filas con los 3 tipos nuevos):
--   ALTER TABLE public.documentos_socio DROP CONSTRAINT IF EXISTS documentos_socio_tipo_check;
--   ALTER TABLE public.documentos_socio ADD CONSTRAINT documentos_socio_tipo_check
--     CHECK (tipo = ANY (ARRAY['dni'::text, 'reprocann'::text, 'consentimiento'::text, 'contrato'::text, 'declaracion_jurada'::text, 'declaracionJurada'::text]));
-- ==============================================================================

ALTER TABLE public.documentos_socio
    DROP CONSTRAINT IF EXISTS documentos_socio_tipo_check;

ALTER TABLE public.documentos_socio
    ADD CONSTRAINT documentos_socio_tipo_check
    CHECK (
        tipo = ANY (
            ARRAY[
                'dni'::text,
                'reprocann'::text,
                'declaracion_jurada'::text,
                'declaracionJurada'::text,
                'consentimiento'::text,
                'constancia_tramite'::text,
                'contrato'::text,
                'contrato_autocultivo'::text,
                'contrato_madre'::text
            ]
        )
    );
