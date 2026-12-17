import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireStaff } from '@/app/lib/api-auth';

export const runtime = 'nodejs';

const supabaseAdmin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
);

const PENDING_STATUSES = new Set(['pendiente', 'confirmado', 'en_preparacion', 'listo_para_retiro', 'en_camino']);

async function countPendingOrdersForProduct(productId: string): Promise<number> {
    let count = 0;
    let from = 0;
    while (true) {
        const { data, error } = await supabaseAdmin
            .from('pedidos')
            .select('id, estado, archivado, items')
            .in('estado', Array.from(PENDING_STATUSES))
            .range(from, from + 999);
        if (error || !data || data.length === 0) break;
        for (const o of data) {
            if (o.archivado) continue;
            const items = Array.isArray(o.items) ? o.items : [];
            if (items.some((it: any) => String(it?.productoId || it?.producto?.id || '') === productId)) {
                count++;
            }
        }
        if (data.length < 1000) break;
        from += 1000;
    }
    return count;
}

export async function GET(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const access = await requireStaff(request, supabaseAdmin);
        if (access.response) return access.response;

        const { id } = await context.params;
        if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
            return NextResponse.json({ error: 'ID inválido' }, { status: 400 });
        }

        const pendingOrdersCount = await countPendingOrdersForProduct(id);
        return NextResponse.json({ pendingOrdersCount });
    } catch (e: any) {
        return NextResponse.json({ error: e?.message || 'Error consultando pedidos pendientes' }, { status: 500 });
    }
}

export async function POST(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const access = await requireStaff(request, supabaseAdmin);
        if (access.response || !access.user) {
            return access.response || NextResponse.json({ error: 'No autorizado' }, { status: 401 });
        }

        const { id } = await context.params;
        if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
            return NextResponse.json({ error: 'ID inválido' }, { status: 400 });
        }

        const body = await request.json().catch(() => null);
        if (!body || typeof body !== 'object') {
            return NextResponse.json({ error: 'Payload inválido' }, { status: 400 });
        }

        const previousPeso = Number(body.previous_peso);
        const nextPeso = Number(body.next_peso);
        const changeType = body.change_type === 'cambio_presentacion' ? 'cambio_presentacion' : 'correccion_error';
        const reason = String(body.reason || '').trim().slice(0, 500);
        if (!reason) {
            return NextResponse.json({ error: 'Motivo obligatorio al modificar el peso del producto' }, { status: 400 });
        }

        const pendingOrdersCount = await countPendingOrdersForProduct(id);
        const { data: actorSocio } = await supabaseAdmin
            .from('socios')
            .select('id')
            .eq('auth_user_id', access.user.id)
            .maybeSingle();

        const { error: auditErr } = await supabaseAdmin.from('audit_logs').insert({
            user_id: access.user.id,
            actor_socio_id: actorSocio?.id || null,
            action: 'PRODUCT_WEIGHT_UPDATED',
            entity_type: 'PRODUCT',
            entity_id: id,
            details: {
                previous_peso: Number.isFinite(previousPeso) ? previousPeso : null,
                next_peso: Number.isFinite(nextPeso) ? nextPeso : null,
                change_type: changeType,
                reason,
                pending_orders_count: pendingOrdersCount,
            },
        });
        if (auditErr) {
            return NextResponse.json({ error: auditErr.message }, { status: 500 });
        }

        return NextResponse.json({ success: true, pendingOrdersCount });
    } catch (e: any) {
        return NextResponse.json({ error: e?.message || 'Error registrando auditoría de peso' }, { status: 500 });
    }
}
