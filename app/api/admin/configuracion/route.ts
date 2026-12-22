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

export async function GET(request: Request) {
    try {
        const access = await requireStaff(request, supabaseAdmin);
        if (access.response || !access.user) {
            return access.response || NextResponse.json({ error: 'No autorizado' }, { status: 401 });
        }

        const [{ data: rows, error: cfgErr }, { data: sociosRows, error: socErr }] = await Promise.all([
            supabaseAdmin.from('global_configs').select('key, value'),
            supabaseAdmin.from('socios').select('id, limite_mensual_modo, limite_mensual_gramos'),
        ]);

        if (cfgErr || socErr) {
            return NextResponse.json({ error: 'Error consultando configuración o padrón de socios' }, { status: 500 });
        }

        const configs: Record<string, any> = {};
        for (const r of rows || []) {
            configs[r.key] = r.value;
        }

        const allSocios = sociosRows || [];
        const individualCount = allSocios.filter(
            (s: any) => s.limite_mensual_modo === 'individual' || (s.limite_mensual_gramos !== null && s.limite_mensual_gramos !== undefined)
        ).length;

        return NextResponse.json({
            configs,
            bulkPreview: {
                totalSocios: allSocios.length,
                individualCount,
                inheritedCount: allSocios.length - individualCount,
            },
        });
    } catch (e: any) {
        return NextResponse.json({ error: e?.message || 'Error interno consultando configuración' }, { status: 500 });
    }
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
            .select('id, rol, status')
            .eq('auth_user_id', access.user.id)
            .maybeSingle();

        const bulkApplyGeneralLimit = body.bulkApplyGeneralLimit === 'apply_to_all' ? 'apply_to_all' : 'general_only';
        let affectedIndividualSocios: Array<{ id: string; previous_modo: string | null; previous_gramos: number | null }> = [];
        let totalSociosCount = 0;

        if (bulkApplyGeneralLimit === 'apply_to_all' && 'limite_gramos_max' in normalizedToWrite) {
            if (!actorSocio || String(actorSocio.rol || '').trim().toLowerCase() !== 'admin' || String(actorSocio.status || '').trim().toLowerCase() !== 'active') {
                return NextResponse.json(
                    { error: 'Solo un administrador activo puede aplicar masivamente el límite general a todos los socios.' },
                    { status: 403 }
                );
            }

            const [{ count: totalCount }, { data: indivRows, error: indivErr }] = await Promise.all([
                supabaseAdmin.from('socios').select('id', { count: 'exact', head: true }),
                supabaseAdmin
                    .from('socios')
                    .select('id, limite_mensual_modo, limite_mensual_gramos')
                    .or('limite_mensual_modo.eq.individual,limite_mensual_gramos.not.is.null'),
            ]);

            if (indivErr) {
                return NextResponse.json({ error: 'Error consultando límites individuales para aplicación masiva.' }, { status: 500 });
            }

            totalSociosCount = totalCount || 0;
            affectedIndividualSocios = (indivRows || []).map((s: any) => ({
                id: s.id,
                previous_modo: s.limite_mensual_modo ?? null,
                previous_gramos: s.limite_mensual_gramos ?? null,
            }));

            if (affectedIndividualSocios.length > 0) {
                const { error: bulkErr } = await supabaseAdmin
                    .from('socios')
                    .update({
                        limite_mensual_modo: 'general',
                        limite_mensual_gramos: null,
                        limite_mensual_motivo: `Aplicación masiva de límite general (${limiteMax} g)`,
                        limite_mensual_actualizado_at: nowIso,
                        limite_mensual_actualizado_por: actorSocio.id,
                    })
                    .in('id', affectedIndividualSocios.map(s => s.id));

                if (bulkErr) {
                    return NextResponse.json({ error: bulkErr.message || 'Error aplicando límite general a socios individuales.' }, { status: 500 });
                }
            }
        }

        const { error: auditErr } = await supabaseAdmin.from('audit_logs').insert({
            user_id: access.user.id,
            actor_socio_id: actorSocio?.id || null,
            action: 'UPDATE_GLOBAL_CONFIG',
            entity_type: 'GLOBAL_CONFIG',
            entity_id: 'system',
            details: {
                previous: Object.fromEntries(Object.keys(normalizedToWrite).map(k => [k, previousMap[k] ?? null])),
                next: normalizedToWrite,
                updated_keys: Object.keys(normalizedToWrite),
                apply_mode: bulkApplyGeneralLimit,
                affected_socios_total: bulkApplyGeneralLimit === 'apply_to_all' ? totalSociosCount : undefined,
                replaced_individual_count: bulkApplyGeneralLimit === 'apply_to_all' ? affectedIndividualSocios.length : 0,
                replaced_individual_socios: bulkApplyGeneralLimit === 'apply_to_all' ? affectedIndividualSocios.slice(0, 500) : undefined,
                applied_at: nowIso,
            },
        });
        if (auditErr) {
            console.error('Error recording global_configs audit log:', auditErr);
        }

        return NextResponse.json({
            success: true,
            configs: { ...previousMap, ...normalizedToWrite },
            bulkResult: {
                applyMode: bulkApplyGeneralLimit,
                totalSocios: totalSociosCount,
                replacedIndividualCount: affectedIndividualSocios.length,
            },
        });
    } catch (e: any) {
        return NextResponse.json({ error: e?.message || 'Error interno al guardar configuración' }, { status: 500 });
    }
}
