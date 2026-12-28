-- MEJ-LIM-04: Regularización administrativa segura de entregas físicas realizadas sin pedido previo
-- Permite al administrador activo registrar entregas físicas reales aun cuando el socio superó su límite mensual,
-- sin habilitar a socios o staff a crear pedidos ordinarios fuera de límite.

BEGIN;

-- 1) Actualizar fn_mej03_enforce_monthly_limit() para contemplar el nonce transaccional en INSERT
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

-- 2) Permitir el mismo nonce transaccional en INSERT para enforce_finalization_eligibility()
CREATE OR REPLACE FUNCTION app_private.enforce_finalization_eligibility()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app_private
AS $$
DECLARE
    v_eval jsonb;
    v_bloqueos text[];
BEGIN
    IF TG_OP = 'UPDATE'
       AND OLD.estado NOT IN ('entregado', 'retirado', 'cancelado')
       AND NEW.estado IN ('entregado', 'retirado')
       AND NEW.items IS NOT DISTINCT FROM OLD.items
       AND EXISTS (
           SELECT 1 FROM app_private.regularization_nonces
           WHERE txid = txid_current() AND order_id = NEW.id
       ) THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'INSERT'
       AND NEW.estado IN ('entregado', 'retirado')
       AND NEW.origen = 'admin'
       AND NEW.regularizado_fisicamente = true
       AND EXISTS (
           SELECT 1 FROM app_private.regularization_nonces
           WHERE txid = txid_current() AND order_id = NEW.id
       ) THEN
        RETURN NEW;
    END IF;

    IF NEW.estado IN ('entregado', 'retirado')
       AND (TG_OP = 'INSERT' OR OLD.estado IS DISTINCT FROM NEW.estado)
       AND NEW.socio_id IS NOT NULL THEN
        v_eval := public.evaluate_socio_dispensation_eligibility(NEW.socio_id);
        IF (v_eval->>'puedeFinalizarDispensa')::boolean IS NOT TRUE THEN
            SELECT ARRAY(SELECT jsonb_array_elements_text(v_eval->'bloqueosObligatorios')) INTO v_bloqueos;
            IF 'SOCIO_BLOQUEADO' = ANY(v_bloqueos) THEN
                RAISE EXCEPTION 'SOCIO_BLOQUEADO: No se puede finalizar dispensa con bloqueo preventivo o suspensión.';
            ELSIF 'REPROCANN_RECHAZADO' = ANY(v_bloqueos) THEN
                RAISE EXCEPTION 'REPROCANN_RECHAZADO: El trámite REPROCANN figura rechazado.';
            ELSIF 'REPROCANN_VENCIDO_CONFIRMADO' = ANY(v_bloqueos) THEN
                RAISE EXCEPTION 'REPROCANN_VENCIDO_CONFIRMADO: El certificado REPROCANN tiene vencimiento confirmado anterior a hoy.';
            ELSE
                RAISE EXCEPTION 'DISPENSATION_FINALIZATION_BLOCKED';
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

-- 3) Permitir el mismo nonce transaccional en INSERT para enforce_order_operator()
CREATE OR REPLACE FUNCTION public.enforce_order_operator()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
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

    IF TG_OP = 'UPDATE'
       AND OLD.estado NOT IN ('entregado', 'retirado', 'cancelado')
       AND NEW.estado IN ('entregado', 'retirado')
       AND NEW.items IS NOT DISTINCT FROM OLD.items
       AND NEW.created_by_user_id IS NOT DISTINCT FROM OLD.created_by_user_id
       AND EXISTS (
           SELECT 1 FROM app_private.regularization_nonces
           WHERE txid = txid_current() AND order_id = NEW.id
       ) THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'INSERT'
       AND NEW.estado IN ('entregado', 'retirado')
       AND NEW.origen = 'admin'
       AND NEW.regularizado_fisicamente = true
       AND EXISTS (
           SELECT 1 FROM app_private.regularization_nonces
           WHERE txid = txid_current() AND order_id = NEW.id
       ) THEN
        RETURN NEW;
    END IF;

    PERFORM public.assert_order_actor(auth.uid(), false);
    IF TG_OP = 'INSERT' THEN
        IF NEW.estado IS DISTINCT FROM 'pendiente' OR NEW.created_by_user_id IS DISTINCT FROM auth.uid() THEN
            RAISE EXCEPTION 'ORDER_CREATION_BOUNDARY_REQUIRED' USING ERRCODE = '42501';
        END IF;
        IF NEW.origen = 'admin' AND NOT EXISTS (SELECT 1 FROM public.socios WHERE auth_user_id = auth.uid() AND rol IN ('admin', 'staff')) THEN
            RAISE EXCEPTION 'ORDER_ORIGIN_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
        PERFORM public.assert_order_business(NEW.socio_id, NEW.items, NEW.tipo_pedido, NEW.direccion_entrega, NEW.localidad);
    ELSIF NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id THEN
        RAISE EXCEPTION 'ORDER_CREATOR_IMMUTABLE';
    END IF;
    RETURN NEW;
