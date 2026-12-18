import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireStaff } from '@/app/lib/api-auth';

export const runtime = 'nodejs';

const supabaseAdmin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
);

function normalizeUtf8Mojibake(input: string): string {
    if (!input) return input;
    if (/Ã[\u0080-\u00BF]/.test(input)) {
        try {
            const decoded = Buffer.from(input, 'latin1').toString('utf8');
            if (decoded && !decoded.includes('\uFFFD')) {
                return decoded;
            }
        } catch {
            // fallback to original string
        }
    }
    return input;
}

function formatRegularizeErrorMessage(rawMessage: string): string {
    const clean = normalizeUtf8Mojibake(rawMessage || '').trim();
    if (!clean) return 'No se pudo registrar la entrega realizada.';

    if (/INVALID_STATE_TRANSITION/i.test(clean)) {
        return 'El estado actual del pedido no admite esta transición. Verificá que el pedido siga pendiente o en curso e intentá nuevamente.';
    }
    if (/INVALID_ORDER_TYPE_FOR_STATUS/i.test(clean)) {
        return 'El estado de finalización no coincide con el tipo de pedido (delivery o retiro en sede).';
    }
    if (/ORDER_ALREADY_REGULARIZED_OR_FINALIZED/i.test(clean)) {
        return 'Este pedido ya fue entregado o regularizado anteriormente.';
    }
    if (/ORDER_CANCELLED_FORBIDDEN/i.test(clean)) {
        return 'No se puede regularizar un pedido que fue cancelado.';
    }
    if (/ORDER_TERMINAL_IMMUTABLE/i.test(clean)) {
        return 'El pedido ya se encuentra en un estado cerrado y no admite cambios.';
    }
    if (/DUPLICATE_REVIEW_REQUIRED/i.test(clean)) {
        return 'Se detectaron entregas coincidentes en ±24 horas; debés confirmar expresamente que las revisaste y que no es un duplicado.';
    }
    if (/INVALID_PHYSICAL_DATE_BEFORE_ORDER_CREATED/i.test(clean)) {
        return 'La fecha real de entrega no puede ser anterior a la fecha de creación del pedido.';
    }
    if (/INVALID_PHYSICAL_DATE/i.test(clean)) {
        return 'La fecha real de entrega ingresada no es válida o es futura.';
    }
    if (/INVALID_REASON/i.test(clean)) {
        return 'El motivo de regularización es obligatorio y debe tener al menos 5 caracteres.';
    }
    if (/INVALID_EVIDENCE/i.test(clean)) {
        return 'La referencia documental o evidencia es obligatoria (mínimo 3 caracteres).';
    }
    if (/INVALID_PAYMENT_AMOUNT/i.test(clean)) {
        return 'Cada aporte registrado debe tener un importe mayor a cero.';
    }
    if (/UNAUTHORIZED|42501/i.test(clean)) {
        return 'No contás con permisos de administrador activos para regularizar entregas.';
    }

    return clean.replace(/^[A-Z0-9_]{4,}:\s*/, '');
}

export async function GET(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const access = await requireStaff(request, supabaseAdmin);
        if (access.response || !access.user) {
            return access.response || NextResponse.json({ error: 'Requiere rol administrador activo' }, { status: 403 });
        }
        const { data: adminSocio } = await supabaseAdmin
            .from('socios')
            .select('id, rol, status')
            .eq('auth_user_id', access.user.id)
            .maybeSingle();
        if (!adminSocio || String(adminSocio.rol || '').trim().toLowerCase() !== 'admin' || String(adminSocio.status || '').trim().toLowerCase() !== 'active') {
            return NextResponse.json({ error: 'Requiere rol administrador activo' }, { status: 403 });
        }

        const { id } = await context.params;
        if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
            return NextResponse.json({ error: 'ID de pedido inválido' }, { status: 400 });
        }

        const { searchParams } = new URL(request.url);
        if (searchParams.get('mode') === 'check_duplicates') {
            const dtStr = String(searchParams.get('physical_delivered_at') || '').trim();
            const dt = new Date(dtStr);
            if (!dtStr || Number.isNaN(dt.getTime())) {
                return NextResponse.json({ duplicate_warnings: [] });
            }
            const { data: ord } = await supabaseAdmin
                .from('pedidos')
                .select('id, socio_id, items')
                .eq('id', id)
                .maybeSingle();
            if (!ord) return NextResponse.json({ duplicate_warnings: [] });

            const minTs = new Date(dt.getTime() - 86400_000).toISOString();
            const maxTs = new Date(dt.getTime() + 86400_000).toISOString();
            const { data: others } = await supabaseAdmin
                .from('pedidos')
                .select('id, estado, fecha_entrega_efectiva, total, items')
                .eq('socio_id', ord.socio_id)
                .neq('id', ord.id)
                .in('estado', ['entregado', 'retirado'])
                .gte('fecha_entrega_efectiva', minTs)
                .lte('fecha_entrega_efectiva', maxTs);

            const ordItemsJson = JSON.stringify(ord.items || []);
            const duplicate_warnings = (others || [])
                .filter((o: any) => JSON.stringify(o.items || []) === ordItemsJson)
                .map((o: any) => ({
                    order_id: o.id,
                    estado: o.estado,
                    fecha_entrega_efectiva: o.fecha_entrega_efectiva,
                    total: o.total,
                }));

            return NextResponse.json({ duplicate_warnings });
        }

        const { data: regData, error: regErr } = await supabaseAdmin.rpc('admin_get_order_physical_regularization', {
            p_order_id: id,
        });
        if (regErr) {
            return NextResponse.json({ error: regErr.message }, { status: 500 });
        }
        return NextResponse.json({ regularization: regData || null });
    } catch (e: any) {
        return NextResponse.json({ error: e?.message || 'Error consultando regularización' }, { status: 500 });
    }
}

