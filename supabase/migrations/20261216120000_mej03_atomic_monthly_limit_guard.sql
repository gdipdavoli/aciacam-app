-- ==============================================================================
-- MEJ-03: Control atómico y concurrente de límite mensual de dispensación
-- ==============================================================================
-- Diseño propuesto (NO ejecutar remotamente sin autorización expresa):
--   1. Serializa entregas concurrentes del mismo socio mediante pg_advisory_xact_lock.
--   2. Resuelve el límite mensual vigente desde public.global_configs
--      (límite transitorio activo dentro de vigencia -> límite general, default 40g).
--      El límite transitorio actúa como tope temporal sin alterar limite_gramos_max.
--   3. Equivalencia exacta con app/lib/monthly-dispensation.ts:
--      - Zona horaria civil America/Argentina/San_Luis y campo fecha_entrega_efectiva.
--      - Excluye pedidos archivados (archivado IS TRUE) y estados no entregados.
--      - Excluye productos tipo 'gotero', 'aceite', 'extracto' (resolviendo tipo desde
--        snapshot JSONB o fallback a public.products).
--      - Resuelve peso en gramos desde snapshot JSONB y, si falta, hace fallback a
--        public.products.peso_gramos.
--      - NO contabiliza silenciosamente como 0 pesos faltantes de ítems no-gotero:
--        si un ítem de flor carece de peso determinable, aborta con ERRCODE 'P0001'.
--   4. Protege también contra elusión posterior a la entrega: si un pedido ya
--      'entregado'/'retirado' sufre cambios en items, socio_id o fecha_entrega_efectiva,
--      vuelve a validar el límite mensual vigente para el socio/mes afectado.
--   5. Independencia total de excepciones regulatorias: public.dispensation_exceptions
--      NO permite eludir el límite mensual interno.
--   6. Garantiza fecha_entrega_efectiva en toda nueva entrega.
--   7. Al ejecutarse BEFORE UPDATE (prefijo tr_a_), cualquier rechazo revierte toda
--      la transacción (stock, pagos, pedidos, excepciones y auditoría).
--
-- Reversibilidad:
--   DROP TRIGGER IF EXISTS tr_a_mej03_monthly_limit_guard ON public.pedidos;
--   DROP FUNCTION IF EXISTS public.fn_mej03_enforce_monthly_limit();
--   DROP FUNCTION IF EXISTS public.fn_mej03_order_flower_grams(jsonb);
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.fn_mej03_order_flower_grams(p_items jsonb)
RETURNS numeric
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_item jsonb;
    v_prod_id uuid;
    v_prod_id_text text;
    v_tipo text;
    v_cat_tipo text;
    v_cat_weight numeric;
    v_snap_weight numeric;
    v_qty numeric;
    v_total numeric := 0;
