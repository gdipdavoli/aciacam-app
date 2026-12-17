-- INC-EST-02: Mecanismo administrativo acotado para rectificación de pesos en snapshots (Bloque A).
-- Excluye regularización excepcional de entregas (OBS-06).
-- No desactiva triggers globalmente ni utiliza variables de sesión manipulables.

CREATE SCHEMA IF NOT EXISTS app_private;

CREATE TABLE IF NOT EXISTS app_private.rectification_nonces (
    txid bigint NOT NULL,
    order_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (txid, order_id)
);

REVOKE ALL ON SCHEMA app_private FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE app_private.rectification_nonces FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public.admin_rectify_order_item_weight(uuid, uuid, numeric, numeric, text);
DROP FUNCTION IF EXISTS public.admin_rectify_order_item_weight(uuid, uuid, numeric, numeric, text, text);

CREATE OR REPLACE FUNCTION public.admin_rectify_order_item_weight(
    p_order_id uuid,
    p_product_id uuid,
    p_expected_old_weight numeric,
    p_new_weight numeric,
    p_reason text,
    p_authorizing_admin_id uuid DEFAULT NULL,
    p_technical_executor text DEFAULT NULL,
    p_incident_code text DEFAULT 'INC-EST-02'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, app_private, pg_temp
AS $$
DECLARE
    v_actor_uid uuid := auth.uid();
    v_jwt_role text := coalesce(auth.jwt()->>'role', '');
    v_is_privileged boolean := false;
    v_actor_socio_id uuid := null;
    v_auth_admin_socio_id uuid := null;
    v_auth_admin_uid uuid := null;
    v_auth_admin_name text := null;
    v_tech_exec text := nullif(btrim(coalesce(p_technical_executor, '')), '');
    v_incident text := coalesce(nullif(btrim(coalesce(p_incident_code, '')), ''), 'INC-EST-02');
    v_execution_role text;
    v_executed_at timestamptz := now();
    v_order record;
    v_item jsonb;
    v_new_items jsonb := '[]'::jsonb;
    v_item_pid text;
    v_item_weight numeric;
    v_changed_count integer := 0;
    v_already_correct_count integer := 0;
    v_obj jsonb;
BEGIN
    v_is_privileged := (v_jwt_role = 'service_role')
        OR (v_actor_uid IS NULL AND v_jwt_role = '' AND session_user IN ('postgres', 'supabase_admin'));

    IF NOT v_is_privileged THEN
        IF v_actor_uid IS NULL THEN
            RAISE EXCEPTION 'UNAUTHORIZED_RECTIFICATION: Sesión no autenticada' USING ERRCODE = '42501';
        END IF;
        SELECT s.id, s.auth_user_id,
               btrim(coalesce(s.nombre, '') || coalesce(' ' || nullif(to_jsonb(s)->>'apellido', ''), ''))
        INTO v_actor_socio_id, v_auth_admin_uid, v_auth_admin_name
        FROM public.socios s
        WHERE s.auth_user_id = v_actor_uid
          AND lower(btrim(s.rol)) = 'admin'
          AND lower(btrim(coalesce(s.status, ''))) = 'active'
        LIMIT 1;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'UNAUTHORIZED_RECTIFICATION: Requiere rol admin activo' USING ERRCODE = '42501';
        END IF;
        v_auth_admin_socio_id := v_actor_socio_id;
        IF p_authorizing_admin_id IS NOT NULL AND p_authorizing_admin_id <> v_actor_socio_id THEN
            SELECT s.id, s.auth_user_id,
                   btrim(coalesce(s.nombre, '') || coalesce(' ' || nullif(to_jsonb(s)->>'apellido', ''), ''))
            INTO v_auth_admin_socio_id, v_auth_admin_uid, v_auth_admin_name
            FROM public.socios s
            WHERE s.id = p_authorizing_admin_id
              AND lower(btrim(s.rol)) = 'admin'
              AND lower(btrim(coalesce(s.status, ''))) = 'active'
            LIMIT 1;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'UNAUTHORIZED_RECTIFICATION_ADMIN: Administrador autorizante inexistente o inactivo' USING ERRCODE = '42501';
            END IF;
        END IF;
        v_execution_role := 'authenticated_admin';
        v_tech_exec := coalesce(v_tech_exec, v_actor_uid::text);
    ELSE
        IF v_actor_uid IS NULL THEN
            -- Ejecución vía service_role / postgres: nunca atribuir sesión ficticia (user_id = NULL),
            -- pero exigir un administrador existente y activo en public.socios + ejecutor técnico explícito.
            IF p_authorizing_admin_id IS NULL THEN
                RAISE EXCEPTION 'UNAUTHORIZED_RECTIFICATION_ADMIN: Se requiere p_authorizing_admin_id de un administrador existente y activo' USING ERRCODE = '42501';
            END IF;
            SELECT s.id, s.auth_user_id,
                   btrim(coalesce(s.nombre, '') || coalesce(' ' || nullif(to_jsonb(s)->>'apellido', ''), ''))
            INTO v_auth_admin_socio_id, v_auth_admin_uid, v_auth_admin_name
            FROM public.socios s
            WHERE s.id = p_authorizing_admin_id
              AND lower(btrim(s.rol)) = 'admin'
              AND lower(btrim(coalesce(s.status, ''))) = 'active'
            LIMIT 1;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'UNAUTHORIZED_RECTIFICATION_ADMIN: El administrador autorizante % no existe o no está activo', p_authorizing_admin_id USING ERRCODE = '42501';
            END IF;
            IF v_tech_exec IS NULL OR length(v_tech_exec) < 3 THEN
                RAISE EXCEPTION 'INVALID_TECHNICAL_EXECUTOR: Se requiere ejecutor técnico identificable (mínimo 3 caracteres)' USING ERRCODE = '22023';
            END IF;
            v_actor_socio_id := v_auth_admin_socio_id;
        ELSE
            SELECT s.id, s.auth_user_id,
                   btrim(coalesce(s.nombre, '') || coalesce(' ' || nullif(to_jsonb(s)->>'apellido', ''), ''))
            INTO v_auth_admin_socio_id, v_auth_admin_uid, v_auth_admin_name
            FROM public.socios s
            WHERE s.id = coalesce(p_authorizing_admin_id, (SELECT id FROM public.socios WHERE auth_user_id = v_actor_uid LIMIT 1))
              AND lower(btrim(s.rol)) = 'admin'
              AND lower(btrim(coalesce(s.status, ''))) = 'active'
            LIMIT 1;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'UNAUTHORIZED_RECTIFICATION_ADMIN: Administrador autorizante inexistente o inactivo' USING ERRCODE = '42501';
            END IF;
            v_actor_socio_id := v_auth_admin_socio_id;
            v_tech_exec := coalesce(v_tech_exec, v_actor_uid::text);
        END IF;
        v_execution_role := CASE WHEN v_jwt_role = 'service_role' THEN 'service_role' ELSE session_user END;
    END IF;

    IF p_new_weight IS NULL OR p_new_weight <= 0 OR p_expected_old_weight IS NULL OR p_expected_old_weight <= 0 THEN
        RAISE EXCEPTION 'INVALID_RECTIFICATION_WEIGHT: Los pesos deben ser mayores a 0' USING ERRCODE = '22023';
    END IF;
    IF p_new_weight = p_expected_old_weight THEN
        RAISE EXCEPTION 'INVALID_RECTIFICATION_WEIGHT: El peso nuevo debe diferir del anterior' USING ERRCODE = '22023';
    END IF;
    IF p_reason IS NULL OR length(btrim(p_reason)) < 5 THEN
        RAISE EXCEPTION 'INVALID_RECTIFICATION_REASON: Motivo obligatorio (mínimo 5 caracteres)' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_order
    FROM public.pedidos
    WHERE id = p_order_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'ORDER_NOT_FOUND: Pedido % no encontrado', p_order_id USING ERRCODE = 'P0001';
    END IF;

    IF lower(btrim(coalesce(v_order.estado, ''))) = 'cancelado' THEN
        RAISE EXCEPTION 'RECTIFICATION_CANCELLED_FORBIDDEN: No se rectifican pedidos cancelados' USING ERRCODE = 'P0001';
    END IF;

    -- Serializar con el mismo espacio de claves advisory lock de MEJ-03
    PERFORM pg_advisory_xact_lock(hashtext('monthly_limit_' || v_order.socio_id::text));

    IF v_order.items IS NULL OR jsonb_typeof(v_order.items) <> 'array' THEN
        RAISE EXCEPTION 'ORDER_ITEMS_INVALID: Items inválidos en pedido %', p_order_id USING ERRCODE = 'P0001';
    END IF;

    FOR v_item IN SELECT value FROM jsonb_array_elements(v_order.items)
    LOOP
        v_obj := v_item;
        v_item_pid := coalesce(v_item->>'productoId', v_item->'producto'->>'id', '');

        IF v_item_pid = p_product_id::text THEN
            v_item_weight := coalesce(
                NULLIF(BTRIM(coalesce(v_item->>'peso_gramos', '')), '')::numeric,
                NULLIF(BTRIM(coalesce(v_item->'producto'->>'peso_gramos', '')), '')::numeric
            );

            IF v_item_weight = p_expected_old_weight THEN
                v_obj := jsonb_set(v_obj, '{peso_gramos}', to_jsonb(p_new_weight), true);
                IF jsonb_typeof(v_obj->'producto') = 'object' THEN
                    v_obj := jsonb_set(v_obj, '{producto,peso_gramos}', to_jsonb(p_new_weight), true);
                END IF;
                v_changed_count := v_changed_count + 1;
            ELSIF v_item_weight = p_new_weight THEN
                v_already_correct_count := v_already_correct_count + 1;
            END IF;
        END IF;

        v_new_items := v_new_items || jsonb_build_array(v_obj);
    END LOOP;

    IF v_changed_count = 0 THEN
        IF v_already_correct_count > 0 THEN
            RETURN jsonb_build_object(
                'success', true,
                'rectified', false,
                'idempotent', true,
                'order_id', p_order_id,
                'product_id', p_product_id,
                'weight', p_new_weight
            );
        END IF;
        RAISE EXCEPTION 'RECTIFICATION_ITEM_NOT_FOUND: No se halló ítem del producto % con peso %g en pedido %',
            p_product_id, p_expected_old_weight, p_order_id USING ERRCODE = 'P0001';
    END IF;

    INSERT INTO app_private.rectification_nonces (txid, order_id)
    VALUES (txid_current(), p_order_id)
    ON CONFLICT (txid, order_id) DO NOTHING;

    BEGIN
        UPDATE public.pedidos
        SET items = v_new_items
        WHERE id = p_order_id;
    EXCEPTION WHEN OTHERS THEN
        DELETE FROM app_private.rectification_nonces WHERE txid = txid_current() AND order_id = p_order_id;
        RAISE;
    END;

    DELETE FROM app_private.rectification_nonces WHERE txid = txid_current() AND order_id = p_order_id;

    INSERT INTO public.audit_logs (
        user_id,
        actor_socio_id,
        action,
        entity_type,
        entity_id,
        details
    ) VALUES (
        v_actor_uid,
        v_actor_socio_id,
        'INC_EST02_SNAPSHOT_WEIGHT_RECTIFIED',
        'pedidos',
        p_order_id::text,
        jsonb_build_object(
            'incident', v_incident,
            'reason', btrim(p_reason),
            'authorizing_admin_socio_id', v_auth_admin_socio_id,
            'authorizing_admin_auth_user_id', v_auth_admin_uid,
            'authorizing_admin_name', v_auth_admin_name,
            'technical_executor', v_tech_exec,
            'execution_role', v_execution_role,
            'executed_at', v_executed_at,
            'session_user', session_user,
            'product_id', p_product_id,
            'expected_old_weight', p_expected_old_weight,
            'new_weight', p_new_weight,
            'items_rectified', v_changed_count,
            'previous_items', v_order.items,
            'new_items', v_new_items
        )
    );

    RETURN jsonb_build_object(
        'success', true,
        'rectified', true,
        'idempotent', false,
        'order_id', p_order_id,
        'product_id', p_product_id,
        'items_rectified', v_changed_count,
        'old_weight', p_expected_old_weight,
        'new_weight', p_new_weight,
        'incident', v_incident,
        'authorizing_admin_socio_id', v_auth_admin_socio_id,
        'technical_executor', v_tech_exec,
        'execution_role', v_execution_role,
        'executed_at', v_executed_at
    );
END;
$$;

-- OBS-07: Acceso exclusivo vía mecanismo administrativo autorizado (service_role / postgres)
REVOKE ALL ON FUNCTION public.admin_rectify_order_item_weight(uuid, uuid, numeric, numeric, text, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_rectify_order_item_weight(uuid, uuid, numeric, numeric, text, uuid, text, text) TO service_role;

-- Actualización atómica de producto + auditoría de peso (Sección 2: evita actualización sin auditoría)
CREATE OR REPLACE FUNCTION public.admin_update_product_with_weight_audit(
    p_product_id uuid,
    p_updates jsonb,
    p_actor_user_id uuid DEFAULT NULL,
    p_actor_socio_id uuid DEFAULT NULL,
    p_weight_audit jsonb DEFAULT NULL
)
RETURNS public.products
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_jwt_role text := coalesce(auth.jwt()->>'role', '');
    v_actor_uid uuid := auth.uid();
    v_is_privileged boolean := false;
    v_updated public.products;
    v_set_clauses text[] := ARRAY[]::text[];
    v_sql text;
BEGIN
    v_is_privileged := (v_jwt_role = 'service_role')
        OR (v_actor_uid IS NULL AND v_jwt_role = '' AND session_user IN ('postgres', 'supabase_admin'));

    IF NOT v_is_privileged THEN
        RAISE EXCEPTION 'UNAUTHORIZED_PRODUCT_UPDATE: Requiere service_role' USING ERRCODE = '42501';
    END IF;

    IF p_updates IS NULL OR jsonb_typeof(p_updates) <> 'object' THEN
        RAISE EXCEPTION 'INVALID_PRODUCT_UPDATES: p_updates debe ser un objeto JSON' USING ERRCODE = '22023';
    END IF;

    IF p_updates ? 'nombre' THEN
        v_set_clauses := array_append(v_set_clauses, format('nombre = %L', p_updates->>'nombre'));
    END IF;
    IF p_updates ? 'tipo' THEN
        v_set_clauses := array_append(v_set_clauses, format('tipo = %L', p_updates->>'tipo'));
    END IF;
    IF p_updates ? 'descripcion' THEN
        v_set_clauses := array_append(v_set_clauses, format('descripcion = %L', p_updates->>'descripcion'));
    END IF;
    IF p_updates ? 'categoria' THEN
        v_set_clauses := array_append(v_set_clauses, format('categoria = %L', p_updates->>'categoria'));
    END IF;
    IF p_updates ? 'activo' THEN
        v_set_clauses := array_append(v_set_clauses, format('activo = %L::boolean', (p_updates->>'activo')::boolean));
    END IF;
    IF p_updates ? 'imagen' THEN
        v_set_clauses := array_append(v_set_clauses, format('imagen = %L', p_updates->>'imagen'));
    END IF;
    IF p_updates ? 'peso_gramos' THEN
        v_set_clauses := array_append(v_set_clauses, format('peso_gramos = %L::numeric', (p_updates->>'peso_gramos')::numeric));
    END IF;
    IF p_updates ? 'aporte_unidad' THEN
        IF p_updates->'aporte_unidad' IS NULL OR jsonb_typeof(p_updates->'aporte_unidad') = 'null' THEN
            v_set_clauses := array_append(v_set_clauses, 'aporte_unidad = NULL');
        ELSE
            v_set_clauses := array_append(v_set_clauses, format('aporte_unidad = %L::numeric', (p_updates->>'aporte_unidad')::numeric));
        END IF;
    END IF;
    IF p_updates ? 'stock_disponible' THEN
        v_set_clauses := array_append(v_set_clauses, format('stock_disponible = %L::integer', (p_updates->>'stock_disponible')::integer));
    END IF;
    IF p_updates ? 'last_audit_note' THEN
        v_set_clauses := array_append(v_set_clauses, format('last_audit_note = %L', p_updates->>'last_audit_note'));
    END IF;

    IF array_length(v_set_clauses, 1) IS NULL THEN
        SELECT * INTO v_updated FROM public.products WHERE id = p_product_id;
    ELSE
        v_sql := format('UPDATE public.products SET %s WHERE id = $1 RETURNING *', array_to_string(v_set_clauses, ', '));
        EXECUTE v_sql INTO v_updated USING p_product_id;
    END IF;

    IF v_updated.id IS NULL THEN
        RAISE EXCEPTION 'PRODUCT_NOT_FOUND: Producto % no encontrado', p_product_id USING ERRCODE = 'P0002';
    END IF;

    IF p_weight_audit IS NOT NULL THEN
        INSERT INTO public.audit_logs (
            user_id,
            actor_socio_id,
            action,
            entity_type,
            entity_id,
            details
        ) VALUES (
            p_actor_user_id,
            p_actor_socio_id,
            'PRODUCT_WEIGHT_UPDATED',
            'PRODUCT',
            p_product_id::text,
            p_weight_audit
        );
    END IF;

    RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_update_product_with_weight_audit(uuid, jsonb, uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_update_product_with_weight_audit(uuid, jsonb, uuid, uuid, jsonb) TO service_role;

-- OBS-08: Preserva 100% del comportamiento ordinario de stock; solo permite rectificación sin cambio de estado ni cantidades
CREATE OR REPLACE FUNCTION app_private.tr_check_and_adjust_stock_on_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_delta record;
    v_stock integer;
    v_actor uuid := auth.uid();
    v_role text;
    v_privileged boolean;
BEGIN
    IF EXISTS (
        SELECT 1 FROM app_private.rectification_nonces
        WHERE txid = txid_current() AND order_id = NEW.id
    ) AND OLD.estado IS NOT DISTINCT FROM NEW.estado
      AND NOT EXISTS (
        SELECT 1
        FROM public.order_stock_quantities(OLD.items) AS o
        FULL JOIN public.order_stock_quantities(NEW.items) AS n ON n.product_id = o.product_id
        WHERE coalesce(n.quantity, 0) <> coalesce(o.quantity, 0)
    ) THEN
        RETURN NEW;
    END IF;

    v_privileged := coalesce(auth.jwt()->>'role', '') = 'service_role'
        OR (v_actor IS NULL AND auth.jwt()->>'role' IS NULL AND session_user IN ('postgres', 'supabase_admin'));

    IF NOT v_privileged THEN
        SELECT lower(btrim(s.rol)) INTO v_role
        FROM public.socios AS s
        WHERE s.auth_user_id = v_actor
        ORDER BY CASE lower(btrim(s.rol)) WHEN 'admin' THEN 1 WHEN 'staff' THEN 2 ELSE 3 END
        LIMIT 1;

        IF coalesce(v_role, '') NOT IN ('admin', 'staff') AND NOT EXISTS (
            SELECT 1 FROM public.socios AS s
            WHERE s.id = NEW.socio_id AND s.auth_user_id = v_actor
        ) THEN
            RAISE EXCEPTION 'ORDER_STOCK_UNAUTHORIZED' USING ERRCODE = '42501';
        END IF;
    END IF;

    IF OLD.estado IN ('entregado', 'retirado', 'cancelado')
       AND (NEW.estado IS DISTINCT FROM OLD.estado OR NEW.items IS DISTINCT FROM OLD.items) THEN
        RAISE EXCEPTION 'ORDER_STOCK_TERMINAL_LOCKED: No se permite alterar stock desde estado terminal "%".', OLD.estado
            USING ERRCODE = '22023';
    END IF;

    IF OLD.items IS NOT DISTINCT FROM NEW.items
       AND (OLD.estado = 'cancelado') IS NOT DISTINCT FROM (NEW.estado = 'cancelado') THEN
        RETURN NEW;
    END IF;

    FOR v_delta IN
        SELECT coalesce(n.product_id, o.product_id) AS product_id,
               coalesce(n.quantity, 0) - coalesce(o.quantity, 0) AS quantity
        FROM public.order_stock_quantities(CASE WHEN OLD.estado = 'cancelado' THEN '[]'::jsonb ELSE OLD.items END) AS o
        FULL JOIN public.order_stock_quantities(CASE WHEN NEW.estado = 'cancelado' THEN '[]'::jsonb ELSE NEW.items END) AS n
            ON n.product_id = o.product_id
        WHERE coalesce(n.quantity, 0) <> coalesce(o.quantity, 0)
        ORDER BY coalesce(n.product_id, o.product_id)
    LOOP
        SELECT p.stock_disponible INTO v_stock FROM public.products AS p WHERE p.id = v_delta.product_id FOR UPDATE;
        IF NOT FOUND OR v_stock IS NULL THEN RAISE EXCEPTION 'ORDER_PRODUCT_UNAVAILABLE: %', v_delta.product_id; END IF;
        IF v_delta.quantity > 0 AND v_stock < v_delta.quantity THEN RAISE EXCEPTION 'ORDER_STOCK_INSUFFICIENT: %', v_delta.product_id; END IF;
        UPDATE public.products AS p
        SET stock_disponible = v_stock::bigint - v_delta.quantity,
            last_audit_note = 'Ajuste neto por pedido (' || NEW.estado || ')',
            last_audit_order_id = NEW.id
        WHERE p.id = v_delta.product_id;
    END LOOP;

    RETURN NEW;
END;
$function$;

-- OBS-09: Nonce válido únicamente cuando estado y cantidades no cambian (nunca habilita nuevas entregas)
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

REVOKE ALL ON FUNCTION public.fn_mej03_enforce_monthly_limit() FROM PUBLIC, anon, authenticated;

-- OBS-07/09: Permitir únicamente rectificación de peso_gramos con nonce privado dentro de enforce_order_state_machine
CREATE OR REPLACE FUNCTION app_private.enforce_order_state_machine()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_actor uuid := auth.uid();
    v_role text := NULL;
    v_is_privileged boolean := false;
    v_is_terminal boolean := OLD.estado IN ('entregado', 'retirado', 'cancelado');
    v_valid boolean := false;
BEGIN
    v_is_privileged := coalesce(auth.jwt()->>'role', '') = 'service_role'
        OR (v_actor IS NULL AND auth.jwt()->>'role' IS NULL AND session_user IN ('postgres', 'supabase_admin'));

    IF v_actor IS NOT NULL THEN
        SELECT lower(btrim(s.rol)) INTO v_role
        FROM public.socios AS s
        WHERE s.auth_user_id = v_actor
        ORDER BY CASE lower(btrim(s.rol)) WHEN 'admin' THEN 1 WHEN 'staff' THEN 2 ELSE 3 END
        LIMIT 1;
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.socio_id IS DISTINCT FROM OLD.socio_id
       OR NEW.tipo_pedido IS DISTINCT FROM OLD.tipo_pedido
       OR NEW.origen IS DISTINCT FROM OLD.origen
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id
       OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
       OR NEW.idempotency_payload_hash IS DISTINCT FROM OLD.idempotency_payload_hash THEN
        RAISE EXCEPTION 'ORDER_IMMUTABLE_FIELD: No está permitido modificar identidad, socio, tipo, origen o claves de creación del pedido.'
            USING ERRCODE = '42501';
    END IF;

    IF v_is_terminal THEN
        IF NEW.estado IS NOT DISTINCT FROM OLD.estado
           AND NEW.direccion_entrega IS NOT DISTINCT FROM OLD.direccion_entrega
           AND NEW.localidad IS NOT DISTINCT FROM OLD.localidad
           AND NEW.fecha_retiro_preferida IS NOT DISTINCT FROM OLD.fecha_retiro_preferida
           AND NEW.franja_horaria IS NOT DISTINCT FROM OLD.franja_horaria
           AND NEW.slot_id IS NOT DISTINCT FROM OLD.slot_id
           AND NEW.entrega_estimada IS NOT DISTINCT FROM OLD.entrega_estimada
           AND NEW.ubicacion_gps IS NOT DISTINCT FROM OLD.ubicacion_gps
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

        IF NEW.estado IS DISTINCT FROM OLD.estado
           OR NEW.items IS DISTINCT FROM OLD.items
           OR NEW.direccion_entrega IS DISTINCT FROM OLD.direccion_entrega
           OR NEW.localidad IS DISTINCT FROM OLD.localidad
           AND NEW.fecha_retiro_preferida IS DISTINCT FROM OLD.fecha_retiro_preferida THEN
            NULL;
        END IF;

        IF NEW.estado IS DISTINCT FROM OLD.estado
           OR NEW.items IS DISTINCT FROM OLD.items
           OR NEW.direccion_entrega IS DISTINCT FROM OLD.direccion_entrega
           OR NEW.localidad IS DISTINCT FROM OLD.localidad
           OR NEW.fecha_retiro_preferida IS DISTINCT FROM OLD.fecha_retiro_preferida
           OR NEW.franja_horaria IS DISTINCT FROM OLD.franja_horaria
           OR NEW.slot_id IS DISTINCT FROM OLD.slot_id
           OR NEW.entrega_estimada IS DISTINCT FROM OLD.entrega_estimada
           OR NEW.ubicacion_gps IS DISTINCT FROM OLD.ubicacion_gps THEN
            RAISE EXCEPTION 'ORDER_TERMINAL_IMMUTABLE: Un pedido en estado terminal "%" no admite cambios de estado, ítems ni logística.', OLD.estado
                USING ERRCODE = '22023';
        END IF;
        RETURN NEW;
    END IF;

    IF NEW.estado IS NOT DISTINCT FROM OLD.estado THEN
        RETURN NEW;
    END IF;

    v_valid := CASE OLD.estado
        WHEN 'pendiente' THEN NEW.estado IN ('confirmado', 'en_preparacion', 'cancelado')
        WHEN 'confirmado' THEN NEW.estado IN ('en_preparacion', 'listo_para_retiro', 'en_camino', 'retirado', 'entregado', 'cancelado')
        WHEN 'en_preparacion' THEN NEW.estado IN ('confirmado', 'listo_para_retiro', 'en_camino', 'cancelado')
        WHEN 'listo_para_retiro' THEN NEW.estado IN ('retirado', 'en_camino', 'en_preparacion', 'cancelado')
        WHEN 'en_camino' THEN NEW.estado IN ('entregado', 'en_preparacion', 'cancelado')
        ELSE false
    END;

    IF NOT v_valid THEN
        RAISE EXCEPTION 'INVALID_STATE_TRANSITION: Transición no permitida de "%" a "%".', OLD.estado, NEW.estado
            USING ERRCODE = '22023';
    END IF;

    IF NEW.estado = 'retirado' AND NEW.tipo_pedido <> 'retiro_sede' THEN
        RAISE EXCEPTION 'INVALID_ORDER_TYPE_FOR_STATUS: Un pedido "%" debe finalizar en "entregado", no en "retirado".', NEW.tipo_pedido
            USING ERRCODE = '22023';
    END IF;

    IF NEW.estado = 'entregado' AND NEW.tipo_pedido <> 'delivery' THEN
        RAISE EXCEPTION 'INVALID_ORDER_TYPE_FOR_STATUS: Un pedido "%" debe finalizar en "retirado", no en "entregado".', NEW.tipo_pedido
            USING ERRCODE = '22023';
    END IF;

    IF OLD.estado = 'en_camino' AND NEW.estado = 'cancelado' THEN
        IF NOT v_is_privileged AND coalesce(v_role, '') <> 'admin' THEN
            RAISE EXCEPTION 'ADMIN_EXCEPTION_REQUIRED: Solo un administrador puede cancelar un pedido ya despachado en camino.'
                USING ERRCODE = '42501';
        END IF;
        IF coalesce(btrim(NEW.motivo_admin), '') = '' THEN
            RAISE EXCEPTION 'CANCEL_MOTIVE_REQUIRED: La cancelación excepcional de un pedido en camino requiere motivo_admin.'
                USING ERRCODE = '22023';
        END IF;
    END IF;

    RETURN NEW;
END;
$function$;

-- OBS-07/09: Permitir rectificación autorizada vía service_role/postgres con nonce privado en enforce_order_operator
CREATE OR REPLACE FUNCTION public.enforce_order_operator()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
    IF TG_OP = 'UPDATE'
       AND OLD.estado IS NOT DISTINCT FROM NEW.estado
       AND NEW.created_by_user_id IS NOT DISTINCT FROM OLD.created_by_user_id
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

    PERFORM public.assert_order_actor(auth.uid(),false);
    IF TG_OP='INSERT' THEN
        IF NEW.estado IS DISTINCT FROM 'pendiente' OR NEW.created_by_user_id IS DISTINCT FROM auth.uid() THEN
            RAISE EXCEPTION 'ORDER_CREATION_BOUNDARY_REQUIRED' USING ERRCODE='42501';
        END IF;
        IF NEW.origen='admin' AND NOT EXISTS (SELECT 1 FROM public.socios WHERE auth_user_id=auth.uid() AND rol IN ('admin','staff')) THEN
            RAISE EXCEPTION 'ORDER_ORIGIN_FORBIDDEN' USING ERRCODE='42501';
        END IF;
        PERFORM public.assert_order_business(NEW.socio_id,NEW.items,NEW.tipo_pedido,NEW.direccion_entrega,NEW.localidad);
    ELSIF NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id THEN
        RAISE EXCEPTION 'ORDER_CREATOR_IMMUTABLE';
    END IF;
    RETURN NEW;
END
$function$;
