-- MEJ-06: Límites mensuales individuales y política de incorporación de nuevos socios
-- Migración incremental compatible con 20261216120000, 20261217120000 y 20261217200000 (INC-EST-02).

-- 1. Configuración global: límite predeterminado para nuevos socios (inicial: 20g)
INSERT INTO public.global_configs (key, value, updated_at)
VALUES ('limite_gramos_nuevos_socios', '20'::jsonb, now())
ON CONFLICT (key) DO NOTHING;

-- 2. Columnas en public.socios para límite individual y trazabilidad
ALTER TABLE public.socios
    ADD COLUMN IF NOT EXISTS limite_mensual_modo text NULL,
    ADD COLUMN IF NOT EXISTS limite_mensual_gramos numeric NULL,
    ADD COLUMN IF NOT EXISTS limite_mensual_motivo text NULL,
    ADD COLUMN IF NOT EXISTS limite_mensual_actualizado_at timestamptz NULL,
    ADD COLUMN IF NOT EXISTS limite_mensual_actualizado_por uuid NULL;

-- Conservar condiciones actuales de socios existentes (límite general)
UPDATE public.socios
SET limite_mensual_modo = 'general',
    limite_mensual_gramos = NULL
WHERE limite_mensual_modo IS NULL;

ALTER TABLE public.socios
    DROP CONSTRAINT IF EXISTS socios_limite_mensual_consistency_check;

ALTER TABLE public.socios
    ADD CONSTRAINT socios_limite_mensual_consistency_check
    CHECK (
        limite_mensual_modo IS NULL
        OR (limite_mensual_modo = 'general' AND limite_mensual_gramos IS NULL)
        OR (limite_mensual_modo = 'individual' AND limite_mensual_gramos IS NOT NULL AND limite_mensual_gramos > 0)
    );

