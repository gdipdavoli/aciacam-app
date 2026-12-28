import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireStaff } from '@/app/lib/api-auth';
import { computeMonthlyDispensationSummaryForMonth, MonthlyLimitConfigInput, resolveMonthlyLimit, resolveOrderQuotaMonthKey } from '@/app/lib/monthly-dispensation';

export const runtime = 'nodejs';

const supabaseAdmin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
);

function formatNoOrderRegularizeError(rawMessage: string): { status: number; message: string } {
    const clean = String(rawMessage || '').trim();
    if (!clean) return { status: 500, message: 'No se pudo registrar la entrega sin pedido previo.' };

    if (/UNAUTHORIZED|42501/i.test(clean)) {
        return { status: 403, message: 'Requiere rol administrador activo para registrar entregas sin pedido previo.' };
    }
    if (/DUPLICATE_REVIEW_REQUIRED/i.test(clean)) {
        return { status: 409, message: 'Se detectaron entregas coincidentes en ±24 horas; debés confirmar expresamente que las revisaste y que no es un duplicado.' };
    }
    if (/CONFIRMATION_REQUIRED/i.test(clean)) {
        return { status: 400, message: 'Debés confirmar expresamente que la entrega física ya ocurrió.' };
    }
    if (/INVALID_PHYSICAL_DATE/i.test(clean)) {
        return { status: 400, message: 'La fecha real de entrega ingresada no es válida o es futura.' };
    }
    if (/INVALID_REASON/i.test(clean)) {
        return { status: 400, message: 'El motivo de regularización es obligatorio y debe tener al menos 5 caracteres.' };
    }
    if (/INVALID_EVIDENCE/i.test(clean)) {
        return { status: 400, message: 'La referencia documental o evidencia es obligatoria (mínimo 3 caracteres).' };
    }
    if (/INVALID_ITEMS|INVALID_ITEM_|PRODUCT_NOT_FOUND|INVALID_PRODUCT_APORTE/i.test(clean)) {
        return { status: 400, message: clean.replace(/^[A-Z0-9_]{4,}:\s*/, '') };
    }
    if (/INVALID_PAYMENT_AMOUNT/i.test(clean)) {
        return { status: 400, message: 'Cada aporte registrado debe tener un importe mayor a cero.' };
    }
    if (/Stock insuficiente/i.test(clean)) {
        return { status: 409, message: clean };
    }

    return { status: 400, message: clean.replace(/^[A-Z0-9_]{4,}:\s*/, '') };
}

async function requireActiveAdmin(request: NextRequest) {
    const access = await requireStaff(request, supabaseAdmin);
    if (access.response || !access.user) {
        return { error: access.response || NextResponse.json({ error: 'Requiere rol administrador activo' }, { status: 403 }), adminSocio: null, user: null };
    }
    const { data: adminSocio } = await supabaseAdmin
        .from('socios')
        .select('id, rol, status')
        .eq('auth_user_id', access.user.id)
        .maybeSingle();

    if (
        !adminSocio
        || String(adminSocio.rol || '').trim().toLowerCase() !== 'admin'
        || String(adminSocio.status || '').trim().toLowerCase() !== 'active'
    ) {
        return { error: NextResponse.json({ error: 'Requiere rol administrador activo' }, { status: 403 }), adminSocio: null, user: null };
    }
    return { error: null, adminSocio, user: access.user };
}

