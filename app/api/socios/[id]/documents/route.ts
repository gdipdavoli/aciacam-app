import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { authenticate, hasStaffRole } from '@/app/lib/api-auth';
import { isValidCalendarDate } from '@/app/lib/date-format';
import { CANONICAL_DOCUMENT_TYPES } from '@/app/lib/document-lifecycle';

export const runtime = 'nodejs';

const supabaseAdmin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    {
        auth: {
            persistSession: false,
            autoRefreshToken: false
        }
    }
);

const CAS_COMPENSATION_FIELDS = [
    'version',
    'archivo_path',
    'verificacion_estado',
    'verificacion_obs',
    'verificado_at',
    'verificado_por',
    'fecha_emision',
    'fecha_vencimiento',
    'is_current',
];

function applyCasFilter(query: any, expectedRow: Record<string, any>, fields: string[]) {
    let q = query;
    for (const f of fields) {
        const val = expectedRow?.[f];
        if (val === null || val === undefined) {
            q = q.is(f, null);
        } else {
            q = q.eq(f, val);
        }
    }
    return q;
}

export async function GET(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const authResult = await authenticate(request, supabaseAdmin);
        const caller = (authResult && typeof authResult === 'object' && 'user' in authResult)
            ? (authResult as any).user
            : authResult;

        if (!caller) return NextResponse.json({ error: 'Iniciá sesión para continuar' }, { status: 401 });

        const { id } = await context.params;
        if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
            return NextResponse.json({ error: 'Identificador inválido' }, { status: 400 });
        }

        // Verify owner or staff
        const isStaff = await hasStaffRole(caller, supabaseAdmin);
        if (!isStaff) {
            const { data: owner } = await supabaseAdmin
                .from('socios')
                .select('auth_user_id')
                .eq('id', id)
                .maybeSingle();

            if (!owner || owner.auth_user_id !== caller.id) {
                return NextResponse.json({ error: 'No tenés permisos para consultar estos documentos' }, { status: 403 });
            }
        }

        const { searchParams } = new URL(request.url);
        const tipoFilter = searchParams.get('tipo');

        let query = supabaseAdmin
            .from('documentos_socio')
            .select('id, socio_id, tipo, archivo_path, estado, verificacion_estado, verificacion_obs, verificado_at, verificado_por, fecha_emision, fecha_vencimiento, version, supersedes_document_id, is_current, created_at')
            .eq('socio_id', id);

        if (tipoFilter) {
            const cleanTipoFilter = (tipoFilter === 'declaracionJurada' || tipoFilter === 'declaracion_jurada') ? 'declaracion_jurada' : tipoFilter;
            query = query.eq('tipo', cleanTipoFilter);
        }

        const { data: docs, error } = await query.order('created_at', { ascending: false });

        if (error) {
            console.error('Error fetching documentos_socio:', error);
            return NextResponse.json({ error: error.message }, { status: 500 });
        }

        return NextResponse.json(docs || [], {
            headers: { 'Cache-Control': 'private, no-store' }
        });
    } catch (e: any) {
        console.error('Documents API error:', e);
        return NextResponse.json({ error: e.message || 'Error interno del servidor' }, { status: 500 });
    }
}