BEGIN
    IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
        RETURN 0;
    END IF;

    FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
    LOOP
        v_prod_id := NULL;
        v_cat_tipo := NULL;
        v_cat_weight := NULL;

        v_prod_id_text := NULLIF(BTRIM(COALESCE(v_item->>'productoId', v_item->'producto'->>'id', '')), '');
        IF v_prod_id_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            v_prod_id := v_prod_id_text::uuid;
            SELECT lower(COALESCE(tipo, '')), peso_gramos
            INTO v_cat_tipo, v_cat_weight
            FROM public.products
            WHERE id = v_prod_id;
        END IF;

        v_tipo := lower(BTRIM(COALESCE(
            NULLIF(v_item->'producto'->>'tipo', ''),
            NULLIF(v_item->>'tipo', ''),
            v_cat_tipo,
            ''
        )));

        IF v_tipo IN ('gotero', 'aceite', 'extracto') THEN
            CONTINUE;
        END IF;

        v_qty := NULLIF(v_item->>'cantidad', '')::numeric;
        IF v_qty IS NULL OR v_qty <= 0 THEN
            RAISE EXCEPTION 'Cantidad histórica inválida o faltante en ítem de pedido para control mensual'
                USING ERRCODE = 'P0001';
        END IF;

        v_snap_weight := COALESCE(
            NULLIF(v_item->>'peso_gramos', '')::numeric,
            NULLIF(v_item->'producto'->>'peso_gramos', '')::numeric
        );

        IF v_snap_weight IS NOT NULL AND v_snap_weight > 0 THEN
            v_total := v_total + (v_snap_weight * v_qty);
        ELSIF v_cat_weight IS NOT NULL AND v_cat_weight > 0 THEN
            v_total := v_total + (v_cat_weight * v_qty);
        ELSE
            RAISE EXCEPTION 'Peso histórico o de catálogo faltante para producto (%) al calcular límite mensual',
                COALESCE(v_item->>'productoNombre', v_prod_id_text, 'desconocido')
                USING ERRCODE = 'P0001';
        END IF;
    END LOOP;

    RETURN v_total;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_mej03_enforce_monthly_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_ref_ts timestamptz;
    v_ref_date date;
    v_month_start date;
    v_next_month_start date;
    v_today date := (now() AT TIME ZONE 'America/Argentina/San_Luis')::date;
    v_general_limit numeric := 40;
    v_trans_active boolean := false;
    v_trans_grams numeric := null;
    v_trans_start date := null;
    v_trans_end date := null;
    v_effective_limit numeric := 40;
    v_order_grams numeric := 0;
    v_dispensed_grams numeric := 0;
    v_has_exception boolean := false;
    v_transitioning_to_delivered boolean := false;
    v_post_delivery_mutation boolean := false;
BEGIN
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

    IF NOT v_transitioning_to_delivered AND NOT v_post_delivery_mutation THEN
        RETURN NEW;
    END IF;

    IF NEW.estado IN ('entregado', 'retirado') AND NEW.fecha_entrega_efectiva IS NULL THEN
        NEW.fecha_entrega_efectiva := now();
    END IF;

    -- Serializar entregas concurrentes del mismo socio (y ambos socios en orden determinístico si cambia socio_id)
    IF OLD.socio_id IS DISTINCT FROM NEW.socio_id AND OLD.socio_id IS NOT NULL THEN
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

    SELECT COALESCE((value #>> '{}')::boolean, false) INTO v_trans_active
    FROM public.global_configs WHERE key = 'limite_transitorio_activo';

    SELECT NULLIF(value #>> '{}', '')::numeric INTO v_trans_grams
    FROM public.global_configs WHERE key = 'limite_transitorio_gramos';

    SELECT NULLIF(value #>> '{}', '')::date INTO v_trans_start
    FROM public.global_configs WHERE key = 'limite_transitorio_inicio';

    SELECT NULLIF(value #>> '{}', '')::date INTO v_trans_end
    FROM public.global_configs WHERE key = 'limite_transitorio_fin';

    IF v_trans_active AND v_trans_grams IS NOT NULL AND v_trans_grams > 0
       AND (v_trans_start IS NULL OR v_today >= v_trans_start)
       AND (v_trans_end IS NULL OR v_today <= v_trans_end) THEN
        v_effective_limit := LEAST(COALESCE(v_general_limit, 40), v_trans_grams);
    ELSE
        v_effective_limit := COALESCE(v_general_limit, 40);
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
        RAISE EXCEPTION 'Límite mensual vigente excedido (%g + %g > %g)',
            v_dispensed_grams, v_order_grams, v_effective_limit
            USING ERRCODE = 'P0001';
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tr_a_mej03_monthly_limit_guard ON public.pedidos;
CREATE TRIGGER tr_a_mej03_monthly_limit_guard
    BEFORE UPDATE OF estado, items, socio_id, fecha_entrega_efectiva ON public.pedidos
    FOR EACH ROW
    EXECUTE FUNCTION public.fn_mej03_enforce_monthly_limit();
