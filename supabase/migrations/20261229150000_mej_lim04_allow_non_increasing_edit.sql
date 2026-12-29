-- MEJ-LIM-04.2: Permitir reducciones o sustituciones sin aumento de gramos en pedidos activos preexistentes
-- incluso si el socio ya alcanzó o superó su límite mensual vigente.

BEGIN;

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
    v_general_limit numeric := 40;
    v_socio_modo text := null;
    v_socio_limit numeric := null;
    v_base_limit numeric := 40;
    v_trans_active boolean := false;
    v_trans_grams numeric := null;
    v_trans_start date := null;
    v_trans_end date := null;
    v_effective_limit numeric := 40;
    v_order_grams numeric := 0;
    v_old_order_grams numeric := 0;
    v_dispensed_grams numeric := 0;
    v_pending_grams numeric := 0;
    v_prior_committed numeric := 0;
    v_transitioning_to_delivered boolean := false;
    v_post_delivery_mutation boolean := false;
    v_active_quota_check boolean := false;
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.quota_month_start IS NULL THEN
            NEW.quota_month_start := date_trunc(
                'month',
                (COALESCE(NEW.created_at, now()) AT TIME ZONE 'America/Argentina/San_Luis')::date
            )::date;
        END IF;

        v_transitioning_to_delivered := (NEW.estado IN ('entregado', 'retirado'));
        v_active_quota_check := (NEW.estado IN ('pendiente', 'confirmado', 'en_preparacion', 'listo_para_retiro', 'en_camino'));
        v_post_delivery_mutation := false;
    ELSE
        IF NEW.quota_month_start IS NULL THEN
            NEW.quota_month_start := OLD.quota_month_start;
        END IF;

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
        v_active_quota_check := (
            NEW.estado IN ('pendiente', 'confirmado', 'en_preparacion', 'listo_para_retiro', 'en_camino')
            AND (
                OLD.estado = 'cancelado'
                OR NEW.items IS DISTINCT FROM OLD.items
                OR NEW.socio_id IS DISTINCT FROM OLD.socio_id
            )
        );
    END IF;

    IF NOT v_transitioning_to_delivered AND NOT v_post_delivery_mutation AND NOT v_active_quota_check THEN
        RETURN NEW;
    END IF;

    -- Excepción controlada INC-EST-02: rectificación administrativa de peso en snapshot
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

    -- Excepción controlada INC-EST-03: regularización documental de entrega física sobre pedido existente
    IF TG_OP = 'UPDATE'
       AND OLD.estado NOT IN ('entregado', 'retirado', 'cancelado')
       AND NEW.estado IN ('entregado', 'retirado')
       AND NEW.items IS NOT DISTINCT FROM OLD.items
       AND NEW.socio_id IS NOT DISTINCT FROM OLD.socio_id
       AND NEW.fecha_entrega_efectiva IS NOT NULL
       AND NEW.fecha_entrega_efectiva <= now()
       AND EXISTS (
           SELECT 1 FROM app_private.regularization_nonces
           WHERE txid = txid_current() AND order_id = NEW.id
       ) THEN
        RETURN NEW;
    END IF;

    -- Excepción controlada MEJ-LIM-04: regularización administrativa de entrega física sin pedido previo
    IF TG_OP = 'INSERT'
       AND NEW.estado IN ('entregado', 'retirado')
       AND NEW.origen = 'admin'
       AND NEW.regularizado_fisicamente = true
       AND NEW.fecha_entrega_efectiva IS NOT NULL
       AND NEW.fecha_entrega_efectiva <= now()
       AND EXISTS (
           SELECT 1 FROM app_private.regularization_nonces
           WHERE txid = txid_current() AND order_id = NEW.id
       ) THEN
        RETURN NEW;
    END IF;

    IF v_transitioning_to_delivered THEN
        NEW.fecha_entrega_efectiva := now();
        v_ref_ts := NEW.fecha_entrega_efectiva;
    ELSIF v_post_delivery_mutation THEN
        v_ref_ts := COALESCE(NEW.fecha_entrega_efectiva, NEW.created_at, now());
    ELSE
        v_ref_ts := COALESCE(NEW.created_at, now());
    END IF;

    v_month_start := public.fn_mej04_order_quota_month_start(
        NEW.quota_month_start,
        CASE WHEN NEW.estado IN ('entregado', 'retirado') THEN v_ref_ts ELSE NULL END,
        NEW.created_at
    );
    v_ref_date := (v_ref_ts AT TIME ZONE 'America/Argentina/San_Luis')::date;

    IF NEW.socio_id IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(
            hashtext('monthly_limit_' || NEW.socio_id::text || '_' || to_char(v_month_start, 'YYYY-MM'))
        );
    END IF;

    v_order_grams := public.fn_mej03_order_flower_grams(NEW.items);
    IF v_order_grams <= 0 THEN
        RETURN NEW;
    END IF;

    -- Permitir reducir o mantener los gramos de un pedido activo del mismo socio/período
    -- aunque ya exista un exceso previo (p. ej. pedidos anteriores a MEJ-LIM-04)
    IF TG_OP = 'UPDATE'
       AND v_active_quota_check
       AND NOT v_transitioning_to_delivered
       AND OLD.estado IN ('pendiente', 'confirmado', 'en_preparacion', 'listo_para_retiro', 'en_camino')
       AND NEW.estado IN ('pendiente', 'confirmado', 'en_preparacion', 'listo_para_retiro', 'en_camino')
       AND NEW.socio_id IS NOT DISTINCT FROM OLD.socio_id
       AND NEW.quota_month_start IS NOT DISTINCT FROM OLD.quota_month_start THEN
        v_old_order_grams := public.fn_mej03_order_flower_grams(OLD.items);
        IF v_order_grams <= v_old_order_grams THEN
            RETURN NEW;
        END IF;
    END IF;

    SELECT COALESCE(NULLIF(value #>> '{}', '')::numeric, 40) INTO v_general_limit
    FROM public.global_configs WHERE key = 'limite_gramos_max';

    IF NEW.socio_id IS NOT NULL THEN
        SELECT s.limite_mensual_modo, s.limite_mensual_gramos
        INTO v_socio_modo, v_socio_limit
        FROM public.socios s
        WHERE s.id = NEW.socio_id;
    END IF;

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
       AND (v_trans_end IS NULL OR v_ref_date <= v_trans_end) THEN
        v_effective_limit := LEAST(v_effective_limit, v_trans_grams);
    END IF;

    SELECT
        COALESCE(SUM(CASE WHEN p.estado IN ('entregado', 'retirado') THEN public.fn_mej03_order_flower_grams(p.items) ELSE 0 END), 0),
        COALESCE(SUM(CASE WHEN p.estado IN ('pendiente', 'confirmado', 'en_preparacion', 'listo_para_retiro', 'en_camino') THEN public.fn_mej03_order_flower_grams(p.items) ELSE 0 END), 0)
    INTO v_dispensed_grams, v_pending_grams
    FROM public.pedidos p
    WHERE p.socio_id = NEW.socio_id
      AND p.id <> NEW.id
      AND p.estado IN ('entregado', 'retirado', 'pendiente', 'confirmado', 'en_preparacion', 'listo_para_retiro', 'en_camino')
      AND public.fn_mej04_order_quota_month_start(p.quota_month_start, p.fecha_entrega_efectiva, p.created_at) = v_month_start;

    v_prior_committed := v_dispensed_grams + v_pending_grams;

    IF (v_prior_committed + v_order_grams) > v_effective_limit THEN
        RAISE EXCEPTION 'MONTHLY_LIMIT_EXCEEDED: Límite mensual vigente excedido (%g dispensados + %g pedido = %g > %g)',
            v_prior_committed, v_order_grams, (v_prior_committed + v_order_grams), v_effective_limit
            USING ERRCODE = 'P0001';
    END IF;

    RETURN NEW;
END;
$$;

COMMIT;
