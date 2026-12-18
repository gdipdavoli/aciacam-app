-- INC-EST-03 (Revisión final OBS-01..OBS-06):
-- Registro administrativo atómico, seguro y auditado de entregas físicas ya realizadas por encima del límite interno.
-- Preserva 100% del control transaccional ordinario (MEJ-03/MEJ-06) e INC-EST-02.

CREATE SCHEMA IF NOT EXISTS app_private;

ALTER TABLE public.pedidos
    ADD COLUMN IF NOT EXISTS regularizado_fisicamente boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS regularizado_at timestamptz NULL;

CREATE TABLE IF NOT EXISTS app_private.regularization_nonces (
    txid bigint NOT NULL,
    order_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (txid, order_id)
);

-- Almacenamiento privado de detalles sensibles de regularización (nunca expuesto a socios vía PostgREST)
CREATE TABLE IF NOT EXISTS app_private.order_physical_regularizations (
    order_id uuid PRIMARY KEY REFERENCES public.pedidos(id) ON DELETE CASCADE,
    socio_id uuid NOT NULL,
    authorizing_admin_socio_id uuid NOT NULL,
    authorizing_admin_name text NULL,
    physical_delivered_at timestamptz NOT NULL,
    registered_at timestamptz NOT NULL DEFAULT now(),
    reason text NOT NULL,
    evidence_ref text NOT NULL,
    regulatory_status text NOT NULL,
    compliance_issues text[] NOT NULL DEFAULT ARRAY[]::text[],
    con_incidencia_regulatoria boolean NOT NULL DEFAULT false,
    duplicate_warnings jsonb NOT NULL DEFAULT '[]'::jsonb
);

REVOKE ALL ON SCHEMA app_private FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE app_private.regularization_nonces FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE app_private.order_physical_regularizations FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public.admin_regularize_physical_delivery(uuid, text, timestamptz, text, text, boolean, uuid, text, uuid, jsonb);