export async function POST(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const authResult = await authenticate(request, supabaseAdmin);
        const caller = (authResult && typeof authResult === 'object' && 'user' in authResult)
            ? (authResult as any).user
            : authResult;

        if (!caller) {
            return NextResponse.json({ error: 'Iniciá sesión para continuar' }, { status: 401 });
        }

        const { id } = await context.params;
        if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
            return NextResponse.json({ error: 'Identificador inválido' }, { status: 400 });
        }

        // 1. Fetch target socio
        const { data: targetSocio, error: socioErr } = await supabaseAdmin
            .from('socios')
            .select('id, auth_user_id, reprocann_num_tramite, reprocann_fecha_alta, reprocann_fecha_vencimiento, reprocann_tipo')
            .eq('id', id)
            .maybeSingle();

        if (socioErr || !targetSocio) {
            return NextResponse.json({ error: 'Socio no encontrado' }, { status: 404 });
        }

        // 2. Authorization & Role Verification
        const isStaff = await hasStaffRole(caller, supabaseAdmin);
        if (!isStaff) {
            if (targetSocio.auth_user_id !== caller.id) {
                return NextResponse.json({ error: 'No tenés permisos para modificar documentos de otro socio' }, { status: 403 });
            }
        }

        // 3. Parse and Validate Payload
        const body = await request.json().catch(() => ({}));
        const {
            tipo: rawTipo,
            verificacion_estado,
            verificacion_obs,
            archivo_path,
            fecha_emision,
            fecha_vencimiento,
            monto,
            observaciones,
            numero_tramite,
            expected_version
        } = body;

        if (!rawTipo || typeof rawTipo !== 'string') {
            return NextResponse.json({ error: 'Tipo de documento requerido' }, { status: 400 });
        }

        const rawLower = rawTipo.toLowerCase().trim();
        const cleanTipo = (rawLower === 'declaracionjurada' || rawLower === 'declaracion_jurada' || (rawLower.includes('declaracion') && rawLower.includes('jurada')))
            ? 'declaracion_jurada'
            : rawTipo.trim();

        const VALID_TIPOS: readonly string[] = CANONICAL_DOCUMENT_TYPES;
        if (!VALID_TIPOS.includes(cleanTipo)) {
            return NextResponse.json({ error: `Tipo de documento inválido: ${cleanTipo}` }, { status: 400 });
        }

        // Role boundary: Only staff/admin can verify documents
        if (!isStaff) {
            if (verificacion_estado && verificacion_estado !== 'pendiente') {
                return NextResponse.json({ error: 'Solo el personal administrativo puede verificar documentos' }, { status: 403 });
            }
            if (verificacion_obs) {
                return NextResponse.json({ error: 'No tenés permisos para ingresar observaciones de verificación' }, { status: 403 });
            }
        }

        // Validate verification state if provided
        const VALID_VERIFICACION = ['pendiente', 'aprobado', 'rechazado', 'en_revision'];
        if (verificacion_estado !== undefined && !VALID_VERIFICACION.includes(verificacion_estado)) {
            return NextResponse.json({
                error: `Estado de verificación inválido. Valores válidos: ${VALID_VERIFICACION.join(', ')}`
            }, { status: 400 });
        }

        // Strict Date Format and Calendar Validation
        if (fecha_emision) {
            if (typeof fecha_emision !== 'string' || !isValidCalendarDate(fecha_emision)) {
                return NextResponse.json({ error: 'Fecha de emisión inválida o inexistente (formato esperado YYYY-MM-DD)' }, { status: 400 });
            }
        }
        if (fecha_vencimiento) {
            if (typeof fecha_vencimiento !== 'string' || !isValidCalendarDate(fecha_vencimiento)) {
                return NextResponse.json({ error: 'Fecha de vencimiento inválida o inexistente (formato esperado YYYY-MM-DD)' }, { status: 400 });
            }
        }

        // Fetch existing document for (socio_id, tipo) respecting documentos_socio_unique_socio_tipo
        const { data: existingDoc, error: existingErr } = await supabaseAdmin
            .from('documentos_socio')
            .select('*')
            .eq('socio_id', id)
            .eq('tipo', cleanTipo)
            .maybeSingle();

        if (existingErr) {
            console.error('Error fetching existing documento_socio:', existingErr);
            return NextResponse.json({ error: existingErr.message }, { status: 500 });
        }

        const effectivePath = archivo_path || existingDoc?.archivo_path;

        // Specific REPROCANN approval validations
        if (cleanTipo === 'reprocann' && verificacion_estado === 'aprobado') {
            const effFechaEmision = fecha_emision || existingDoc?.fecha_emision;
            const effFechaVenc = fecha_vencimiento || existingDoc?.fecha_vencimiento;

            if (!effectivePath) {
                return NextResponse.json({ error: 'No se puede aprobar un documento REPROCANN sin archivo adjunto' }, { status: 400 });
            }
            if (!effFechaEmision || !effFechaVenc) {
                return NextResponse.json({ error: 'Para aprobar REPROCANN se requiere fecha de emisión y vencimiento válidas' }, { status: 400 });
            }
            if (effFechaVenc < effFechaEmision) {
                return NextResponse.json({ error: 'La fecha de vencimiento no puede ser anterior a la fecha de emisión' }, { status: 400 });
            }
        }

        let resultDoc: any = null;
        const now = new Date().toISOString();

        // 4. Persistence respecting documentos_socio_unique_socio_tipo (without updated_at column)
        const isNewFile = Boolean(archivo_path && existingDoc?.archivo_path && archivo_path !== existingDoc.archivo_path);

        if (existingDoc) {
            const currentVersion = existingDoc.version ?? 1;
            if (expected_version !== undefined && expected_version !== null && Number(expected_version) !== currentVersion) {
                return NextResponse.json(
                    { error: 'El documento fue modificado por otro usuario. Recargá los datos antes de guardar.' },
                    { status: 409 }
                );
            }

            const previousSnapshot = {
                verificacion_estado: existingDoc.verificacion_estado,
                verificacion_obs: existingDoc.verificacion_obs,
                verificado_at: existingDoc.verificado_at,
                verificado_por: existingDoc.verificado_por,
                fecha_emision: existingDoc.fecha_emision,
                fecha_vencimiento: existingDoc.fecha_vencimiento,
                archivo_path: existingDoc.archivo_path,
                version: existingDoc.version,
                is_current: existingDoc.is_current
            };

            const updates: any = {
                is_current: true,
                version: isNewFile ? currentVersion + 1 : currentVersion
            };

            if (verificacion_estado !== undefined) {
                updates.verificacion_estado = verificacion_estado;
                if (verificacion_estado !== 'pendiente') {
                    updates.verificado_at = now;
                    updates.verificado_por = caller.email || caller.id;
                } else {
                    updates.verificado_at = null;
                    updates.verificado_por = null;
                }
            }
            const obsToStore = verificacion_obs !== undefined ? verificacion_obs : observaciones;
            if (obsToStore !== undefined) updates.verificacion_obs = (obsToStore ? String(obsToStore).slice(0, 1000) : null);
            if (fecha_emision !== undefined) updates.fecha_emision = fecha_emision || null;
            if (fecha_vencimiento !== undefined) updates.fecha_vencimiento = fecha_vencimiento || null;
            if (archivo_path) updates.archivo_path = archivo_path;

            let updQuery = supabaseAdmin
                .from('documentos_socio')
                .update(updates)
                .eq('id', existingDoc.id);
            if (existingDoc.version !== null && existingDoc.version !== undefined) {
                updQuery = updQuery.eq('version', existingDoc.version);
            }
            const { data: updated, error: updErr } = await updQuery
                .select()
                .maybeSingle();

            if (updErr) {
                console.error('Error updating existing documento_socio:', updErr);
                return NextResponse.json({ error: updErr.message }, { status: 500 });
            }
            if (!updated) {
                return NextResponse.json(
                    { error: 'Conflicto de concurrencia: el documento fue actualizado simultáneamente. Reintentá tras recargar.' },
                    { status: 409 }
                );
            }
            resultDoc = updated;

            // Synchronize with public.socios table (with compensating rollback)
            if (cleanTipo === 'reprocann') {
                const socioUpdates: any = {
                    updated_at: now
                };
                if (numero_tramite && typeof numero_tramite === 'string' && numero_tramite.trim()) {
                    socioUpdates.reprocann_num_tramite = numero_tramite.trim();
                }
                if (fecha_vencimiento) {
                    socioUpdates.reprocann_fecha_vencimiento = fecha_vencimiento;
                }
                if (fecha_emision) {
                    socioUpdates.reprocann_fecha_alta = fecha_emision;
                }

                if (Object.keys(socioUpdates).length > 1) {
                    const { error: sUpdErr } = await supabaseAdmin
                        .from('socios')
                        .update(socioUpdates)
                        .eq('id', id);

                    if (sUpdErr) {
                        console.error('Rollback Case A: Error synchronizing reprocann to socios table:', sUpdErr);
                        let rbQuery = supabaseAdmin
                            .from('documentos_socio')
                            .update(previousSnapshot)
                            .eq('id', existingDoc.id);
                        rbQuery = applyCasFilter(rbQuery, updated, CAS_COMPENSATION_FIELDS);
                        const { data: rbData, error: rbErr } = await rbQuery
                            .select('id')
                            .maybeSingle();
                        if (rbErr) {
                            console.error('CRITICAL: Compensating rollback failed on documentos_socio:', rbErr);
                            return NextResponse.json({ error: 'Fallo al sincronizar datos del socio y al revertir documento. Revisar auditoría.' }, { status: 500 });
                        }
                        if (!rbData) {
                            console.warn('CONCURRENT_COMPENSATION_CONFLICT Case A: document modified concurrently by another administrator.');
                            return NextResponse.json({ error: 'Fallo al sincronizar datos del socio. El documento ya fue modificado por otro usuario; revisar auditoría.' }, { status: 500 });
                        }

                        return NextResponse.json({ error: 'Fallo al sincronizar datos del socio. Operación revertida.' }, { status: 500 });
                    }
                }
            }
        } else {
            const insertObs = (verificacion_obs !== undefined ? verificacion_obs : observaciones);
            const insertPayload: any = {
                socio_id: id,
                tipo: cleanTipo,
                archivo_path: effectivePath || null,
                verificacion_estado: verificacion_estado || 'pendiente',
                verificacion_obs: insertObs ? String(insertObs).slice(0, 1000) : null,
                fecha_emision: fecha_emision || null,
                fecha_vencimiento: fecha_vencimiento || null,
                uploaded_by: isStaff ? 'admin' : 'socio_web',
                is_current: true,
                version: 1,
                supersedes_document_id: null,
                created_at: now
            };

            if (isStaff && verificacion_estado && verificacion_estado !== 'pendiente') {
                insertPayload.verificado_at = now;
                insertPayload.verificado_por = caller.email || caller.id;
            }

            let { data: inserted, error: insErr } = await supabaseAdmin
                .from('documentos_socio')
                .insert(insertPayload)
                .select()
                .single();

            // Concurrency / retry safety on unique (socio_id, tipo)
            let racedSnapshot: Record<string, any> | null = null;
            if (insErr?.code === '23505') {
                if (expected_version !== undefined && expected_version !== null) {
                    return NextResponse.json(
                        { error: 'Conflicto de concurrencia: el documento fue creado simultáneamente. Reintentá tras recargar.' },
                        { status: 409 }
                    );
                }
                const { data: raced } = await supabaseAdmin
                    .from('documentos_socio')
                    .select('*')
                    .eq('socio_id', id)
                    .eq('tipo', cleanTipo)
                    .maybeSingle();
                if (raced) {
                    racedSnapshot = {
                        verificacion_estado: raced.verificacion_estado,
                        verificacion_obs: raced.verificacion_obs,
                        verificado_at: raced.verificado_at,
                        verificado_por: raced.verificado_por,
                        fecha_emision: raced.fecha_emision,
                        fecha_vencimiento: raced.fecha_vencimiento,
                        archivo_path: raced.archivo_path,
                        version: raced.version,
                        is_current: raced.is_current
                    };
                    const retryPayload = { ...insertPayload, version: (raced.version || 1) + 1 };
                    delete retryPayload.created_at;
                    delete retryPayload.socio_id;
                    delete retryPayload.tipo;
                    const retryRes = await supabaseAdmin
                        .from('documentos_socio')
                        .update(retryPayload)
                        .eq('id', raced.id)
                        .select()
                        .single();
                    inserted = retryRes.data;
                    insErr = retryRes.error;
                }
            }

            if (insErr) {
                console.error('Error inserting documento_socio:', insErr);
                return NextResponse.json({ error: insErr.message }, { status: 500 });
            }
            resultDoc = inserted;

            // Synchronize with public.socios table (with compensating rollback)
            if (cleanTipo === 'reprocann') {
                const socioUpdates: any = {
                    updated_at: now
                };
                if (numero_tramite && typeof numero_tramite === 'string' && numero_tramite.trim()) {
                    socioUpdates.reprocann_num_tramite = numero_tramite.trim();
                }
                if (fecha_vencimiento) {
                    socioUpdates.reprocann_fecha_vencimiento = fecha_vencimiento;
                }
                if (fecha_emision) {
                    socioUpdates.reprocann_fecha_alta = fecha_emision;
                }

                if (Object.keys(socioUpdates).length > 1) {
                    const { error: sUpdErr } = await supabaseAdmin
                        .from('socios')
                        .update(socioUpdates)
                        .eq('id', id);

                    if (sUpdErr) {
                        console.error('Rollback Case B: Error synchronizing reprocann to socios table:', sUpdErr);
                        let rbQuery = racedSnapshot
                            ? supabaseAdmin.from('documentos_socio').update(racedSnapshot).eq('id', inserted.id)
                            : supabaseAdmin.from('documentos_socio').delete().eq('id', inserted.id);
                        rbQuery = applyCasFilter(rbQuery, inserted, CAS_COMPENSATION_FIELDS);
                        const rbRes = await rbQuery.select('id').maybeSingle();
                        if (rbRes.error) {
                            console.error('CRITICAL: Compensating rollback Case B failed on documentos_socio:', rbRes.error);
                            return NextResponse.json({ error: 'Fallo al sincronizar datos del socio y al revertir documento. Revisar auditoría.' }, { status: 500 });
                        }
                        if (!rbRes.data) {
                            console.warn('CONCURRENT_COMPENSATION_CONFLICT Case B: document modified concurrently by another administrator.');
                            return NextResponse.json({ error: 'Fallo al sincronizar datos del socio. El documento ya fue modificado por otro usuario; revisar auditoría.' }, { status: 500 });
                        }
                        return NextResponse.json({ error: 'Fallo al sincronizar datos del socio. Operación revertida.' }, { status: 500 });
                    }
                }
            }
        }

        // 6. Administrative Audit Log
        if (isStaff) {
            try {
                await supabaseAdmin.from('audit_logs').insert({
                    user_id: caller.id,
                    action: 'UPDATE_DOCUMENT_VERIFICATION',
                    entity_type: 'documentos_socio',
                    entity_id: resultDoc.id,
                    details: {
                        socio_id: id,
                        tipo: cleanTipo,
                        verificacion_estado: resultDoc.verificacion_estado,
                        verificacion_obs: resultDoc.verificacion_obs,
                        fecha_emision: resultDoc.fecha_emision,
                        fecha_vencimiento: resultDoc.fecha_vencimiento,
                        version: resultDoc.version,
                        is_current: resultDoc.is_current,
                        actor_email: caller.email
                    }
                });
            } catch (auditErr) {
                console.warn('Audit log insert non-fatal warning:', auditErr);
            }
        }

        return NextResponse.json({ success: true, document: resultDoc }, { status: 200 });

    } catch (e: any) {
        console.error('POST /api/socios/[id]/documents error:', e);
        return NextResponse.json({ error: e.message || 'Error interno del servidor' }, { status: 500 });
    }
}

