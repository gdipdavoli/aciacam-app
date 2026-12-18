-- =============================================================================
-- INC-EST-03.1 (Hotfix P0): Permitir regularización administrativa de entregas
-- físicas desde estados no terminales compatibles (incluido 'pendiente')
-- mediante app_private.regularization_nonces, preservando intacta la
-- máquina de estados del flujo ordinario y corrigiendo encoding UTF-8.
-- =============================================================================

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
    v_is_regularization boolean := false;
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

    v_is_regularization := EXISTS (
        SELECT 1
        FROM app_private.regularization_nonces
        WHERE txid = txid_current()
          AND order_id = NEW.id
    );

    IF v_is_regularization THEN
        v_valid := OLD.estado IN ('pendiente', 'confirmado', 'en_preparacion', 'listo_para_retiro', 'en_camino')
            AND NEW.estado IN ('entregado', 'retirado')
            AND NEW.items IS NOT DISTINCT FROM OLD.items
            AND NEW.socio_id IS NOT DISTINCT FROM OLD.socio_id;
    ELSE
        v_valid := CASE OLD.estado
            WHEN 'pendiente' THEN NEW.estado IN ('confirmado', 'en_preparacion', 'cancelado')
            WHEN 'confirmado' THEN NEW.estado IN ('en_preparacion', 'listo_para_retiro', 'en_camino', 'retirado', 'entregado', 'cancelado')
            WHEN 'en_preparacion' THEN NEW.estado IN ('confirmado', 'listo_para_retiro', 'en_camino', 'cancelado')
            WHEN 'listo_para_retiro' THEN NEW.estado IN ('retirado', 'en_camino', 'en_preparacion', 'cancelado')
            WHEN 'en_camino' THEN NEW.estado IN ('entregado', 'en_preparacion', 'cancelado')
            ELSE false
        END;
    END IF;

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