CREATE OR REPLACE FUNCTION public.admin_regularize_physical_delivery(
    p_order_id uuid,
    p_target_status text,
    p_physical_delivered_at timestamptz,
    p_reason text,
    p_evidence_ref text,
    p_confirm_occurred boolean DEFAULT false,
    p_authorizing_admin_id uuid DEFAULT NULL,
    p_technical_executor text DEFAULT NULL,
    p_command_id uuid DEFAULT NULL,
    p_payments jsonb DEFAULT '[]'::jsonb,
    p_duplicate_reviewed boolean DEFAULT false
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
    v_order record;
    v_socio record;
    v_ref_date date;
    v_month_start date;
    v_next_month_start date;
    v_general_limit numeric := 40;
    v_base_limit numeric := 40;
    v_limit_mode text := 'general';
    v_trans_active boolean := false;
    v_trans_grams numeric := null;
    v_trans_start date := null;
    v_trans_end date := null;
    v_effective_limit numeric := 40;
    v_limit_status text := 'accredited';
    v_order_grams numeric := 0;
    v_previous_dispensed numeric := 0;
    v_resulting_dispensed numeric := 0;
    v_excess_grams numeric := 0;
    v_compliance_issues text[] := ARRAY[]::text[];
    v_regulatory_status text := 'historical_verified_valid';
    v_repro_doc record;
    v_has_repro_table boolean := false;
    v_pagos_count integer := 0;
    v_pagos_sum numeric := 0;
    v_new_payments_count integer := 0;
    v_new_payments_sum numeric := 0;
    v_pay_item jsonb;
    v_pay_monto numeric;
    v_pay_method text;
    v_pay_concepto text;
    v_pay_ref text;
    v_dup_warnings jsonb := '[]'::jsonb;
    v_existing_reg_audit record;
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
    IF p_target_status NOT IN ('entregado', 'retirado') THEN
        RAISE EXCEPTION 'INVALID_TARGET_STATUS: Estado destino inválido (%).', p_target_status USING ERRCODE = '22023';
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
    IF p_payments IS NOT NULL AND jsonb_typeof(p_payments) <> 'array' THEN
        RAISE EXCEPTION 'INVALID_PAYMENTS_PAYLOAD: p_payments debe ser un arreglo JSON' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_order FROM public.pedidos WHERE id = p_order_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'ORDER_NOT_FOUND: Pedido % no encontrado', p_order_id USING ERRCODE = 'P0001';
    END IF;

    -- OBS-03: Coherencia temporal respecto a la creación del pedido
    IF v_order.created_at IS NOT NULL AND p_physical_delivered_at < v_order.created_at THEN
        RAISE EXCEPTION 'INVALID_PHYSICAL_DATE_BEFORE_ORDER_CREATED: La fecha física informada (%) es anterior a la creación del pedido (%). Registrar como incidencia documental para revisión específica.',
            p_physical_delivered_at, v_order.created_at USING ERRCODE = '22023';
    END IF;

    -- OBS-01/03: Idempotencia por command_id / bloqueo de regularización duplicada
    IF v_order.estado IN ('entregado', 'retirado') THEN
        IF v_order.regularizado_fisicamente = true AND p_command_id IS NOT NULL THEN
            SELECT id, details INTO v_existing_reg_audit
            FROM public.audit_logs
            WHERE action = 'ORDER_PHYSICAL_DELIVERY_REGULARIZED'
              AND entity_id = p_order_id::text
              AND details->>'command_id' = p_command_id::text
            LIMIT 1;
            IF FOUND THEN
                RETURN jsonb_build_object(
                    'success', true,
                    'regularized', false,
                    'idempotent', true,
                    'order_id', p_order_id,
                    'estado', v_order.estado,
                    'audit_id', v_existing_reg_audit.id,
                    'pagos_count', coalesce((v_existing_reg_audit.details->>'resulting_pagos_count')::int, 0),
                    'pagos_sum', coalesce((v_existing_reg_audit.details->>'resulting_pagos_sum')::numeric, 0)
                );
            END IF;
        END IF;
        RAISE EXCEPTION 'ORDER_ALREADY_REGULARIZED_OR_FINALIZED: El pedido % ya fue finalizado/regularizado (estado: %)', p_order_id, v_order.estado USING ERRCODE = 'P0001';
    END IF;

    IF lower(btrim(coalesce(v_order.estado, ''))) = 'cancelado' THEN
        RAISE EXCEPTION 'ORDER_CANCELLED_FORBIDDEN: No se puede regularizar un pedido cancelado' USING ERRCODE = 'P0001';
    END IF;

    -- Serializar con el mismo espacio de claves advisory lock que MEJ-03/MEJ-06/INC-EST-02
    PERFORM pg_advisory_xact_lock(hashtext('monthly_limit_' || v_order.socio_id::text));

    SELECT * INTO v_socio FROM public.socios WHERE id = v_order.socio_id;

    v_ref_date := (p_physical_delivered_at AT TIME ZONE 'America/Argentina/San_Luis')::date;
    v_month_start := date_trunc('month', v_ref_date)::date;
    v_next_month_start := (date_trunc('month', v_ref_date) + interval '1 month')::date;

    -- OBS-03: Detectar posibles entregas duplicadas ya registradas en +/- 24h para el mismo socio e ítems
    SELECT coalesce(jsonb_agg(jsonb_build_object(
        'order_id', p.id,
        'estado', p.estado,
        'fecha_entrega_efectiva', p.fecha_entrega_efectiva,
        'total', p.total
    )), '[]'::jsonb)
    INTO v_dup_warnings
    FROM public.pedidos p
    WHERE p.socio_id = v_order.socio_id
      AND p.id <> v_order.id
      AND p.estado IN ('entregado', 'retirado')
      AND p.fecha_entrega_efectiva IS NOT NULL
      AND abs(extract(epoch FROM (p.fecha_entrega_efectiva - p_physical_delivered_at))) <= 86400
      AND p.items = v_order.items;

    IF jsonb_array_length(v_dup_warnings) > 0 AND p_duplicate_reviewed IS NOT TRUE THEN
        RAISE EXCEPTION 'DUPLICATE_REVIEW_REQUIRED: Se detectaron entregas coincidentes en +-24h; requiere revisión expresa antes de confirmar.' USING ERRCODE = '22023';
    END IF;

    -- OBS-02: Verificación regulatoria histórica a v_ref_date (sin confundir estado actual con histórico)
    SELECT EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'documentos_socio'
    ) INTO v_has_repro_table;

    IF v_has_repro_table THEN
        SELECT d.fecha_emision, d.fecha_vencimiento, d.verificacion_estado
        INTO v_repro_doc
        FROM public.documentos_socio d
        WHERE d.socio_id::text = v_order.socio_id::text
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
        -- Existe documento REPROCANN que cubría la fecha física informada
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

    -- OBS-04: Resolver límite vigente y distinguir si pudo modificarse después de p_physical_delivered_at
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

    IF (to_jsonb(v_socio)->>'limite_mensual_actualizado_at') IS NOT NULL
       AND (to_jsonb(v_socio)->>'limite_mensual_actualizado_at')::timestamptz > p_physical_delivered_at THEN
        v_limit_status := 'unaccredited_limit_modified_after_delivery';
    ELSIF EXISTS (
        SELECT 1 FROM public.global_configs
        WHERE key IN ('limite_gramos_max', 'limite_transitorio_activo', 'limite_transitorio_gramos')
          AND updated_at > p_physical_delivered_at
    ) THEN
        v_limit_status := 'unaccredited_global_limit_modified_after_delivery';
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

    v_order_grams := public.fn_mej03_order_flower_grams(v_order.items);
    SELECT COALESCE(SUM(public.fn_mej03_order_flower_grams(p.items)), 0)
    INTO v_previous_dispensed
    FROM public.pedidos p
    WHERE p.socio_id = v_order.socio_id
      AND p.id <> v_order.id
      AND p.estado IN ('entregado', 'retirado')
      AND p.fecha_entrega_efectiva IS NOT NULL
      AND (p.fecha_entrega_efectiva AT TIME ZONE 'America/Argentina/San_Luis')::date >= v_month_start
      AND (p.fecha_entrega_efectiva AT TIME ZONE 'America/Argentina/San_Luis')::date < v_next_month_start;

    v_resulting_dispensed := v_previous_dispensed + v_order_grams;
    v_excess_grams := GREATEST(0, v_resulting_dispensed - v_effective_limit);

    SELECT count(*)::int, coalesce(sum(monto), 0)::numeric
    INTO v_pagos_count, v_pagos_sum
    FROM public.pagos
    WHERE pedido_id = p_order_id;

    INSERT INTO app_private.regularization_nonces (txid, order_id)
    VALUES (txid_current(), p_order_id)
    ON CONFLICT (txid, order_id) DO NOTHING;

    BEGIN
        UPDATE public.pedidos
        SET estado = p_target_status,
            fecha_entrega_efectiva = p_physical_delivered_at,
            regularizado_fisicamente = true,
            regularizado_at = v_registered_at
        WHERE id = p_order_id;
    EXCEPTION WHEN OTHERS THEN
        DELETE FROM app_private.regularization_nonces WHERE txid = txid_current() AND order_id = p_order_id;

    INSERT INTO app_private.order_physical_regularizations (
        order_id, socio_id, authorizing_admin_socio_id, authorizing_admin_name,
        physical_delivered_at, registered_at, reason, evidence_ref,
        regulatory_status, compliance_issues, con_incidencia_regulatoria, duplicate_warnings
    ) VALUES (
        p_order_id, v_order.socio_id, v_auth_admin_socio_id, v_auth_admin_name,
        p_physical_delivered_at, v_registered_at, btrim(p_reason), btrim(p_evidence_ref),
        v_regulatory_status, v_compliance_issues, (v_regulatory_status <> 'historical_verified_valid'), v_dup_warnings
    ) ON CONFLICT (order_id) DO NOTHING;
        RAISE;
    END;

    DELETE FROM app_private.regularization_nonces WHERE txid = txid_current() AND order_id = p_order_id;

    INSERT INTO app_private.order_physical_regularizations (
        order_id, socio_id, authorizing_admin_socio_id, authorizing_admin_name,
        physical_delivered_at, registered_at, reason, evidence_ref,
        regulatory_status, compliance_issues, con_incidencia_regulatoria, duplicate_warnings
    ) VALUES (
        p_order_id, v_order.socio_id, v_auth_admin_socio_id, v_auth_admin_name,
        p_physical_delivered_at, v_registered_at, btrim(p_reason), btrim(p_evidence_ref),
        v_regulatory_status, v_compliance_issues, (v_regulatory_status <> 'historical_verified_valid'), v_dup_warnings
    ) ON CONFLICT (order_id) DO NOTHING;

    -- OBS-01: Inserción atómica de nuevos aportes recibidos dentro de la misma transacción
    IF p_payments IS NOT NULL AND jsonb_array_length(p_payments) > 0 THEN
        FOR v_pay_item IN SELECT value FROM jsonb_array_elements(p_payments)
        LOOP
            v_pay_monto := coalesce(NULLIF(btrim(coalesce(v_pay_item->>'monto', v_pay_item->>'amount', '')), '')::numeric, 0);
            IF v_pay_monto <= 0 THEN
                RAISE EXCEPTION 'INVALID_PAYMENT_AMOUNT: Cada aporte debe ser mayor a 0' USING ERRCODE = '22023';
            END IF;
            v_pay_method := coalesce(nullif(btrim(coalesce(v_pay_item->>'medio_de_pago', v_pay_item->>'method', '')), ''), 'efectivo');
            v_pay_concepto := coalesce(nullif(btrim(coalesce(v_pay_item->>'concepto', '')), ''), 'Aporte social de sostenimiento de cultivo solidario - Regularización entrega física');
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
                p_order_id,
                v_order.socio_id,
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

    -- OBS-02: Incidencia separada si hay inconsistencia regulatoria o situación histórica no verificable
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
            p_order_id::text,
            jsonb_build_object(
                'socio_id', v_order.socio_id,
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
        'ORDER_PHYSICAL_DELIVERY_REGULARIZED',
        'pedidos',
        p_order_id::text,
        jsonb_build_object(
            'order_id', p_order_id,
            'socio_id', v_order.socio_id,
            'authorizing_admin_socio_id', v_auth_admin_socio_id,
            'authorizing_admin_name', v_auth_admin_name,
            'technical_executor', v_tech_exec,
            'execution_role', v_execution_role,
            'physical_delivered_at', p_physical_delivered_at,
            'registered_at', v_registered_at,
            'reason', btrim(p_reason),
            'evidence_ref', btrim(p_evidence_ref),
            'current_effective_limit', v_effective_limit,
            'limit_mode', v_limit_mode,
            'historical_limit_status', v_limit_status,
            'previous_dispensed_grams', v_previous_dispensed,
            'regularized_grams', v_order_grams,
            'resulting_dispensed_grams', v_resulting_dispensed,
            'excess_grams', v_excess_grams,
            'previous_status', v_order.estado,
            'new_status', p_target_status,
            'previous_pagos_count', v_pagos_count,
            'previous_pagos_sum', v_pagos_sum,
            'new_payments_count', v_new_payments_count,
            'new_payments_sum', v_new_payments_sum,
            'resulting_pagos_count', v_pagos_count + v_new_payments_count,
            'resulting_pagos_sum', v_pagos_sum + v_new_payments_sum,
            'order_total', coalesce(v_order.total, 0),
            'financial_difference', coalesce(v_order.total, 0) - (v_pagos_sum + v_new_payments_sum),
            'stock_impact', 'none_already_reserved',
            'regulatory_status', v_regulatory_status,
            'compliance_issues', v_compliance_issues,
            'compliance_incident_logged', (v_regulatory_status <> 'historical_verified_valid'),
            'duplicate_warnings', v_dup_warnings,
            'command_id', p_command_id,
            'previous_order_snapshot', to_jsonb(v_order)
        )
    );

    RETURN jsonb_build_object(
        'success', true,
        'regularized', true,
        'idempotent', false,
        'order_id', p_order_id,
        'socio_id', v_order.socio_id,
        'previous_status', v_order.estado,
        'new_status', p_target_status,
        'physical_delivered_at', p_physical_delivered_at,
        'registered_at', v_registered_at,
        'effective_limit', v_effective_limit,
        'historical_limit_status', v_limit_status,
        'previous_dispensed_grams', v_previous_dispensed,
        'regularized_grams', v_order_grams,
        'resulting_dispensed_grams', v_resulting_dispensed,
        'excess_grams', v_excess_grams,
        'previous_pagos_count', v_pagos_count,
        'previous_pagos_sum', v_pagos_sum,
        'new_payments_count', v_new_payments_count,
        'new_payments_sum', v_new_payments_sum,
        'pagos_count', v_pagos_count + v_new_payments_count,
        'pagos_sum', v_pagos_sum + v_new_payments_sum,
        'financial_difference', coalesce(v_order.total, 0) - (v_pagos_sum + v_new_payments_sum),
        'regulatory_status', v_regulatory_status,
        'compliance_issues', v_compliance_issues,
        'duplicate_warnings', v_dup_warnings
    );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_regularize_physical_delivery(uuid, text, timestamptz, text, text, boolean, uuid, text, uuid, jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_regularize_physical_delivery(uuid, text, timestamptz, text, text, boolean, uuid, text, uuid, jsonb, boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_get_order_physical_regularization(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, app_private, pg_temp
AS $$
DECLARE
    v_jwt_role text := coalesce(auth.jwt()->>'role', '');
    v_actor_uid uuid := auth.uid();
    v_row app_private.order_physical_regularizations;
BEGIN
    IF NOT (v_jwt_role = 'service_role' OR (v_actor_uid IS NULL AND v_jwt_role = '' AND session_user IN ('postgres', 'supabase_admin'))) THEN
        RAISE EXCEPTION 'UNAUTHORIZED_REGULARIZATION_READ' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_row FROM app_private.order_physical_regularizations WHERE order_id = p_order_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    RETURN to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_get_order_physical_regularization(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_order_physical_regularization(uuid) TO service_role;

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
       AND (v_trans_end IS NULL OR v_ref_date <= v_trans_end) THEN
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

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'app_private' AND p.proname = 'enforce_finalization_eligibility'
    ) THEN
        EXECUTE $fn$
        CREATE OR REPLACE FUNCTION app_private.enforce_finalization_eligibility()
        RETURNS trigger
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path TO 'pg_catalog', 'public', 'app_private'
        AS $body$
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
        $body$;
        $fn$;
    END IF;
END $$;
