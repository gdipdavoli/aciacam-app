import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { authenticate, hasStaffRole } from '@/app/lib/api-auth';
import {
    computeMonthlyDispensationSummary,
    resolveMonthlyLimit,
    MonthlyLimitConfigInput,
} from '@/app/lib/monthly-dispensation';

export const runtime = 'nodejs';

export async function GET(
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
        const caller = await authenticate(request, supabaseAdmin);
        if (!caller) {
            return NextResponse.json({ error: 'Iniciá sesión para continuar' }, { status: 401 });
        }

        if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
            return NextResponse.json({ error: 'Identificador inválido' }, { status: 400 });
        }

        const { data: socio, error: socioErr } = await supabaseAdmin
            .from('socios')
            .select('id, auth_user_id, limite_mensual_modo, limite_mensual_gramos, limite_mensual_motivo, limite_mensual_actualizado_at')
            .eq('id', id)
            .maybeSingle();

        if (socioErr || !socio) {
            return NextResponse.json({ error: 'Socio no encontrado' }, { status: 404 });
        }

        if (socio.auth_user_id !== caller.id && !(await hasStaffRole(caller, supabaseAdmin))) {
            return NextResponse.json({ error: 'No tenés permisos para consultar las dispensas de otro socio' }, { status: 403 });
        }

        const [{ data: cfgRows }, { data: orders, error: ordErr }, { data: products }] = await Promise.all([
            supabaseAdmin.from('global_configs').select('key, value'),
            supabaseAdmin
                .from('pedidos')
                .select('id, estado, archivado, quota_month_start, fecha_entrega_efectiva, created_at, items')
                .eq('socio_id', id)
                .neq('estado', 'cancelado'),
            supabaseAdmin.from('products').select('id, tipo, peso_gramos, nombre'),
        ]);

        if (ordErr) {
            return NextResponse.json({ error: ordErr.message }, { status: 500 });
        }

        const cfgObj: MonthlyLimitConfigInput = {};
        for (const row of cfgRows || []) {
            (cfgObj as any)[row.key] = row.value;
        }

        const fallbackProductMap = new Map<string, { tipo?: string; peso_gramos?: number; nombre?: string }>();
        for (const p of products || []) {
            fallbackProductMap.set(p.id, p);
        }

        const limitResolution = resolveMonthlyLimit({
            globalConfigs: cfgObj,
            individualLimitGrams: socio.limite_mensual_gramos,
            limiteMensualModo: socio.limite_mensual_modo,
        });
        const summary = computeMonthlyDispensationSummary({
            orders: orders || [],
            limitResolution,
            fallbackProductMap,
        });

        return NextResponse.json(summary, {
            headers: { 'Cache-Control': 'private, no-store' },
        });
    } catch (e: any) {
        return NextResponse.json({ error: e.message || 'Error interno del servidor' }, { status: 500 });
    }
}