export async function GET(request: NextRequest) {
    try {
        const auth = await requireActiveAdmin(request);
        if (auth.error) return auth.error;

        const { searchParams } = new URL(request.url);
        const socioId = String(searchParams.get('socio_id') || '').trim();
        const dtStr = String(searchParams.get('physical_delivered_at') || '').trim();

        if (!socioId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(socioId)) {
            return NextResponse.json({ error: 'socio_id inválido' }, { status: 400 });
        }

        const dt = dtStr ? new Date(dtStr) : new Date();
        if (Number.isNaN(dt.getTime())) {
            return NextResponse.json({ error: 'physical_delivered_at inválido' }, { status: 400 });
        }

        const minTs = new Date(dt.getTime() - 86400_000).toISOString();
        const maxTs = new Date(dt.getTime() + 86400_000).toISOString();

        const [{ data: duplicates }, { data: socio }, { data: globalRows }, { data: socioOrders }] = await Promise.all([
            supabaseAdmin
                .from('pedidos')
                .select('id, estado, fecha_entrega_efectiva, total, items')
                .eq('socio_id', socioId)
                .in('estado', ['entregado', 'retirado'])
                .gte('fecha_entrega_efectiva', minTs)
                .lte('fecha_entrega_efectiva', maxTs),
            supabaseAdmin
                .from('socios')
                .select('id, limite_mensual_modo, limite_mensual_gramos')
                .eq('id', socioId)
                .maybeSingle(),
            supabaseAdmin
                .from('global_configs')
                .select('key, value')
                .in('key', [
                    'limite_gramos_max',
                    'limite_gramos_min',
                    'limite_transitorio_activo',
                    'limite_transitorio_gramos',
                    'limite_transitorio_inicio',
                    'limite_transitorio_fin',
                ]),
            supabaseAdmin
                .from('pedidos')
                .select('id, estado, fecha_entrega_efectiva, quota_month_start, created_at, items')
                .eq('socio_id', socioId)
                .neq('estado', 'cancelado'),
        ]);

        const monthKey = resolveOrderQuotaMonthKey({
            quota_month_start: undefined,
            fecha_entrega_efectiva: dt.toISOString(),
            created_at: dt.toISOString(),
        }) || dt.toISOString().slice(0, 7);

        const cfgObj: MonthlyLimitConfigInput = {};
        for (const row of globalRows || []) {
            (cfgObj as any)[row.key] = row.value;
        }

        const limitResolution = resolveMonthlyLimit({
            globalConfigs: cfgObj,
            individualLimitGrams: socio?.limite_mensual_gramos ?? null,
            limiteMensualModo: socio?.limite_mensual_modo ?? null,
            now: dt,
        });

        const quotaSummary = computeMonthlyDispensationSummaryForMonth({
            monthKey,
            orders: socioOrders || [],
            limitResolution,
        });

        return NextResponse.json({
            duplicate_warnings: duplicates || [],
            quota_summary: quotaSummary,
        });
    } catch (err: any) {
        return NextResponse.json({ error: err?.message || 'Error verificando regularización' }, { status: 500 });
    }
}

export async function POST(request: NextRequest) {
    try {
        const auth = await requireActiveAdmin(request);
        if (auth.error || !auth.adminSocio || !auth.user) return auth.error!;

        const body = await request.json();
        const socioId = String(body?.socio_id || '').trim();
        const tipoPedido = String(body?.tipo_pedido || 'retiro_sede').trim();
        const targetStatus = String(body?.target_status || (tipoPedido === 'delivery' ? 'entregado' : 'retirado')).trim();
        const items = Array.isArray(body?.items) ? body.items : [];
        const physicalDeliveredAt = String(body?.physical_delivered_at || '').trim();
        const reason = String(body?.reason || '').trim();
        const evidenceRef = String(body?.evidence_ref || '').trim();
        const confirmOccurred = body?.confirm_occurred === true;
        const commandId = body?.command_id ? String(body.command_id).trim() : null;
        const duplicateReviewed = body?.duplicate_reviewed === true;
        const notas = body?.notas ? String(body.notas).trim() : null;
        const payments = Array.isArray(body?.payments)
            ? body.payments.map((p: any) => ({
                  monto: Number(p?.monto ?? p?.amount ?? 0),
                  medio_de_pago: String(p?.medio_de_pago ?? p?.method ?? 'efectivo'),
                  concepto: p?.concepto ? String(p.concepto) : null,
                  referencia: p?.referencia ? String(p.referencia) : null,
              }))
            : [];

        const authHeader = request.headers.get('authorization') || '';
        const supabaseCaller = createClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
            {
                global: { headers: authHeader ? { Authorization: authHeader } : {} },
                auth: { autoRefreshToken: false, persistSession: false },
            }
        );

        const { data, error } = await supabaseCaller.rpc('admin_create_and_regularize_physical_delivery', {
            p_socio_id: socioId,
            p_tipo_pedido: tipoPedido,
            p_target_status: targetStatus,
            p_items: items,
            p_physical_delivered_at: physicalDeliveredAt,
            p_reason: reason,
            p_evidence_ref: evidenceRef,
            p_confirm_occurred: confirmOccurred,
            p_authorizing_admin_id: auth.adminSocio.id,
            p_technical_executor: `api/admin/pedidos/regularize-physical-delivery:${auth.user.id}`,
            p_command_id: commandId,
            p_payments: payments,
            p_duplicate_reviewed: duplicateReviewed,
            p_notas: notas,
        });

        if (error) {
            const mapped = formatNoOrderRegularizeError(error.message);
            return NextResponse.json({ error: mapped.message, code: error.code || null }, { status: mapped.status });
        }

        return NextResponse.json(data || { success: true });
    } catch (err: any) {
        const mapped = formatNoOrderRegularizeError(err?.message || '');
        return NextResponse.json({ error: mapped.message }, { status: mapped.status });
    }
}