-- 3. Trigger BEFORE INSERT en public.socios: asigna límite predeterminado a toda nueva alta
--    que no especifique explícitamente modo 'general' o un límite individual propio.
CREATE OR REPLACE FUNCTION public.fn_mej06_default_new_socio_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_default_new_limit numeric := 20;
BEGIN
    IF NEW.limite_mensual_modo IS NULL THEN
        SELECT COALESCE(NULLIF(value #>> '{}', '')::numeric, 20)
        INTO v_default_new_limit
        FROM public.global_configs
        WHERE key = 'limite_gramos_nuevos_socios';

        IF NEW.limite_mensual_gramos IS NOT NULL AND NEW.limite_mensual_gramos > 0 THEN
            NEW.limite_mensual_modo := 'individual';
            NEW.limite_mensual_actualizado_at := COALESCE(NEW.limite_mensual_actualizado_at, now());
        ELSIF v_default_new_limit IS NOT NULL AND v_default_new_limit > 0 THEN
            NEW.limite_mensual_modo := 'individual';
            NEW.limite_mensual_gramos := v_default_new_limit;
            NEW.limite_mensual_motivo := COALESCE(
                NULLIF(BTRIM(NEW.limite_mensual_motivo), ''),
                'Límite predeterminado de incorporación'
            );
            NEW.limite_mensual_actualizado_at := COALESCE(NEW.limite_mensual_actualizado_at, now());
        ELSE
            NEW.limite_mensual_modo := 'general';
            NEW.limite_mensual_gramos := NULL;
        END IF;
    ELSIF NEW.limite_mensual_modo = 'general' THEN
        NEW.limite_mensual_gramos := NULL;
    ELSIF NEW.limite_mensual_modo = 'individual' THEN
        NEW.limite_mensual_actualizado_at := COALESCE(NEW.limite_mensual_actualizado_at, now());
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tr_0_mej06_default_new_socio_limit ON public.socios;
CREATE TRIGGER tr_0_mej06_default_new_socio_limit
    BEFORE INSERT ON public.socios
    FOR EACH ROW
    EXECUTE FUNCTION public.fn_mej06_default_new_socio_limit();

-- 4. Actualizar fn_mej03_enforce_monthly_limit para resolver:
--    límite individual (si modo='individual' y >0) -> límite general (limite_gramos_max)
--    y aplicar LEAST(base, límite transitorio) si el transitorio está activo y vigente.
CREATE OR REPLACE FUNCTION public.fn_mej03_enforce_monthly_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, app_private, pg_temp
AS $$
DECLARE
    v_ref_ts timestamptz;
    v_ref_date date;
    v_month_start date;
    v_next_month_start date;
    v_general_limit numeric := 40;
    v_socio_modo text := 'general';
    v_socio_limit numeric := null;
    v_base_limit numeric := 40;
    v_trans_active boolean := false;
    v_trans_grams numeric := null;
    v_trans_start date := null;
    v_trans_end date := null;
    v_effective_limit numeric := 40;
    v_order_grams numeric := 0;
    v_dispensed_grams numeric := 0;
    v_transitioning_to_delivered boolean := false;
    v_post_delivery_mutation boolean := false;
BEGIN
    IF TG_OP = 'INSERT' THEN
        v_transitioning_to_delivered := (NEW.estado IN ('entregado', 'retirado'));
        v_post_delivery_mutation := false;
    ELSE
        v_transitioning_to_delivered := (
            NEW.estado IN ('entregado', 'retirado')
            AND OLD.estado NOT IN ('entregado', 'retirado')
        );
        v_post_delivery_mutation := (
            OLD.estado IN ('entregado', 'retirado')
            AND NEW.estado IN ('entregado', 'retirado')
            AND (
                NEW.items IS DISTINCT FROM OLD.items
                OR NEW.socio_id IS DISTINCT FROM OLD.socio_id
                OR NEW.fecha_entrega_efectiva IS DISTINCT FROM OLD.fecha_entrega_efectiva
            )
        );
    END IF;

    IF NOT v_transitioning_to_delivered AND NOT v_post_delivery_mutation THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'UPDATE'
       AND OLD.estado IS NOT DISTINCT FROM NEW.estado
       AND EXISTS (
           SELECT 1 FROM app_private.rectification_nonces
           WHERE txid = txid_current() AND order_id = NEW.id
       )
       AND NOT EXISTS (
           SELECT 1
           FROM public.order_stock_quantities(OLD.items) AS o
           FULL JOIN public.order_stock_quantities(NEW.items) AS n ON n.product_id = o.product_id
           WHERE coalesce(n.quantity, 0) <> coalesce(o.quantity, 0)
       ) THEN
        RETURN NEW;
    END IF;

    IF v_transitioning_to_delivered THEN
        NEW.fecha_entrega_efectiva := now();
    ELSIF NEW.estado IN ('entregado', 'retirado') AND NEW.fecha_entrega_efectiva IS NULL THEN
        NEW.fecha_entrega_efectiva := now();
    END IF;

    IF TG_OP = 'UPDATE' AND OLD.socio_id IS DISTINCT FROM NEW.socio_id AND OLD.socio_id IS NOT NULL THEN
        IF OLD.socio_id::text < NEW.socio_id::text THEN
            PERFORM pg_advisory_xact_lock(hashtext('monthly_limit_' || OLD.socio_id::text));
            PERFORM pg_advisory_xact_lock(hashtext('monthly_limit_' || NEW.socio_id::text));
        ELSE
            PERFORM pg_advisory_xact_lock(hashtext('monthly_limit_' || NEW.socio_id::text));
            PERFORM pg_advisory_xact_lock(hashtext('monthly_limit_' || OLD.socio_id::text));
        END IF;
    ELSE
        PERFORM pg_advisory_xact_lock(hashtext('monthly_limit_' || NEW.socio_id::text));
    END IF;

    v_ref_ts := COALESCE(NEW.fecha_entrega_efectiva, now());
    v_ref_date := (v_ref_ts AT TIME ZONE 'America/Argentina/San_Luis')::date;
    v_month_start := date_trunc('month', v_ref_date)::date;
    v_next_month_start := (date_trunc('month', v_ref_date) + interval '1 month')::date;

    SELECT COALESCE(NULLIF(value #>> '{}', '')::numeric, 40) INTO v_general_limit
    FROM public.global_configs WHERE key = 'limite_gramos_max';

    SELECT s.limite_mensual_modo, s.limite_mensual_gramos
    INTO v_socio_modo, v_socio_limit
    FROM public.socios s
    WHERE s.id = NEW.socio_id;

    IF v_socio_modo = 'individual' AND v_socio_limit IS NOT NULL AND v_socio_limit > 0 THEN
        v_base_limit := v_socio_limit;
    ELSE
        v_base_limit := GREATEST(COALESCE(v_general_limit, 40), 0);
    END IF;

    SELECT COALESCE((value #>> '{}')::boolean, false) INTO v_trans_active
    FROM public.global_configs WHERE key = 'limite_transitorio_activo';

    SELECT NULLIF(value #>> '{}', '')::numeric INTO v_trans_grams
    FROM public.global_configs WHERE key = 'limite_transitorio_gramos';

    SELECT NULLIF(BTRIM(value #>> '{}'), '')::date INTO v_trans_start
    FROM public.global_configs WHERE key = 'limite_transitorio_inicio';

    SELECT NULLIF(BTRIM(value #>> '{}'), '')::date INTO v_trans_end
    FROM public.global_configs WHERE key = 'limite_transitorio_fin';

    v_effective_limit := v_base_limit;

    IF v_trans_active
       AND v_trans_grams IS NOT NULL
       AND v_trans_grams > 0
       AND (v_trans_start IS NULL OR v_ref_date >= v_trans_start)
       AND (v_trans_end IS NULL OR v_ref_date <= v_trans_end)
    THEN
        v_effective_limit := LEAST(v_effective_limit, v_trans_grams);
    END IF;

    v_order_grams := public.fn_mej03_order_flower_grams(NEW.items);

    IF v_order_grams <= 0 THEN
        RETURN NEW;
    END IF;

    SELECT COALESCE(SUM(public.fn_mej03_order_flower_grams(p.items)), 0)
    INTO v_dispensed_grams
    FROM public.pedidos p
    WHERE p.socio_id = NEW.socio_id
      AND p.id <> NEW.id
      AND p.estado IN ('entregado', 'retirado')
      AND p.fecha_entrega_efectiva IS NOT NULL
      AND (p.fecha_entrega_efectiva AT TIME ZONE 'America/Argentina/San_Luis')::date >= v_month_start
      AND (p.fecha_entrega_efectiva AT TIME ZONE 'America/Argentina/San_Luis')::date < v_next_month_start;

    IF (v_dispensed_grams + v_order_grams) > v_effective_limit THEN
        RAISE EXCEPTION 'MONTHLY_LIMIT_EXCEEDED: Límite mensual vigente excedido (%g dispensados + %g pedido = %g > %g)',
            v_dispensed_grams, v_order_grams, (v_dispensed_grams + v_order_grams), v_effective_limit
            USING ERRCODE = 'P0001';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_mej06_default_new_socio_limit() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_mej06_default_new_socio_limit() FROM anon, authenticated;

REVOKE ALL ON FUNCTION public.fn_mej03_enforce_monthly_limit() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_mej03_enforce_monthly_limit() FROM anon, authenticated;
