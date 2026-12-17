import { authenticate, hasStaffRole, requireStaff } from '@/app/lib/api-auth';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import { isValidCalendarDate } from '@/app/lib/date-format';

let _adminClient: SupabaseClient | null = null;
function getSupabaseAdmin(): SupabaseClient {
    if (_adminClient) return _adminClient;
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) throw new Error('Supabase credentials are missing');
    _adminClient = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
    return _adminClient;
}

const ALLOWED_SOCIO_COLUMNS = 'id, auth_user_id, nombre, apellido, dni, email, telefono, domicilio, localidad, fecha_nacimiento, rol, status, orden_libro, acta_numero, fecha_ingreso_ong, envios_habilitados, bloqueado, motivo_bloqueo, reprocann_num_tramite, reprocann_fecha_alta, reprocann_fecha_vencimiento, reprocann_estado, reprocann_tipo, medico_nombre, medico_matricula, diagnostico, limite_mensual_modo, limite_mensual_gramos, limite_mensual_motivo, limite_mensual_actualizado_at, limite_mensual_actualizado_por, created_at, updated_at, onboarding_completed_at, terms_accepted_at';
const ALLOWED_SOCIO_KEYS = ALLOWED_SOCIO_COLUMNS.split(',').map((s) => s.trim());

function pickAllowedSocioColumns(row: Record<string, any> | null | undefined): Record<string, any> {
    if (!row) return {};
    const out: Record<string, any> = {};
    for (const k of ALLOWED_SOCIO_KEYS) {
        if (k in row) out[k] = row[k];
    }
    return out;
}

export async function GET(
    request: Request,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const supabaseAdmin = getSupabaseAdmin();
        const authResult = await authenticate(request, supabaseAdmin);
        const caller = (authResult && typeof authResult === 'object' && 'user' in authResult)
            ? (authResult as any).user
            : authResult;

        if (!caller) return NextResponse.json({ error: "No autorizado" }, { status: 401 });

        const { id } = await params;
        if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
            return NextResponse.json({ error: 'Identificador inválido' }, { status: 400 });
        }

        // Fetch socio explicitly from public.socios and project curated allowed columns
        const { data: socio, error } = await supabaseAdmin
            .from('socios')
            .select('*')
            .eq('id', id)
            .single();

        if (error || !socio) {
            return NextResponse.json({ error: 'Socio not found' }, { status: 404 });
        }

        const socioData = pickAllowedSocioColumns(socio as unknown as Record<string, any>);

        // Access check: only owner or staff/admin
        if (socioData.auth_user_id !== caller.id && !await hasStaffRole(caller, supabaseAdmin)) {
            return NextResponse.json({ error: "No autorizado" }, { status: 403 });
        }

        // Fetch associated documents via service role to bypass client RLS restrictions
        const { data: docs } = await supabaseAdmin
            .from('documentos_socio')
            .select('id, socio_id, tipo, archivo_path, estado, verificacion_estado, verificacion_obs, verificado_at, verificado_por, fecha_emision, fecha_vencimiento, version, supersedes_document_id, is_current, created_at')
            .eq('socio_id', id)
            .order('created_at', { ascending: false });

        return NextResponse.json(
            { ...socioData, documentos: docs || [] },
            { headers: { "Cache-Control": "private, no-store" } }
        );
    } catch (e: any) {
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}

