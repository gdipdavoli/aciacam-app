import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireStaff } from '@/app/lib/api-auth';

export const runtime = 'nodejs';

const supabaseAdmin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
);

const ALLOWED_KEYS = new Set([
    'aporte_por_gramo',
    'limite_gramos_min',
    'limite_gramos_max',
    'limite_gramos_nuevos_socios',
    'limite_transitorio_activo',
    'limite_transitorio_gramos',
    'limite_transitorio_inicio',
    'limite_transitorio_fin',
]);

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(val: string): boolean {
    if (!ISO_DATE_RE.test(val)) return false;
    const d = new Date(`${val}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === val;
}

export async function POST(request: Request) {
    try {
        const access = await requireStaff(request, supabaseAdmin);
        if (access.response || !access.user) {
            return access.response || NextResponse.json({ error: 'No autorizado' }, { status: 401 });
        }

        const body = await request.json().catch(() => null);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return NextResponse.json({ error: 'Payload inválido' }, { status: 400 });
        }

        const rawConfigs = body.configs && typeof body.configs === 'object' ? body.configs : body;
        const sanitized: Record<string, any> = {};

        for (const [key, val] of Object.entries(rawConfigs)) {
            if (ALLOWED_KEYS.has(key)) sanitized[key] = val;
        }

        if (Object.keys(sanitized).length === 0) {
            return NextResponse.json({ error: 'No se enviaron parámetros de configuración válidos' }, { status: 400 });
        }

        const { data: currentRows, error: curErr } = await supabaseAdmin
            .from('global_configs')
            .select('key, value');
        if (curErr) {
            return NextResponse.json({ error: 'Error consultando configuración actual' }, { status: 500 });
        }

        const previousMap: Record<string, any> = {};
        for (const row of currentRows || []) {
            previousMap[row.key] = row.value;
        }

        const merged = { ...previousMap, ...sanitized };

        const aportePorGramo = Number(merged.aporte_por_gramo ?? 10000);
        if (!Number.isFinite(aportePorGramo) || aportePorGramo < 0) {
            return NextResponse.json({ error: 'El aporte por gramo debe ser un número mayor o igual a 0.' }, { status: 400 });
        }

        const limiteMin = Number(merged.limite_gramos_min ?? 0);
        if (!Number.isFinite(limiteMin) || limiteMin < 0) {
            return NextResponse.json({ error: 'El límite mínimo mensual debe ser un número mayor o igual a 0.' }, { status: 400 });
        }

        const limiteMax = Number(merged.limite_gramos_max ?? 40);
        if (!Number.isFinite(limiteMax) || limiteMax <= 0) {
            return NextResponse.json({ error: 'El límite máximo mensual general debe ser mayor a 0.' }, { status: 400 });
        }

        if (limiteMin > limiteMax) {
            return NextResponse.json({ error: 'El límite mínimo mensual no puede superar el límite máximo general.' }, { status: 400 });
        }

        const limiteNuevosSocios = Number(merged.limite_gramos_nuevos_socios ?? 20);
        if (!Number.isFinite(limiteNuevosSocios) || limiteNuevosSocios < 0) {
            return NextResponse.json({ error: 'El límite predeterminado para nuevos socios debe ser mayor o igual a 0.' }, { status: 400 });
        }

        const transActivo = merged.limite_transitorio_activo === true || merged.limite_transitorio_activo === 'true';
        const transGramos = Number(merged.limite_transitorio_gramos ?? 0);
        if (transActivo && (!Number.isFinite(transGramos) || transGramos <= 0)) {
            return NextResponse.json({ error: 'El límite transitorio debe ser mayor a 0 gramos cuando está activo.' }, { status: 400 });
        }
        if (!transActivo && sanitized.limite_transitorio_gramos !== undefined && (!Number.isFinite(transGramos) || transGramos < 0)) {
            return NextResponse.json({ error: 'El límite transitorio no puede ser negativo.' }, { status: 400 });
        }

        const transInicio = typeof merged.limite_transitorio_inicio === 'string' ? merged.limite_transitorio_inicio.trim() : '';
        const transFin = typeof merged.limite_transitorio_fin === 'string' ? merged.limite_transitorio_fin.trim() : '';

        if (transInicio && !isValidIsoDate(transInicio)) {
            return NextResponse.json({ error: 'Fecha de inicio del límite transitorio inválida.' }, { status: 400 });
        }
        if (transFin && !isValidIsoDate(transFin)) {
            return NextResponse.json({ error: 'Fecha de fin del límite transitorio inválida.' }, { status: 400 });
        }
        if (transInicio && transFin && transInicio > transFin) {
            return NextResponse.json({ error: 'La fecha de inicio del límite transitorio no puede ser posterior a la fecha de fin.' }, { status: 400 });
        }

        const normalizedToWrite: Record<string, any> = {};
        if ('aporte_por_gramo' in sanitized) normalizedToWrite.aporte_por_gramo = aportePorGramo;
        if ('limite_gramos_min' in sanitized) normalizedToWrite.limite_gramos_min = limiteMin;
        if ('limite_gramos_max' in sanitized) normalizedToWrite.limite_gramos_max = limiteMax;
        if ('limite_gramos_nuevos_socios' in sanitized) normalizedToWrite.limite_gramos_nuevos_socios = limiteNuevosSocios;
        if ('limite_transitorio_activo' in sanitized) normalizedToWrite.limite_transitorio_activo = transActivo;
        if ('limite_transitorio_gramos' in sanitized) normalizedToWrite.limite_transitorio_gramos = transGramos;
        if ('limite_transitorio_inicio' in sanitized) normalizedToWrite.limite_transitorio_inicio = transInicio;
        if ('limite_transitorio_fin' in sanitized) normalizedToWrite.limite_transitorio_fin = transFin;

        const nowIso = new Date().toISOString();
        const rows = Object.entries(normalizedToWrite).map(([key, value]) => ({
            key,
            value,
            updated_at: nowIso,
        }));

        const { error: upsertErr } = await supabaseAdmin
            .from('global_configs')
            .upsert(rows, { onConflict: 'key' });

        if (upsertErr) {
            return NextResponse.json({ error: upsertErr.message || 'Error guardando configuración' }, { status: 500 });
        }

        const { data: actorSocio } = await supabaseAdmin
            .from('socios')
            .select('id')
            .eq('auth_user_id', access.user.id)
            .maybeSingle();

        const { error: auditErr } = await supabaseAdmin.from('audit_logs').insert({
            actor_socio_id: actorSocio?.id || null,
            action: 'UPDATE_GLOBAL_CONFIG',
            entity_type: 'GLOBAL_CONFIG',
            entity_id: 'system',
            details: {
                previous: Object.fromEntries(Object.keys(normalizedToWrite).map(k => [k, previousMap[k] ?? null])),
                next: normalizedToWrite,
                updated_keys: Object.keys(normalizedToWrite),
            },
        });
        if (auditErr) {
            console.error('Error recording global_configs audit log:', auditErr);
        }

        return NextResponse.json({
            success: true,
            configs: { ...previousMap, ...normalizedToWrite },
        });
    } catch (e: any) {
        return NextResponse.json({ error: e?.message || 'Error interno al guardar configuración' }, { status: 500 });
    }
}
