import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireStaff } from '@/app/lib/api-auth';

export const runtime = 'nodejs';

const supabaseAdmin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
);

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
            const msg = error.message || 'Error al regularizar entrega física';
            const status = /UNAUTHORIZED|42501/i.test(msg)
                ? 403
                : /ALREADY_REGULARIZED|ALREADY_FINALIZED|CANCELLED/i.test(msg)
                ? 409
                : /INVALID_|CONFIRMATION_REQUIRED/i.test(msg)
                ? 400
                : 400;
            return NextResponse.json({ error: msg }, { status });
        }

        return NextResponse.json({ success: true, result: data });
    } catch (e: any) {
        return NextResponse.json({ error: e?.message || 'Error interno al regularizar entrega' }, { status: 500 });
    }
}