export async function PATCH(
    request: Request,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const { id } = await params;
        if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
            return NextResponse.json({ error: 'Identificador inválido' }, { status: 400 });
        }

        const supabaseAdmin = getSupabaseAdmin();
        const access = await requireStaff(request, supabaseAdmin);
        if (access.response) return access.response;

        const body = await request.json();

        const { data: currentRow, error: currentErr } = await supabaseAdmin
            .from('socios')
            .select('*')
            .eq('id', id)
            .maybeSingle();
        if (currentErr) {
            return NextResponse.json({ error: currentErr.message }, { status: 500 });
        }
        if (!currentRow) {
            return NextResponse.json({ error: 'Socio no encontrado' }, { status: 404 });
        }

        if (body.expected_updated_at !== undefined && body.expected_updated_at !== null && currentRow.updated_at !== body.expected_updated_at) {
            return NextResponse.json(
                { error: 'La ficha fue modificada por otro operador. Recargá la página antes de guardar.' },
                { status: 409 }
            );
        }

        const { data: callerSocio } = await supabaseAdmin
            .from('socios')
            .select('id, rol')
            .eq('auth_user_id', access.user!.id)
            .maybeSingle();
        const callerRole = (callerSocio?.rol || (access.user as any)?.user_metadata?.rol || 'staff').toLowerCase();
        const allowedUpdates: any = {};

        if (body.nombre !== undefined) allowedUpdates.nombre = String(body.nombre ?? '').trim();
        if (body.apellido !== undefined) allowedUpdates.apellido = String(body.apellido ?? '').trim();
        if (body.dni !== undefined) allowedUpdates.dni = String(body.dni ?? '').trim();
        if (body.telefono !== undefined) allowedUpdates.telefono = String(body.telefono ?? '').trim();
        if (body.email !== undefined) allowedUpdates.email = String(body.email ?? '').trim().toLowerCase();
        if (body.domicilio !== undefined || body.direccion !== undefined) {
            const rawDom = body.domicilio !== undefined ? body.domicilio : body.direccion;
            allowedUpdates.domicilio = rawDom === null || String(rawDom).trim() === '' ? null : String(rawDom).trim();
        }
        if (body.localidad !== undefined) {
            allowedUpdates.localidad = body.localidad === null || String(body.localidad).trim() === '' ? null : String(body.localidad).trim();
        }
        if (body.envios_habilitados !== undefined) allowedUpdates.envios_habilitados = Boolean(body.envios_habilitados);

        if (body.bloqueado !== undefined) {
            if (typeof body.bloqueado !== 'boolean') {
                return NextResponse.json({ error: 'El campo bloqueado debe ser booleano' }, { status: 400 });
            }
            allowedUpdates.bloqueado = body.bloqueado;
            if (body.bloqueado === false && body.motivo_bloqueo === undefined) {
                allowedUpdates.motivo_bloqueo = null;
            }
        }
        if (body.motivo_bloqueo !== undefined) {
            allowedUpdates.motivo_bloqueo = body.motivo_bloqueo === null || String(body.motivo_bloqueo).trim() === ''
                ? null
                : String(body.motivo_bloqueo).trim().slice(0, 1000);
        }

        if (body.orden_libro !== undefined) {
            if (body.orden_libro === null || body.orden_libro === '') {
                allowedUpdates.orden_libro = null;
            } else {
                const parsed = Number(body.orden_libro);
                if (!Number.isInteger(parsed) || parsed < 0) {
                    return NextResponse.json({ error: 'Nº Orden Libro inválido' }, { status: 400 });
                }
                allowedUpdates.orden_libro = parsed;
            }
        }
        if (body.acta_numero !== undefined) {
            if (body.acta_numero === null || body.acta_numero === '') {
                allowedUpdates.acta_numero = null;
            } else {
                const parsed = Number(body.acta_numero);
                if (!Number.isInteger(parsed) || parsed < 0) {
                    return NextResponse.json({ error: 'Nº Acta inválido' }, { status: 400 });
                }
                allowedUpdates.acta_numero = parsed;
            }
        }
        if (body.fecha_ingreso_ong !== undefined) {
            const rawIngreso = body.fecha_ingreso_ong === null ? '' : String(body.fecha_ingreso_ong).trim();
            if (!rawIngreso) {
                allowedUpdates.fecha_ingreso_ong = null;
            } else {
                if (!isValidCalendarDate(rawIngreso)) {
                    return NextResponse.json({ error: 'La fecha de ingreso a la ONG no es válida' }, { status: 400 });
                }
                allowedUpdates.fecha_ingreso_ong = rawIngreso;
            }
        }

        if (body.rol !== undefined) {
            const nextRol = String(body.rol).trim().toLowerCase();
            if (!['socio', 'staff', 'admin'].includes(nextRol)) {
                return NextResponse.json({ error: 'Rol inválido' }, { status: 400 });
            }
            if (nextRol !== currentRow.rol && callerRole !== 'admin') {
                return NextResponse.json({ error: 'Solo un administrador puede modificar roles de usuario' }, { status: 403 });
            }
            allowedUpdates.rol = nextRol;
        }

        if (body.status !== undefined) {
            const nextStatus = String(body.status).trim().toLowerCase();
            if (!['draft', 'ready_to_invite', 'invited', 'active', 'suspended'].includes(nextStatus)) {
                return NextResponse.json({ error: 'Estado institucional inválido' }, { status: 400 });
            }
            if (nextStatus !== currentRow.status && callerRole !== 'admin') {
                return NextResponse.json({ error: 'Solo un administrador puede modificar el estado institucional' }, { status: 403 });
            }
            allowedUpdates.status = nextStatus;
        }

        if (body.fecha_nacimiento !== undefined || body.fechaNacimiento !== undefined) {
            const rawDate = String((body.fecha_nacimiento !== undefined ? body.fecha_nacimiento : body.fechaNacimiento) ?? '').trim();
            if (rawDate === '') {
                allowedUpdates.fecha_nacimiento = null;
            } else {
                if (!isValidCalendarDate(rawDate)) {
                    return NextResponse.json({ error: 'La fecha de nacimiento no es una fecha calendario válida' }, { status: 400 });
                }
                allowedUpdates.fecha_nacimiento = rawDate;
            }
        }

        if (body.reprocann_num_tramite !== undefined) {
            allowedUpdates.reprocann_num_tramite = body.reprocann_num_tramite ? String(body.reprocann_num_tramite).trim() : null;
        }
        if (body.reprocann_fecha_alta !== undefined) allowedUpdates.reprocann_fecha_alta = body.reprocann_fecha_alta || null;
        if (body.reprocann_fecha_vencimiento !== undefined) allowedUpdates.reprocann_fecha_vencimiento = body.reprocann_fecha_vencimiento || null;
        if (body.reprocann_tipo !== undefined) {
            allowedUpdates.reprocann_tipo = body.reprocann_tipo ? String(body.reprocann_tipo).trim() : null;
        }
        if (body.reprocann_estado !== undefined) {
            const nextRepEst = body.reprocann_estado === null || String(body.reprocann_estado).trim() === ''
                ? null
                : String(body.reprocann_estado).trim().toLowerCase();
            if (nextRepEst && !['pendiente', 'vigente', 'vencido', 'en_tramite', 'rechazado', 'sin_tramite'].includes(nextRepEst)) {
                return NextResponse.json({ error: 'Estado REPROCANN inválido' }, { status: 400 });
            }
            if (nextRepEst === 'vigente' && currentRow.reprocann_estado !== 'vigente') {
                const { data: repDoc } = await supabaseAdmin
                    .from('documentos_socio')
                    .select('verificacion_estado, fecha_vencimiento')
                    .eq('socio_id', id)
                    .eq('tipo', 'reprocann')
                    .maybeSingle();
                if (!repDoc || repDoc.verificacion_estado !== 'aprobado') {
                    return NextResponse.json(
                        { error: 'No se puede establecer REPROCANN vigente sin un certificado REPROCANN aprobado en Documentación.' },
                        { status: 400 }
                    );
                }
            }
            allowedUpdates.reprocann_estado = nextRepEst;
        }

        if (body.medico_nombre !== undefined) allowedUpdates.medico_nombre = body.medico_nombre ? String(body.medico_nombre).trim() : null;
        if (body.medico_matricula !== undefined) allowedUpdates.medico_matricula = body.medico_matricula ? String(body.medico_matricula).trim() : null;
        if (body.diagnostico !== undefined) allowedUpdates.diagnostico = body.diagnostico ? String(body.diagnostico).trim() : null;

        if (body.limite_mensual_modo !== undefined || body.limite_mensual_gramos !== undefined) {
            const nextMode = body.limite_mensual_modo !== undefined
                ? String(body.limite_mensual_modo).trim().toLowerCase()
                : (body.limite_mensual_gramos === null ? 'general' : 'individual');

            if (nextMode !== 'general' && nextMode !== 'individual') {
                return NextResponse.json({ error: 'Modo de límite mensual inválido' }, { status: 400 });
            }

            allowedUpdates.limite_mensual_modo = nextMode;
            if (nextMode === 'general') {
                allowedUpdates.limite_mensual_gramos = null;
            } else {
                const parsedLim = Number(body.limite_mensual_gramos);
                if (!Number.isFinite(parsedLim) || parsedLim <= 0) {
                    return NextResponse.json({ error: 'El límite mensual individual debe ser mayor a 0 gramos' }, { status: 400 });
                }
                allowedUpdates.limite_mensual_gramos = parsedLim;
            }

            if (body.limite_mensual_motivo !== undefined) {
                allowedUpdates.limite_mensual_motivo = body.limite_mensual_motivo === null || String(body.limite_mensual_motivo).trim() === ''
                    ? null
                    : String(body.limite_mensual_motivo).trim().slice(0, 500);
            }
            allowedUpdates.limite_mensual_actualizado_at = new Date().toISOString();
            allowedUpdates.limite_mensual_actualizado_por = callerSocio?.id || null;
        } else if (body.limite_mensual_motivo !== undefined) {
            allowedUpdates.limite_mensual_motivo = body.limite_mensual_motivo === null || String(body.limite_mensual_motivo).trim() === ''
                ? null
                : String(body.limite_mensual_motivo).trim().slice(0, 500);
            allowedUpdates.limite_mensual_actualizado_at = new Date().toISOString();
            allowedUpdates.limite_mensual_actualizado_por = callerSocio?.id || null;
        }

        if (Object.keys(allowedUpdates).length === 0) {
            return NextResponse.json({ error: 'No se recibieron campos válidos para actualizar' }, { status: 400 });
        }

        allowedUpdates.updated_at = new Date().toISOString();

        let updateQuery = supabaseAdmin
            .from('socios')
            .update(allowedUpdates)
            .eq('id', id);
        if (currentRow.updated_at) {
            updateQuery = updateQuery.eq('updated_at', currentRow.updated_at);
        }
        const { data: updated, error } = await updateQuery
            .select('*')
            .maybeSingle();

        if (error) {
            return NextResponse.json({ error: error.message }, { status: 500 });
        }
        if (!updated) {
            return NextResponse.json(
                { error: 'Conflicto de concurrencia o socio inexistente: no se aplicaron cambios.' },
                { status: 409 }
            );
        }
        if (allowedUpdates.bloqueado !== undefined && updated.bloqueado !== allowedUpdates.bloqueado) {
            return NextResponse.json(
                { error: 'No se pudo confirmar la persistencia del bloqueo preventivo.' },
                { status: 409 }
            );
        }

        const previousValues: Record<string, any> = {};
        const newValues: Record<string, any> = {};
        for (const k of Object.keys(allowedUpdates)) {
            if (k === 'updated_at') continue;
            previousValues[k] = (currentRow as any)[k] ?? null;
            newValues[k] = (updated as any)[k] ?? null;
        }
        const blockChanged = allowedUpdates.bloqueado !== undefined && allowedUpdates.bloqueado !== currentRow.bloqueado;
        const limitChanged =
            (allowedUpdates.limite_mensual_modo !== undefined && allowedUpdates.limite_mensual_modo !== currentRow.limite_mensual_modo) ||
            (allowedUpdates.limite_mensual_gramos !== undefined && Number(allowedUpdates.limite_mensual_gramos) !== Number(currentRow.limite_mensual_gramos));

        // Audit log de actualización administrativa (preserva valores anterior y posterior)
        const { error: auditErr } = await supabaseAdmin.from('audit_logs').insert({
            user_id: access.user!.id,
            actor_socio_id: callerSocio?.id || null,
            action: blockChanged
                ? (updated.bloqueado ? 'SOCIO_BLOCKED' : 'SOCIO_UNBLOCKED')
                : limitChanged
                  ? 'SOCIO_DISPENSATION_LIMIT_UPDATED'
                  : 'SOCIO_UPDATED',
            entity_type: 'socios',
            entity_id: id,
            details: {
                updated_by: access.user!.email || access.user!.id,
                updated_fields: Object.keys(allowedUpdates),
                previous_values: previousValues,
                new_values: newValues
            }
        });
        if (auditErr) {
            console.warn('Could not register audit log for socio update:', auditErr);
        }

        return NextResponse.json(pickAllowedSocioColumns(updated));
    } catch (e: any) {
        return NextResponse.json({ error: e.message || 'Error interno' }, { status: 500 });
    }
}

