import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireStaff } from '@/app/lib/agent/order-auth';
import {
    computeMonthlyDispensationSummary,
    validateOrderDispensationItems,
    resolveMonthlyLimit,
    MonthlyLimitConfigInput,
} from '@/app/lib/monthly-dispensation';

export const runtime = 'nodejs';

export async function POST(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    const { id } = await context.params;
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !supabaseServiceKey) {
        return NextResponse.json({ error: 'Server configuration error' }, { status: 500 });
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
        auth: { autoRefreshToken: false, persistSession: false },
    });

    try {
        const access = await requireStaff(request, supabaseAdmin);
        if (access.response || !access.user || !access.userClient) {
            return access.response || NextResponse.json({ error: 'No autorizado' }, { status: 401 });
        }

        if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
            return NextResponse.json({ error: 'Identificador de pedido inválido' }, { status: 400 });
        }

        const body = await request.json().catch(() => ({}));
        const targetStatus = body.target_status;
        if (targetStatus !== 'entregado' && targetStatus !== 'retirado') {
            return NextResponse.json({ error: 'Estado de entrega inválido' }, { status: 400 });
        }

        const { data: order, error: ordErr } = await supabaseAdmin
            .from('pedidos')
            .select('id, socio_id, estado, items')
            .eq('id', id)
            .maybeSingle();

        if (ordErr || !order) {
            return NextResponse.json({ error: 'Pedido no encontrado' }, { status: 404 });
        }
        if (['cancelado', 'entregado', 'retirado'].includes(order.estado)) {
            return NextResponse.json(
                { error: `El pedido ya se encuentra en estado terminal '${order.estado}'.` },
                { status: 409 }
            );
        }

        const [{ data: cfgRows }, { data: socioRow }, { data: socioOrders }, { data: products }] = await Promise.all([
            supabaseAdmin.from('global_configs').select('key, value'),
            supabaseAdmin
                .from('socios')
                .select('id, limite_mensual_modo, limite_mensual_gramos')
                .eq('id', order.socio_id)
                .maybeSingle(),
            supabaseAdmin
                .from('pedidos')
                .select('id, estado, archivado, fecha_entrega_efectiva, items')
                .eq('socio_id', order.socio_id)
                .neq('estado', 'cancelado'),
            supabaseAdmin.from('products').select('id, tipo, peso_gramos, nombre'),
        ]);

        const cfgObj: MonthlyLimitConfigInput = {};
        for (const r of cfgRows || []) {
            (cfgObj as any)[r.key] = r.value;
        }
        const fallbackProductMap = new Map<string, { tipo?: string; peso_gramos?: number; nombre?: string }>();
        for (const p of products || []) {
            fallbackProductMap.set(p.id, p);
        }

        const limitResolution = resolveMonthlyLimit({
            globalConfigs: cfgObj,
            individualLimitGrams: socioRow?.limite_mensual_gramos,
            limiteMensualModo: socioRow?.limite_mensual_modo,
        });
        const summary = computeMonthlyDispensationSummary({
            orders: socioOrders || [],
            limitResolution,
            fallbackProductMap,
        });
        const validation = validateOrderDispensationItems(order.items, fallbackProductMap);
        if (!validation.valid) {
            return NextResponse.json(
                {
                    error: validation.reason,
                    code: 'INVALID_DISPENSATION_ITEMS',
                    summary,
                },
                { status: 409 }
            );
        }
        const projectedDispensed = Number((summary.dispensedGrams + validation.flowerGrams).toFixed(2));

        if (validation.flowerGrams > 0 && projectedDispensed > limitResolution.effectiveLimitGrams) {
            return NextResponse.json(
                {
                    error: `Límite mensual vigente excedido: ${summary.dispensedGrams}g dispensados en ${summary.monthLabel} + ${validation.flowerGrams}g de este pedido = ${projectedDispensed}g (límite vigente: ${limitResolution.effectiveLimitGrams}g).`,
                    code: 'MONTHLY_LIMIT_EXCEEDED',
                    summary,
                    limitDetails: {
                        effectiveLimitGrams: limitResolution.effectiveLimitGrams,
                        dispensedGrams: summary.dispensedGrams,
                        orderFlowerGrams: validation.flowerGrams,
                        projectedDispensedGrams: projectedDispensed,
                        excessGrams: Number(Math.max(0, projectedDispensed - limitResolution.effectiveLimitGrams).toFixed(2)),
                        availableGrams: summary.remainingAfterDispensedGrams,
                        monthLabel: summary.monthLabel,
                        limitMode: limitResolution.limitMode,
                    },
                },
                { status: 409 }
            );
        }

        const commandId = typeof body.command_id === 'string' ? body.command_id : crypto.randomUUID();
        const { data, error } = await access.userClient.rpc('transition_order_status_transaccional', {
            p_pedido_id: id,
            p_target_status: targetStatus,
            p_motivo: body.motivo || null,
            p_command_id: commandId,
        });

        if (error) {
            return NextResponse.json({ error: error.message }, { status: 400 });
        }

        return NextResponse.json({ success: true, result: data, monthlySummary: summary });
    } catch (e: any) {
        return NextResponse.json({ error: e.message || 'Error interno al confirmar entrega' }, { status: 500 });
    }
}