END;
$$;

-- 4) RPC exclusiva de administrador activo para regularizar entregas físicas realizadas sin pedido previo
CREATE OR REPLACE FUNCTION public.admin_create_and_regularize_physical_delivery(
    p_socio_id uuid,
    p_tipo_pedido text,
    p_target_status text,
    p_items jsonb,
    p_physical_delivered_at timestamptz,
    p_reason text,
    p_evidence_ref text,
    p_confirm_occurred boolean DEFAULT false,
    p_authorizing_admin_id uuid DEFAULT NULL,
    p_technical_executor text DEFAULT NULL,
    p_command_id uuid DEFAULT NULL,
    p_payments jsonb DEFAULT '[]'::jsonb,
    p_duplicate_reviewed boolean DEFAULT false,
    p_notas text DEFAULT NULL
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
    v_auth_admin_socio_id uuid := null;
    v_auth_admin_uid uuid := null;
    v_auth_admin_name text := null;
    v_tech_exec text := nullif(btrim(coalesce(p_technical_executor, '')), '');
    v_execution_role text;
    v_registered_at timestamptz := now();
    v_order_id uuid := gen_random_uuid();
    v_socio record;
    v_ref_date date;
    v_month_start date;
    v_next_month_start date;
    v_item jsonb;
    v_prod_id uuid;
    v_qty integer;
    v_prod record;
    v_unit_aporte numeric;
    v_item_peso numeric;
    v_items_snapshot jsonb := '[]'::jsonb;
    v_total numeric := 0;
    v_order_grams numeric := 0;
    v_general_limit numeric := 40;
    v_base_limit numeric := 40;
    v_limit_mode text := 'general';
    v_trans_active boolean := false;
    v_trans_grams numeric := null;
    v_trans_start date := null;
    v_trans_end date := null;
    v_effective_limit numeric := 40;
    v_previous_dispensed numeric := 0;
    v_resulting_dispensed numeric := 0;
    v_excess_grams numeric := 0;
    v_compliance_issues text[] := ARRAY[]::text[];
    v_regulatory_status text := 'historical_verified_valid';
    v_repro_doc record;
    v_has_repro_table boolean := false;
    v_new_payments_count integer := 0;
    v_new_payments_sum numeric := 0;
    v_pay_item jsonb;
    v_pay_monto numeric;
    v_pay_method text;
    v_pay_concepto text;
    v_pay_ref text;
    v_dup_warnings jsonb := '[]'::jsonb;
    v_existing_reg_audit record;
    v_audit_id uuid;
BEGIN
    v_is_privileged := (v_jwt_role = 'service_role')
        OR (v_actor_uid IS NULL AND v_jwt_role = '' AND session_user IN ('postgres', 'supabase_admin'));

    IF NOT v_is_privileged THEN
        IF v_actor_uid IS NULL THEN
            RAISE EXCEPTION 'UNAUTHORIZED_REGULARIZATION: Sesión no autenticada' USING ERRCODE = '42501';
        END IF;
        SELECT s.id, s.auth_user_id,
               btrim(coalesce(s.nombre, '') || coalesce(' ' || nullif(to_jsonb(s)->>'apellido', ''), ''))
        INTO v_auth_admin_socio_id, v_auth_admin_uid, v_auth_admin_name
        FROM public.socios s
        WHERE s.auth_user_id = v_actor_uid
          AND lower(btrim(s.rol)) = 'admin'
          AND lower(btrim(coalesce(s.status, ''))) = 'active'
        LIMIT 1;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'UNAUTHORIZED_REGULARIZATION: Requiere rol admin activo' USING ERRCODE = '42501';
        END IF;
        v_execution_role := 'authenticated_admin';
        v_tech_exec := coalesce(v_tech_exec, v_actor_uid::text);
    ELSE
        IF v_actor_uid IS NULL THEN
            IF p_authorizing_admin_id IS NULL THEN
                RAISE EXCEPTION 'UNAUTHORIZED_REGULARIZATION_ADMIN: Se requiere p_authorizing_admin_id de un administrador existente y activo' USING ERRCODE = '42501';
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
                RAISE EXCEPTION 'UNAUTHORIZED_REGULARIZATION_ADMIN: Administrador autorizante inexistente o inactivo' USING ERRCODE = '42501';
            END IF;
            IF v_tech_exec IS NULL OR length(v_tech_exec) < 3 THEN
                RAISE EXCEPTION 'INVALID_TECHNICAL_EXECUTOR: Ejecutor técnico obligatorio' USING ERRCODE = '22023';
            END IF;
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
                RAISE EXCEPTION 'UNAUTHORIZED_REGULARIZATION_ADMIN: Administrador autorizante inexistente o inactivo' USING ERRCODE = '42501';
            END IF;
            v_tech_exec := coalesce(v_tech_exec, v_actor_uid::text);
        END IF;
        v_execution_role := CASE WHEN v_jwt_role = 'service_role' THEN 'service_role' ELSE session_user END;
    END IF;

    IF p_confirm_occurred IS NOT TRUE THEN
        RAISE EXCEPTION 'CONFIRMATION_REQUIRED: Debe confirmar expresamente que la entrega física ya ocurrió' USING ERRCODE = '22023';
    END IF;
    IF p_socio_id IS NULL THEN
        RAISE EXCEPTION 'INVALID_SOCIO: Socio obligatorio' USING ERRCODE = '22023';
    END IF;
    IF p_tipo_pedido NOT IN ('retiro_sede', 'delivery') THEN
        RAISE EXCEPTION 'INVALID_TIPO_PEDIDO: Modalidad inválida (%).', p_tipo_pedido USING ERRCODE = '22023';
    END IF;
    IF p_target_status NOT IN ('entregado', 'retirado') THEN
        RAISE EXCEPTION 'INVALID_TARGET_STATUS: Estado destino inválido (%).', p_target_status USING ERRCODE = '22023';
    END IF;
    IF (p_tipo_pedido = 'retiro_sede' AND p_target_status <> 'retirado')
       OR (p_tipo_pedido = 'delivery' AND p_target_status <> 'entregado') THEN
        RAISE EXCEPTION 'INVALID_ORDER_TYPE_FOR_STATUS: El estado destino no coincide con la modalidad (% / %)', p_tipo_pedido, p_target_status USING ERRCODE = '22023';
    END IF;
    IF p_physical_delivered_at IS NULL OR p_physical_delivered_at > now() THEN
        RAISE EXCEPTION 'INVALID_PHYSICAL_DATE: La fecha real de entrega no puede ser nula ni futura' USING ERRCODE = '22023';
    END IF;
    IF p_reason IS NULL OR length(btrim(p_reason)) < 5 THEN
        RAISE EXCEPTION 'INVALID_REASON: Motivo de regularización obligatorio (mínimo 5 caracteres)' USING ERRCODE = '22023';
    END IF;
    IF p_evidence_ref IS NULL OR length(btrim(p_evidence_ref)) < 3 THEN
        RAISE EXCEPTION 'INVALID_EVIDENCE: Referencia documental o evidencia obligatoria (mínimo 3 caracteres)' USING ERRCODE = '22023';
    END IF;
    IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'INVALID_ITEMS: Debe especificar al menos un producto' USING ERRCODE = '22023';
    END IF;
    IF p_payments IS NOT NULL AND jsonb_typeof(p_payments) <> 'array' THEN
        RAISE EXCEPTION 'INVALID_PAYMENTS_PAYLOAD: p_payments debe ser un arreglo JSON' USING ERRCODE = '22023';
    END IF;

    -- Serializar idempotencia por command_id y cupo mensual por socio
    IF p_command_id IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtext('reg_no_order_cmd_' || p_command_id::text));
        SELECT id, details INTO v_existing_reg_audit
        FROM public.audit_logs
        WHERE action = 'ADMIN_CREATE_AND_REGULARIZE_PHYSICAL_DELIVERY'
          AND details->>'command_id' = p_command_id::text
        LIMIT 1;
        IF FOUND THEN
            RETURN jsonb_build_object(
                'success', true,
                'regularized', false,
                'idempotent', true,
                'order_id', (v_existing_reg_audit.details->>'order_id')::uuid,
                'estado', v_existing_reg_audit.details->>'target_status',
                'audit_id', v_existing_reg_audit.id,
                'pagos_count', coalesce((v_existing_reg_audit.details->>'new_payments_count')::int, 0),
                'pagos_sum', coalesce((v_existing_reg_audit.details->>'new_payments_sum')::numeric, 0)
            );
        END IF;
    END IF;

    v_ref_date := (p_physical_delivered_at AT TIME ZONE 'America/Argentina/San_Luis')::date;
    v_month_start := date_trunc('month', v_ref_date)::date;
    v_next_month_start := (date_trunc('month', v_ref_date) + interval '1 month')::date;

    PERFORM pg_advisory_xact_lock(
        hashtext('monthly_limit_' || p_socio_id::text || '_' || to_char(v_month_start, 'YYYY-MM'))
    );

    SELECT * INTO v_socio FROM public.socios WHERE id = p_socio_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'SOCIO_NOT_FOUND: Socio % no encontrado', p_socio_id USING ERRCODE = 'P0001';
    END IF;

    -- Resolver productos autoritativamente desde catálogo para snapshot, total y gramos
    FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
    LOOP
        IF coalesce(v_item->>'productoId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            RAISE EXCEPTION 'INVALID_ITEM_PRODUCT: Producto inválido en ítems' USING ERRCODE = '22023';
        END IF;
        IF coalesce(v_item->>'cantidad', '') !~ '^[1-9][0-9]*$' THEN
            RAISE EXCEPTION 'INVALID_ITEM_QUANTITY: Cada producto requiere cantidad entera positiva' USING ERRCODE = '22023';
        END IF;
        v_prod_id := (v_item->>'productoId')::uuid;
        v_qty := (v_item->>'cantidad')::integer;

        SELECT id, nombre, tipo, peso_gramos, precio, to_jsonb(products) AS raw_json
        INTO v_prod
        FROM public.products
        WHERE id = v_prod_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'PRODUCT_NOT_FOUND: Producto % inexistente', v_prod_id USING ERRCODE = 'P0001';
        END IF;

        v_unit_aporte := COALESCE(NULLIF(v_prod.raw_json->>'aporte_unidad', '')::numeric, v_prod.precio);
        IF v_unit_aporte IS NULL OR v_unit_aporte <= 0 THEN
            RAISE EXCEPTION 'INVALID_PRODUCT_APORTE: El producto % no tiene aporte configurado', v_prod.nombre USING ERRCODE = '22023';
        END IF;

        v_item_peso := COALESCE(v_prod.peso_gramos, 0);
        v_total := v_total + (v_unit_aporte * v_qty);
        v_items_snapshot := v_items_snapshot || jsonb_build_array(
            jsonb_build_object(
                'productoId', v_prod.id,
                'productoNombre', v_prod.nombre,
                'tipo', v_prod.tipo,
                'cantidad', v_qty,
                'peso_gramos', v_item_peso,
                'precioUnitario', v_unit_aporte
            )
        );
    END LOOP;

    v_order_grams := public.fn_mej03_order_flower_grams(v_items_snapshot);

    -- Control de duplicados en +/- 24h para mismo socio (cualquier entrega reciente o coincidencia de gramos)
    SELECT coalesce(jsonb_agg(jsonb_build_object(
        'order_id', p.id,
        'estado', p.estado,
        'fecha_entrega_efectiva', p.fecha_entrega_efectiva,
        'total', p.total
    )), '[]'::jsonb)
    INTO v_dup_warnings
    FROM public.pedidos p
    WHERE p.socio_id = p_socio_id
      AND p.estado IN ('entregado', 'retirado')
      AND p.fecha_entrega_efectiva IS NOT NULL
      AND abs(extract(epoch FROM (p.fecha_entrega_efectiva - p_physical_delivered_at))) <= 86400
      AND (p.items = v_items_snapshot OR p.total = v_total);

    IF jsonb_array_length(v_dup_warnings) > 0 AND p_duplicate_reviewed IS NOT TRUE THEN
        RAISE EXCEPTION 'DUPLICATE_REVIEW_REQUIRED: Se detectaron entregas coincidentes en +-24h; requiere revisión expresa antes de confirmar.' USING ERRCODE = '22023';
    END IF;

    -- Evaluación regulatoria histórica a v_ref_date
    SELECT EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'documentos_socio'
    ) INTO v_has_repro_table;

    IF v_has_repro_table THEN
        SELECT d.fecha_emision, d.fecha_vencimiento, d.verificacion_estado
        INTO v_repro_doc
        FROM public.documentos_socio d
        WHERE d.socio_id::text = p_socio_id::text
          AND lower(btrim(coalesce(d.tipo, ''))) LIKE '%reprocann%'
          AND d.fecha_emision IS NOT NULL
          AND d.fecha_emision::date <= v_ref_date
          AND (d.fecha_vencimiento IS NULL OR d.fecha_vencimiento::date >= v_ref_date)
        ORDER BY d.is_current DESC, d.fecha_emision DESC
        LIMIT 1;
    END IF;

    IF coalesce(v_socio.bloqueado, false) = true THEN
        v_compliance_issues := array_append(v_compliance_issues, 'socio_bloqueado_actualmente');
    END IF;
    IF lower(btrim(coalesce(v_socio.reprocann_estado, ''))) = 'rechazado' THEN
        v_compliance_issues := array_append(v_compliance_issues, 'reprocann_rechazado');
    END IF;

    IF v_has_repro_table AND v_repro_doc.fecha_emision IS NOT NULL
       AND (v_repro_doc.fecha_vencimiento IS NULL OR v_repro_doc.fecha_vencimiento::date >= v_ref_date)
       AND coalesce(v_repro_doc.verificacion_estado, '') <> 'rechazado' THEN
        IF coalesce(array_length(v_compliance_issues, 1), 0) > 0 THEN
            v_regulatory_status := 'historical_inconsistency';
        ELSE
            v_regulatory_status := 'historical_verified_valid';
        END IF;
    ELSIF (to_jsonb(v_socio)->>'reprocann_fecha_alta') IS NOT NULL
          AND (to_jsonb(v_socio)->>'reprocann_fecha_vencimiento') IS NOT NULL THEN
        IF NULLIF(btrim(to_jsonb(v_socio)->>'reprocann_fecha_alta'), '')::date <= v_ref_date
           AND NULLIF(btrim(to_jsonb(v_socio)->>'reprocann_fecha_vencimiento'), '')::date >= v_ref_date
           AND lower(btrim(coalesce(v_socio.reprocann_estado, ''))) = 'vigente'
           AND coalesce(v_socio.bloqueado, false) = false THEN
            v_regulatory_status := 'historical_verified_valid';
        ELSE
            IF NULLIF(btrim(to_jsonb(v_socio)->>'reprocann_fecha_vencimiento'), '')::date < v_ref_date THEN
                v_compliance_issues := array_append(v_compliance_issues, 'reprocann_vencido_en_fecha_entrega');
            END IF;
            v_regulatory_status := 'historical_inconsistency';
        END IF;
    ELSE
        v_compliance_issues := array_append(v_compliance_issues, 'situacion_historica_no_verificable');
        v_regulatory_status := 'historical_unverifiable';
    END IF;

    -- Calcular consumo previo y exceso para auditoría
    SELECT COALESCE(NULLIF(value #>> '{}', '')::numeric, 40) INTO v_general_limit
    FROM public.global_configs WHERE key = 'limite_gramos_max';

    IF coalesce(to_jsonb(v_socio)->>'limite_mensual_modo', 'general') = 'individual'
       AND NULLIF(to_jsonb(v_socio)->>'limite_mensual_gramos', '')::numeric > 0 THEN
        v_base_limit := (to_jsonb(v_socio)->>'limite_mensual_gramos')::numeric;
        v_limit_mode := 'individual';
    ELSE
        v_base_limit := GREATEST(COALESCE(v_general_limit, 40), 0);
        v_limit_mode := 'general';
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
        v_limit_mode := 'transitory';
    END IF;

    SELECT COALESCE(SUM(public.fn_mej03_order_flower_grams(p.items)), 0)
    INTO v_previous_dispensed
    FROM public.pedidos p
    WHERE p.socio_id = p_socio_id
      AND p.estado IN ('entregado', 'retirado')
      AND public.fn_mej04_order_quota_month_start(p.quota_month_start, p.fecha_entrega_efectiva, p.created_at) = v_month_start;

    v_resulting_dispensed := v_previous_dispensed + v_order_grams;
    v_excess_grams := GREATEST(0, v_resulting_dispensed - v_effective_limit);

    -- Nonce privado de un solo uso ligado a la transacción actual
    INSERT INTO app_private.regularization_nonces (txid, order_id)
    VALUES (txid_current(), v_order_id)
    ON CONFLICT (txid, order_id) DO NOTHING;

    BEGIN
        INSERT INTO public.pedidos (
            id,
            socio_id,
            estado,
            tipo_pedido,
            origen,
            created_by_user_id,
            total,
            items,
            fecha_entrega_efectiva,
            quota_month_start,
            regularizado_fisicamente,
            regularizado_at
        ) VALUES (
            v_order_id,
            p_socio_id,
            p_target_status,
            p_tipo_pedido,
            'admin',
            coalesce(v_auth_admin_uid, v_actor_uid),
            v_total,
            v_items_snapshot,
            p_physical_delivered_at,
            v_month_start,
            true,
            v_registered_at
        );
    EXCEPTION WHEN OTHERS THEN
        DELETE FROM app_private.regularization_nonces WHERE txid = txid_current() AND order_id = v_order_id;
        RAISE;
    END;

    DELETE FROM app_private.regularization_nonces WHERE txid = txid_current() AND order_id = v_order_id;

    INSERT INTO app_private.order_physical_regularizations (
        order_id, socio_id, authorizing_admin_socio_id, authorizing_admin_name,
        physical_delivered_at, registered_at, reason, evidence_ref,
        regulatory_status, compliance_issues, con_incidencia_regulatoria, duplicate_warnings
    ) VALUES (
        v_order_id, p_socio_id, v_auth_admin_socio_id, v_auth_admin_name,
        p_physical_delivered_at, v_registered_at, btrim(p_reason), btrim(p_evidence_ref),
        v_regulatory_status, v_compliance_issues, (v_regulatory_status <> 'historical_verified_valid'), v_dup_warnings
    );

    -- Inserción atómica de aportes recibidos en la misma transacción
    IF p_payments IS NOT NULL AND jsonb_array_length(p_payments) > 0 THEN
        FOR v_pay_item IN SELECT value FROM jsonb_array_elements(p_payments)
        LOOP
            v_pay_monto := coalesce(NULLIF(btrim(coalesce(v_pay_item->>'monto', v_pay_item->>'amount', '')), '')::numeric, 0);
            IF v_pay_monto <= 0 THEN
                RAISE EXCEPTION 'INVALID_PAYMENT_AMOUNT: Cada aporte debe ser mayor a 0' USING ERRCODE = '22023';
            END IF;
            v_pay_method := coalesce(nullif(btrim(coalesce(v_pay_item->>'medio_de_pago', v_pay_item->>'method', '')), ''), 'efectivo');
            v_pay_concepto := coalesce(nullif(btrim(coalesce(v_pay_item->>'concepto', '')), ''), 'Aporte social de sostenimiento - Regularización entrega física sin pedido previo');
            v_pay_ref := nullif(btrim(coalesce(v_pay_item->>'referencia', v_pay_item->>'reference', '')), '');

            INSERT INTO public.pagos (
                pedido_id,
                socio_id,
                monto,
                medio_de_pago,
                concepto,
                referencia,
                created_by
            ) VALUES (
                v_order_id,
                p_socio_id,
                v_pay_monto,
                v_pay_method,
                v_pay_concepto,
                v_pay_ref,
                v_auth_admin_uid
            );
            v_new_payments_count := v_new_payments_count + 1;
            v_new_payments_sum := v_new_payments_sum + v_pay_monto;
        END LOOP;
    END IF;

    IF v_regulatory_status <> 'historical_verified_valid' THEN
        INSERT INTO public.audit_logs (
            user_id,
            actor_socio_id,
            action,
            entity_type,
            entity_id,
            details
        ) VALUES (
            v_actor_uid,
            v_auth_admin_socio_id,
            'REGULARIZATION_COMPLIANCE_INCIDENT',
            'pedidos',
            v_order_id::text,
            jsonb_build_object(
                'socio_id', p_socio_id,
                'without_prior_order', true,
                'physical_delivered_at', p_physical_delivered_at,
                'physical_date_san_luis', v_ref_date,
                'regulatory_status', v_regulatory_status,
                'compliance_issues', v_compliance_issues,
                'authorizing_admin_socio_id', v_auth_admin_socio_id,
                'technical_executor', v_tech_exec,
                'reason', btrim(p_reason),
                'evidence_ref', btrim(p_evidence_ref),
                'authorized_dispensation', false,
                'review_status', 'pending_admin_legal_review'
            )
        );
    END IF;

    INSERT INTO public.audit_logs (
        user_id,
        actor_socio_id,
        action,
        entity_type,
        entity_id,
        details
    ) VALUES (
        v_actor_uid,
        v_auth_admin_socio_id,
        'ADMIN_CREATE_AND_REGULARIZE_PHYSICAL_DELIVERY',
        'pedidos',
        v_order_id::text,
        jsonb_build_object(
            'order_id', v_order_id,
            'socio_id', p_socio_id,
            'without_prior_order', true,
            'target_status', p_target_status,
            'tipo_pedido', p_tipo_pedido,
            'total', v_total,
            'order_grams', v_order_grams,
            'previous_dispensed_grams', v_previous_dispensed,
            'resulting_dispensed_grams', v_resulting_dispensed,
            'effective_limit_grams', v_effective_limit,
            'excess_grams', v_excess_grams,
            'limit_mode', v_limit_mode,
            'quota_month_start', v_month_start,
            'physical_delivered_at', p_physical_delivered_at,
            'reason', btrim(p_reason),
            'evidence_ref', btrim(p_evidence_ref),
            'command_id', p_command_id,
            'authorizing_admin_socio_id', v_auth_admin_socio_id,
            'authorizing_admin_name', v_auth_admin_name,
            'technical_executor', v_tech_exec,
            'execution_role', v_execution_role,
            'new_payments_count', v_new_payments_count,
            'new_payments_sum', v_new_payments_sum,
            'notas', nullif(btrim(coalesce(p_notas, '')), ''),
            'duplicate_warnings', v_dup_warnings
        )
    ) RETURNING id INTO v_audit_id;

    RETURN jsonb_build_object(
        'success', true,
        'regularized', true,
        'idempotent', false,
        'without_prior_order', true,
        'order_id', v_order_id,
        'estado', p_target_status,
        'total', v_total,
        'order_grams', v_order_grams,
        'quota_month_start', v_month_start,
        'excess_grams', v_excess_grams,
        'audit_id', v_audit_id,
        'pagos_count', v_new_payments_count,
        'pagos_sum', v_new_payments_sum,
        'regulatory_status', v_regulatory_status,
        'duplicate_warnings', v_dup_warnings
    );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_create_and_regularize_physical_delivery(
    uuid, text, text, jsonb, timestamptz, text, text, boolean, uuid, text, uuid, jsonb, boolean, text
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_create_and_regularize_physical_delivery(
    uuid, text, text, jsonb, timestamptz, text, text, boolean, uuid, text, uuid, jsonb, boolean, text
) TO authenticated, service_role;

COMMIT;
