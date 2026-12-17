-- REV-01, REV-02, REV-05: Hardening incremental de control mensual de dispensaciones (MEJ-03)
-- Compatible con historial existente (no modifica 20261216120000_mej03_atomic_monthly_limit_guard.sql).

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
    v_qty_text text;
    v_qty numeric;
    v_total numeric := 0;
BEGIN
    -- REV-01: Rechazar NULL, no-array o array vacío [].
    -- Solo un pedido válido compuesto exclusivamente por goteros/aceites/extractos puede retornar 0g.
    IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'Ítems de pedido nulos, inválidos o vacíos para el control mensual'
            USING ERRCODE = 'P0001';
    END IF;

    FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
    LOOP
        IF v_item IS NULL OR jsonb_typeof(v_item) <> 'object' THEN
            RAISE EXCEPTION 'Estructura de ítem inválida para el control mensual'
                USING ERRCODE = 'P0001';
        END IF;

        v_qty_text := NULLIF(BTRIM(COALESCE(v_item->>'cantidad', '')), '');
        IF v_qty_text IS NULL OR v_qty_text !~ '^\d+(\.\d+)?$' THEN
            RAISE EXCEPTION 'Cantidad histórica inválida o faltante en ítem de pedido para control mensual'
                USING ERRCODE = 'P0001';
        END IF;
        v_qty := v_qty_text::numeric;
        IF v_qty <= 0 THEN
            RAISE EXCEPTION 'Cantidad histórica debe ser mayor a cero para control mensual'
                USING ERRCODE = 'P0001';
        END IF;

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

        v_snap_weight := COALESCE(
            NULLIF(BTRIM(COALESCE(v_item->>'peso_gramos', '')), '')::numeric,
            NULLIF(BTRIM(COALESCE(v_item->'producto'->>'peso_gramos', '')), '')::numeric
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
    v_general_limit numeric := 40;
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

    -- REV-02: Toda nueva entrega ordinaria usa la fecha efectiva real del servidor,
    -- impidiendo que un cliente desplace el pedido a otro mes para eludir el límite vigente.
    IF v_transitioning_to_delivered THEN
        NEW.fecha_entrega_efectiva := now();
    ELSIF NEW.estado IN ('entregado', 'retirado') AND NEW.fecha_entrega_efectiva IS NULL THEN
        NEW.fecha_entrega_efectiva := now();
    END IF;

    -- Serializar entregas concurrentes del mismo socio (y ambos socios en orden determinístico si cambia socio_id)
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

    SELECT COALESCE((value #>> '{}')::boolean, false) INTO v_trans_active
    FROM public.global_configs WHERE key = 'limite_transitorio_activo';

    SELECT NULLIF(value #>> '{}', '')::numeric INTO v_trans_grams
    FROM public.global_configs WHERE key = 'limite_transitorio_gramos';

    SELECT NULLIF(BTRIM(value #>> '{}'), '')::date INTO v_trans_start
    FROM public.global_configs WHERE key = 'limite_transitorio_inicio';

    SELECT NULLIF(BTRIM(value #>> '{}'), '')::date INTO v_trans_end
    FROM public.global_configs WHERE key = 'limite_transitorio_fin';

    v_effective_limit := GREATEST(COALESCE(v_general_limit, 40), 0);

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

DROP TRIGGER IF EXISTS tr_a_mej03_monthly_limit_guard ON public.pedidos;
CREATE TRIGGER tr_a_mej03_monthly_limit_guard
    BEFORE INSERT OR UPDATE OF estado, items, socio_id, fecha_entrega_efectiva ON public.pedidos
    FOR EACH ROW
    EXECUTE FUNCTION public.fn_mej03_enforce_monthly_limit();

-- REV-03: Garantizar snapshot histórico completo (productoId, tipo, cantidad, peso_gramos, productoNombre)
-- en toda nueva inserción de pedido, sin depender de modificaciones posteriores del catálogo.
CREATE OR REPLACE FUNCTION public.fn_mej03_snapshot_order_items()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_item jsonb;
    v_enriched jsonb := '[]'::jsonb;
    v_prod_id_text text;
    v_prod record;
    v_tipo text;
    v_peso numeric;
    v_nombre text;
    v_obj jsonb;
BEGIN
    IF NEW.items IS NULL OR jsonb_typeof(NEW.items) <> 'array' THEN
        RETURN NEW;
    END IF;

    FOR v_item IN SELECT value FROM jsonb_array_elements(NEW.items)
    LOOP
        IF v_item IS NULL OR jsonb_typeof(v_item) <> 'object' THEN
            v_enriched := v_enriched || jsonb_build_array(v_item);
            CONTINUE;
        END IF;

        v_obj := v_item;
        v_prod_id_text := NULLIF(BTRIM(COALESCE(v_item->>'productoId', v_item->'producto'->>'id', '')), '');
        IF v_prod_id_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            SELECT id, nombre, tipo, peso_gramos
            INTO v_prod
            FROM public.products
            WHERE id = v_prod_id_text::uuid;

            IF FOUND THEN
                -- Snapshot autoritativo desde catálogo: el cliente no puede falsificar tipo ni peso_gramos
                v_obj := v_obj - 'producto';
                v_tipo := v_prod.tipo;
                v_nombre := v_prod.nombre;
                v_peso := v_prod.peso_gramos;

                IF v_tipo IS NOT NULL THEN
                    v_obj := jsonb_set(v_obj, '{tipo}', to_jsonb(v_tipo), true);
                END IF;
                IF v_nombre IS NOT NULL THEN
                    v_obj := jsonb_set(v_obj, '{productoNombre}', to_jsonb(v_nombre), true);
                END IF;
                IF v_peso IS NOT NULL THEN
                    v_obj := jsonb_set(v_obj, '{peso_gramos}', to_jsonb(v_peso), true);
                END IF;
            END IF;
        END IF;

        v_enriched := v_enriched || jsonb_build_array(v_obj);
    END LOOP;

    NEW.items := v_enriched;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tr_0_mej03_snapshot_order_items ON public.pedidos;
CREATE TRIGGER tr_0_mej03_snapshot_order_items
    BEFORE INSERT ON public.pedidos
    FOR EACH ROW
    EXECUTE FUNCTION public.fn_mej03_snapshot_order_items();

-- REV-05: Principio de mínimo privilegio en funciones SECURITY DEFINER
REVOKE ALL ON FUNCTION public.fn_mej03_order_flower_grams(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_mej03_order_flower_grams(jsonb) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_mej03_order_flower_grams(jsonb) TO service_role;

REVOKE ALL ON FUNCTION public.fn_mej03_enforce_monthly_limit() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_mej03_enforce_monthly_limit() FROM anon, authenticated;

REVOKE ALL ON FUNCTION public.fn_mej03_snapshot_order_items() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_mej03_snapshot_order_items() FROM anon, authenticated;
