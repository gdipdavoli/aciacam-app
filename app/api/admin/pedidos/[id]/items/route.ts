import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireStaff } from '@/app/lib/api-auth';
import { createClientServer } from '@/app/lib/supabase/server';
import { tryGetConfiguredProductAporte } from '@/app/lib/order-pricing';

export const runtime = 'nodejs';

const supabaseAdmin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
);

const TERMINAL_STATES = new Set(['cancelado', 'entregado', 'retirado']);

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
            return NextResponse.json({ error: 'ID de pedido inválido' }, { status: 400 });
        }

        const body = await request.json().catch(() => null);
        const rawItems = body?.items;
        if (!Array.isArray(rawItems) || rawItems.length === 0) {
            return NextResponse.json({ error: 'El pedido debe tener al menos un producto.' }, { status: 400 });
        }

        const { data: currentOrder, error: orderErr } = await supabaseAdmin
            .from('pedidos')
            .select('id, socio_id, estado, items, total')
            .eq('id', id)
            .maybeSingle();

        if (orderErr || !currentOrder) {
            return NextResponse.json({ error: 'No se pudo cargar la información del pedido.' }, { status: 404 });
        }

        const currentStatus = String(currentOrder.estado || '').toLowerCase();
        if (TERMINAL_STATES.has(currentStatus)) {
            return NextResponse.json(
                { error: `Operación inválida: No se pueden modificar los ítems de un pedido en estado terminal '${currentOrder.estado}'.` },
                { status: 409 }
            );
        }

        const [{ data: products, error: prodErr }, { data: pagos }] = await Promise.all([
            supabaseAdmin
                .from('products')
                .select('*'),
            supabaseAdmin
                .from('pagos')
                .select('id, monto')
                .eq('pedido_id', id),
        ]);

        if (prodErr || !products) {
            return NextResponse.json({ error: 'No se pudo cargar el catálogo de productos.' }, { status: 500 });
        }

        const productsById = new Map<string, any>();
        for (const p of products) {
            productsById.set(p.id, p);
        }

        const normalizedItems: Array<Record<string, any>> = [];
        let newTotal = 0;

        for (const item of rawItems) {
            const productoId = String(item?.productoId || item?.producto_id || '').trim();
            const cantidad = Number(item?.cantidad);
            if (!productoId || !Number.isInteger(cantidad) || cantidad <= 0) {
                return NextResponse.json({ error: 'Cada ítem debe tener un producto válido y cantidad entera mayor a cero.' }, { status: 400 });
            }

            const prod = productsById.get(productoId);
            if (!prod) {
                return NextResponse.json({ error: `Producto no encontrado en catálogo (${productoId}).` }, { status: 404 });
            }

            const unitAporte = tryGetConfiguredProductAporte(prod);
            if (unitAporte === null) {
                return NextResponse.json(
                    { error: `Error de configuración: el producto "${prod.nombre}" no tiene configurado su aporte individual.` },
                    { status: 422 }
                );
            }
            newTotal += unitAporte * cantidad;

            normalizedItems.push({
                productoId: prod.id,
                productoNombre: prod.nombre,
                cantidad,
                tipo: prod.tipo,
                peso_gramos: prod.peso_gramos,
                aporte_unidad: prod.aporte_unidad,
                precioUnitario: unitAporte,
            });
        }

        newTotal = Number(newTotal.toFixed(2));
        const previousTotal = Number(currentOrder.total ?? 0);
        const pagosSum = Number((pagos || []).reduce((acc: number, p: any) => acc + Number(p?.monto || 0), 0).toFixed(2));
        const saldoPendiente = Number(Math.max(0, newTotal - pagosSum).toFixed(2));

        const authHeader = request.headers.get('authorization');
        const supabaseUser = authHeader
            ? createClient(
                  process.env.NEXT_PUBLIC_SUPABASE_URL!,
                  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
                  {
                      auth: { autoRefreshToken: false, persistSession: false },
                      global: { headers: { Authorization: authHeader } },
                  }
              )
            : await createClientServer();

        const { data: updatedOrder, error: updateErr } = await supabaseUser
            .from('pedidos')
            .update({
                items: normalizedItems,
                total: newTotal,
            })
            .eq('id', id)
            .select('id, estado, items, total')
            .single();

        if (updateErr) {
            const msg = updateErr.message || 'Error al actualizar los ítems del pedido.';
            const isLimit = /MONTHLY_LIMIT_EXCEEDED/i.test(msg);
            return NextResponse.json(
                {
                    code: isLimit ? 'MONTHLY_LIMIT_EXCEEDED' : undefined,
                    error: isLimit
                        ? 'La modificación excede el límite mensual vigente considerando dispensas y pedidos activos del socio.'
                        : msg,
                },
                { status: isLimit ? 409 : 400 }
            );
        }

        const { data: actorSocio } = await supabaseAdmin
            .from('socios')
            .select('id')
            .eq('auth_user_id', access.user.id)
            .maybeSingle();

        await supabaseAdmin.from('audit_logs').insert({
            user_id: access.user.id,
            actor_socio_id: actorSocio?.id || null,
            action: 'UPDATE_ORDER_ITEMS',
            entity_type: 'ORDER',
            entity_id: id,
            details: {
                socio_id: currentOrder.socio_id,
                previous_total: previousTotal,
                new_total: newTotal,
                pagos_sum: pagosSum,
                saldo_pendiente: saldoPendiente,
                previous_items: currentOrder.items,
                new_items: normalizedItems,
            },
        });

        return NextResponse.json({
            success: true,
            pedido: updatedOrder,
            items: normalizedItems,
            previousTotal,
            newTotal,
            pagosSum,
            saldoPendiente,
        });
    } catch (e: any) {
        return NextResponse.json({ error: e?.message || 'Error interno al actualizar ítems del pedido' }, { status: 500 });
    }
}