export async function DELETE(
    request: Request,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const { id } = await params;
        const supabaseAdmin = getSupabaseAdmin();
        const access = await requireStaff(request, supabaseAdmin, true);
        if (access.response) return access.response;
        const user = access.user!;

        // Fetch Target to get Auth ID
        const { data: targetSocio, error: fetchError } = await supabaseAdmin.from('socios').select('auth_user_id, email').eq('id', id).single();
        if (fetchError || !targetSocio) {
            return NextResponse.json({ error: 'Socio not found' }, { status: 404 });
        }

        // Delete Auth User (if linked)
        let authUserDeleted = false;
        if (targetSocio.auth_user_id) {
            const { error: deleteAuthError } = await supabaseAdmin.auth.admin.deleteUser(targetSocio.auth_user_id);
            if (!deleteAuthError) authUserDeleted = true;
            else console.error("Failed to delete auth user by ID", deleteAuthError);
        }

        // Robust Cleanup: Search by email if not deleted yet
        if (!authUserDeleted && targetSocio.email) {
            const { data: { users }, error: listError } = await supabaseAdmin.auth.admin.listUsers();
            if (!listError) {
                const orphanUser = users.find(u => u.email === targetSocio.email);
                if (orphanUser) {
                    console.log(`Clearing orphan auth user: ${orphanUser.id} for email ${targetSocio.email}`);
                    await supabaseAdmin.auth.admin.deleteUser(orphanUser.id);
                }
            }
        }

        // Delete Socio Record
        const { error: deleteSocioError } = await supabaseAdmin.from('socios').delete().eq('id', id);
        if (deleteSocioError) throw deleteSocioError;

        // Audit
        await supabaseAdmin.from('audit_logs').insert({
            user_id: user.id,
            action: 'DELETE_SOCIO',
            entity_type: 'SOCIO',
            entity_id: id,
            details: { email: targetSocio.email, deleted_auth_id: targetSocio.auth_user_id }
        });

        return NextResponse.json({ success: true });

    } catch (e: any) {
        console.error("Delete Error:", e);
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}
