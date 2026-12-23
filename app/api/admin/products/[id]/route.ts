import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireStaff } from '@/app/lib/api-auth';
import { validateProductWeight } from '@/app/lib/product-weight-validation';

export const runtime = 'nodejs';

const supabaseAdmin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
);

const PENDING_STATUSES = ['pendiente', 'confirmado', 'en_preparacion', 'listo_para_retiro', 'en_camino'];

export async function PATCH(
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

        const { data: current, error: curErr } = await supabaseAdmin
            .from('products')
            .select('*')
            .eq('id', id)
            .maybeSingle();

        if (curErr || !current) {
            return NextResponse.json({ error: 'Producto no encontrado' }, { status: 404 });
        }

        const nextNombre = body.nombre !== undefined ? String(body.nombre).trim() : current.nombre;
        const nextTipo = body.tipo !== undefined ? String(body.tipo).trim() : current.tipo;
        const nextPeso = body.peso_gramos !== undefined ? Number(body.peso_gramos) : Number(current.peso_gramos ?? 0);

        const weightCheck = validateProductWeight({
            nombre: nextNombre,
            tipo: nextTipo,
            peso_gramos: nextPeso,
        });
        if (!weightCheck.valid) {
            return NextResponse.json({ error: weightCheck.error || 'Peso inválido' }, { status: 400 });
        }

        const prevPeso = Number(current.peso_gramos ?? 0);
        const weightChanged = body.peso_gramos !== undefined && nextPeso !== prevPeso;
        const changeType = body.weight_change_type === 'cambio_presentacion' ? 'cambio_presentacion' : 'correccion_error';
        const changeReason = String(body.weight_change_reason || '').trim().slice(0, 500);

        if (weightChanged && !changeReason) {
            return NextResponse.json(
                { error: 'Motivo obligatorio al modificar el peso del producto' },
                { status: 400 }
            );
        }

        const dbUpdates: Record<string, any> = {};
        if (body.nombre !== undefined) dbUpdates.nombre = nextNombre;
        if (body.tipo !== undefined) dbUpdates.tipo = nextTipo;
        if (body.descripcion !== undefined) dbUpdates.descripcion = body.descripcion;
        if (body.categoria !== undefined) dbUpdates.categoria = body.categoria;
        if (body.activo !== undefined) dbUpdates.activo = Boolean(body.activo);
        if (body.imagen !== undefined) dbUpdates.imagen = body.imagen;
        if (body.peso_gramos !== undefined) dbUpdates.peso_gramos = nextPeso;
        if (body.aporte_unidad !== undefined) {
            const parsedAporte = body.aporte_unidad === null || body.aporte_unidad === '' ? null : Number(body.aporte_unidad);
            if (parsedAporte === null || !Number.isFinite(parsedAporte) || parsedAporte < 0) {
                return NextResponse.json(
                    { error: 'El aporte individual del producto es obligatorio y debe ser un número mayor o igual a 0.' },
                    { status: 400 }
                );
            }
            dbUpdates.aporte_unidad = parsedAporte;
        }
        if (body.stockDisponible !== undefined) dbUpdates.stock_disponible = Number(body.stockDisponible);
        if (body.last_audit_note !== undefined) dbUpdates.last_audit_note = body.last_audit_note;

        let weightAudit: Record<string, any> | null = null;
        let actorSocioId: string | null = null;

        if (weightChanged) {
            let pendingCount = 0;
            const { data: pendRows } = await supabaseAdmin
                .from('pedidos')
                .select('id, archivado, items')
                .in('estado', PENDING_STATUSES);
            for (const o of pendRows || []) {
                if (o.archivado) continue;
                const items = Array.isArray(o.items) ? o.items : [];
                if (items.some((it: any) => String(it?.productoId || it?.producto?.id || '') === id)) {
                    pendingCount++;
                }
            }

            const { data: actorSocio } = await supabaseAdmin
                .from('socios')
                .select('id')
                .eq('auth_user_id', access.user.id)
                .maybeSingle();

            actorSocioId = actorSocio?.id || null;
            weightAudit = {
                previous_peso: prevPeso,
                next_peso: nextPeso,
                change_type: changeType,
                reason: changeReason,
                pending_orders_count: pendingCount,
            };
        }

        const { data: updated, error: updErr } = await supabaseAdmin.rpc(
            'admin_update_product_with_weight_audit',
            {
                p_product_id: id,
                p_updates: dbUpdates,
                p_actor_user_id: access.user.id,
                p_actor_socio_id: actorSocioId,
                p_weight_audit: weightAudit,
            }
        );

        if (updErr) {
            return NextResponse.json({ error: updErr.message }, { status: 500 });
        }

        return NextResponse.json(updated);
    } catch (e: any) {
        return NextResponse.json({ error: e?.message || 'Error actualizando producto' }, { status: 500 });
    }
}