export async function POST(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const access = await requireStaff(request, supabaseAdmin);
        if (access.response || !access.user) {
            return access.response || NextResponse.json({ error: 'Requiere rol administrador activo' }, { status: 403 });
        }

        const { id } = await context.params;
        if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
            return NextResponse.json({ error: 'ID de pedido inválido' }, { status: 400 });
        }

        const body = await request.json().catch(() => null);
        if (!body || typeof body !== 'object') {
            return NextResponse.json({ error: 'Payload inválido' }, { status: 400 });
        }

        const confirmOccurred = body.confirm_occurred === true;
        const targetStatus = body.target_status === 'retirado' ? 'retirado' : 'entregado';
        const physicalDeliveredAt = String(body.physical_delivered_at || '').trim();
        const reason = String(body.reason || '').trim();
        const evidenceRef = String(body.evidence_ref || '').trim();
        const commandId = typeof body.command_id === 'string' && /^[0-9a-f-]{36}$/i.test(body.command_id)
            ? body.command_id
            : crypto.randomUUID();

        if (!confirmOccurred) {
            return NextResponse.json({ error: 'Debe confirmar expresamente que la entrega física ya ocurrió.' }, { status: 400 });
        }
        const parsedDate = new Date(physicalDeliveredAt);
        if (!physicalDeliveredAt || Number.isNaN(parsedDate.getTime())) {
            return NextResponse.json({ error: 'Fecha real de entrega inválida.' }, { status: 400 });
        }
        if (parsedDate.getTime() > Date.now()) {
            return NextResponse.json({ error: 'La fecha real de entrega no puede ser futura.' }, { status: 400 });
        }
        if (reason.length < 5) {
            return NextResponse.json({ error: 'El motivo de regularización debe tener al menos 5 caracteres.' }, { status: 400 });
        }
        if (evidenceRef.length < 3) {
            return NextResponse.json({ error: 'La referencia documental o evidencia es obligatoria (mínimo 3 caracteres).' }, { status: 400 });
        }

        // OBS-06: La identidad del administrador siempre se obtiene de la sesión autenticada,
        // ignorando cualquier parámetro de suplantación enviado por el cliente.
        const { data: adminSocio, error: admErr } = await supabaseAdmin
            .from('socios')
            .select('id, nombre, apellido, rol, status')
            .eq('auth_user_id', access.user.id)
            .maybeSingle();

        if (admErr || !adminSocio || String(adminSocio.rol || '').trim().toLowerCase() !== 'admin' || String(adminSocio.status || '').trim().toLowerCase() !== 'active') {
            return NextResponse.json({ error: 'No se pudo verificar un administrador activo responsable.' }, { status: 403 });
        }

        // OBS-01: Los aportes recibidos se envían dentro de la misma transacción RPC atómica.
        const rawPayments = Array.isArray(body.payments) ? body.payments : [];
        const formattedPayments = rawPayments
            .filter((p: any) => Number(p?.monto ?? p?.amount ?? 0) > 0)
            .map((p: any) => ({
                monto: Number(p.monto ?? p.amount ?? 0),
                medio_de_pago: String(p.medio_de_pago ?? p.method ?? 'efectivo'),
                concepto: String(p.concepto || 'Aporte social de sostenimiento de cultivo solidario - Regularización entrega física'),
                referencia: p.referencia ?? p.reference ?? null,
            }));

        const { data, error } = await supabaseAdmin.rpc('admin_regularize_physical_delivery', {
            p_order_id: id,
            p_target_status: targetStatus,
            p_physical_delivered_at: parsedDate.toISOString(),
            p_reason: reason,
            p_evidence_ref: evidenceRef,
            p_confirm_occurred: true,
            p_authorizing_admin_id: adminSocio.id,
            p_technical_executor: 'api/admin/pedidos/regularize-physical-delivery',
            p_command_id: commandId,
            p_payments: formattedPayments,
            p_duplicate_reviewed: body.duplicate_reviewed === true,
        });

        if (error) {
            const rawMsg = error.message || 'Error al regularizar entrega física';
            console.error('[INC-EST-03] regularize-physical-delivery RPC error:', {
                orderId: id,
                code: error.code,
                message: rawMsg,
                details: error.details,
            });
            const status = /UNAUTHORIZED|42501/i.test(rawMsg)
                ? 403
                : /ALREADY_REGULARIZED|ALREADY_FINALIZED|CANCELLED|TERMINAL_IMMUTABLE/i.test(rawMsg)
                ? 409
                : /INVALID_|CONFIRMATION_REQUIRED|DUPLICATE_REVIEW_REQUIRED/i.test(rawMsg)
                ? 400
                : 400;
            return NextResponse.json({ error: formatRegularizeErrorMessage(rawMsg) }, { status });
        }

        return NextResponse.json({ success: true, result: data });
    } catch (e: any) {
        console.error('[INC-EST-03] regularize-physical-delivery unexpected error:', e);
        return NextResponse.json({ error: formatRegularizeErrorMessage(e?.message || 'Error interno al regularizar entrega') }, { status: 500 });
    }
}
