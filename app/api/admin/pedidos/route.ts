import { requireStaff } from '@/app/lib/api-auth';
import { shiftDateKey } from '@/helpers/orderDateHelpers';
import {
    computeMonthlyDispensationSummaryForMonth,
    getSanLuisMonthBounds,
    MonthlyLimitConfigInput,
    resolveMonthlyLimit,
    resolveOrderQuotaMonthKey,
} from '@/app/lib/monthly-dispensation';
import { createClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

// Cliente administrativo seguro aislado para verificaciones y consultas con service_role
const supabaseAdmin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    {
        auth: {
            autoRefreshToken: false,
            persistSession: false
        }
    }
);

// Estados canónicos activos y finalizados
const ACTIVE_STATUSES = ['pendiente', 'en_preparacion', 'confirmado', 'en_camino', 'listo_para_retiro'];
const FINALIZED_STATUSES = ['entregado', 'retirado', 'cancelado'];

export async function GET(request: Request) {
    try {
        // 1. Validar autenticación JWT y rol staff/admin en el servidor
        const access = await requireStaff(request, supabaseAdmin);
        if (access.response) return access.response;

        const { searchParams } = new URL(request.url);

        // Parámetros de consulta
        const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10));
        const limitParam = parseInt(searchParams.get('limit') || '15', 10);
        const maxAllowedLimit = (searchParams.get('legacy') === 'true' || limitParam > 100) ? 1000 : 100;
        const limit = Math.min(maxAllowedLimit, Math.max(1, isNaN(limitParam) ? 15 : limitParam));
        
        const statusParam = (searchParams.get('status') || 'active').trim();
        const origenParam = searchParams.get('origen') || 'all';
        const tipoPedidoParam = searchParams.get('tipoPedido') || 'all';
        const desdeParam = searchParams.get('desde');
        const hastaParam = searchParams.get('hasta');
        const search = (searchParams.get('search') || '').trim();
        const sortBy = searchParams.get('sortBy') || 'created_at';
        const sortDir = (searchParams.get('sortDir') || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
        const includeArchived = searchParams.get('includeArchived') === 'true' || statusParam === 'archived';
        const isLegacy = searchParams.get('legacy') === 'true';

        // 2. Calcular conteos globales para las pestañas (conjunto completo no paginado)
        const { data: allStatuses, error: countError } = await supabaseAdmin
            .from('pedidos')
            .select('estado, archivado');

        const counts = {
            all: 0,
            active: 0,
            en_preparacion: 0,
            finalized: 0,
            archived: 0
        };

        if (!countError && allStatuses) {
            allStatuses.forEach((p: any) => {
                if (p.archivado) {
                    counts.archived++;
                } else {
                    counts.all++;
                    if (ACTIVE_STATUSES.includes(p.estado)) counts.active++;
                    if (p.estado === 'en_preparacion') counts.en_preparacion++;
                    if (FINALIZED_STATUSES.includes(p.estado)) counts.finalized++;
                }
            });
        }

        // 3. Si hay término de búsqueda, resolver primero identificadores de socios coincidentes
        let matchedSocioIds: string[] | null = null;
        let isUuidSearch = false;

        if (search) {
            // Verificar si el término de búsqueda es un UUID directo de pedido
            isUuidSearch = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search);

            // Búsqueda en socios por nombre, apellido o DNI
            const safeSearch = search.replace(/[%_,]/g, '');
            if (safeSearch.length > 0) {
                const { data: sociosFound } = await supabaseAdmin
                    .from('socios')
                    .select('id')
                    .or(`nombre.ilike.%${safeSearch}%,apellido.ilike.%${safeSearch}%,dni.ilike.%${safeSearch}%`);

                matchedSocioIds = (sociosFound || []).map((s: any) => s.id);
            }
        }

        // 4. Construir la consulta principal sobre 'pedidos'
        let query = supabaseAdmin
            .from('pedidos')
            .select(`
                *,
                socio:socios(
                    id,
                    nombre,
                    apellido,
                    dni,
                    email,
                    telefono,
                    status,
                    rol
                )
            `, { count: 'exact' });

        // Filtro de archivado
        if (statusParam === 'archived') {
            query = query.eq('archivado', true);
        } else if (!includeArchived) {
            query = query.or('archivado.is.null,archivado.eq.false');
        }

        // Filtro por Estado
        if (statusParam === 'active') {
            query = query.in('estado', ACTIVE_STATUSES);
        } else if (statusParam === 'finalized') {
            query = query.in('estado', FINALIZED_STATUSES);
        } else if (statusParam === 'en_preparacion') {
            query = query.eq('estado', 'en_preparacion');
        } else if (statusParam !== 'all' && statusParam !== 'archived') {
            query = query.eq('estado', statusParam);
        }

        // Filtro por Origen
        if (origenParam === 'sede' || origenParam === 'admin') {
            query = query.eq('origen', 'admin');
        } else if (origenParam === 'app') {
            query = query.eq('origen', 'app');
        }

        // Filtro por Tipo de Pedido
        if (tipoPedidoParam === 'delivery' || tipoPedidoParam === 'retiro_sede') {
            query = query.eq('tipo_pedido', tipoPedidoParam);
        }

        // Filtro por Rango de Fechas
        if (desdeParam && /^\d{4}-\d{2}-\d{2}$/.test(desdeParam)) {
            query = query.gte('created_at', `${desdeParam}T00:00:00-03:00`);
        }
        if (hastaParam && /^\d{4}-\d{2}-\d{2}$/.test(hastaParam)) {
            const nextDayKey = shiftDateKey(hastaParam, 1);
            query = query.lt('created_at', `${nextDayKey}T00:00:00-03:00`);
        }

        // Filtro por Búsqueda (Socio o ID de Pedido)
        if (search) {
            if (isUuidSearch) {
                // Si es un UUID exacto, coincidir con ID de pedido o con socios coincidentes
                if (matchedSocioIds && matchedSocioIds.length > 0) {
                    query = query.or(`id.eq.${search},socio_id.in.(${matchedSocioIds.join(',')})`);
                } else {
                    query = query.eq('id', search);
                }
            } else if (matchedSocioIds && matchedSocioIds.length > 0) {
                query = query.in('socio_id', matchedSocioIds);
            } else {
                // Búsqueda sin coincidencias en socios ni UUID válido -> devolver vacío directamente
                return NextResponse.json({
                    pedidos: [],
                    pagination: {
                        page,
                        limit,
                        totalCount: 0,
                        totalPages: 0,
                        hasMore: false
                    },
                    counts
                }, {
                    headers: { 'Cache-Control': 'private, no-store' }
                });
            }
        }

        // 5. Ordenamiento estable con desempate determinista por ID
        const validSortFields = ['created_at', 'fecha_retiro_preferida', 'updated_at'];
        const actualSortBy = validSortFields.includes(sortBy) ? sortBy : 'created_at';
        query = query.order(actualSortBy, { ascending: sortDir === 'asc', nullsFirst: false });
        query = query.order('id', { ascending: false });

        // 6. Aplicar paginación server-side
        const from = (page - 1) * limit;
        const to = from + limit - 1;
        query = query.range(from, to);

        const { data: pedidos, count: totalCount, error: queryError } = await query;

        if (queryError) {
            console.error('API /api/admin/pedidos query error:', queryError);
            return NextResponse.json(
                { error: `Error al consultar pedidos: ${queryError.message}` },
                { status: 500 }
            );
        }

        const total = totalCount || 0;
        const totalPages = Math.ceil(total / limit);
        const hasMore = page < totalPages;

        // 7. Enriquecer en memoria los ítems con el catálogo de productos (consulta por lote)
        // Reglas de negocio:
        // - Priorizar el nombre registrado originalmente en el pedido si existe
        // - Si no existe, usar el nombre recuperado del catálogo como referencia en memoria
        // - Si el producto no existe en el catálogo, «Producto no identificado (<id>)»
        // - Preservar inmutabilidad de la base de datos (sin alterar pedidos.items persistido)
        type RawOrderItem = {
            productoId?: string;
            producto_id?: string;
            id?: string;
            cantidad?: number;
            productoNombre?: string;
            nombre?: string;
            precioUnitario?: number;
            [key: string]: unknown;
        };

        const typedPedidos = pedidos || [];
        const productIds = new Set<string>();

        typedPedidos.forEach((p: any) => {
            const rawItems: RawOrderItem[] = Array.isArray(p.items) ? p.items : [];
            rawItems.forEach((it) => {
                const pid = it.productoId || it.producto_id || it.id;
                if (pid && typeof pid === 'string') {
                    productIds.add(pid);
                }
            });
        });

        const catalogMap = new Map<string, string>();
        if (productIds.size > 0) {
            const { data: catalogProds, error: catalogErr } = await supabaseAdmin
                .from('products')
                .select('id, nombre')
                .in('id', Array.from(productIds));

            if (!catalogErr && catalogProds) {
                catalogProds.forEach((cp: { id: string; nombre: string }) => {
                    catalogMap.set(cp.id, cp.nombre);
                });
            }
        }

        const socioIds = Array.from(
            new Set(
                typedPedidos
                    .map((p: any) => p.socio_id)
                    .filter((sid: unknown): sid is string => typeof sid === 'string' && sid.length > 0)
            )
        );

        const currentMonthKey = getSanLuisMonthBounds().monthKey;
        const quotaCache = new Map<string, any>();

        if (socioIds.length > 0) {
            const [{ data: cfgRows }, { data: socioRows }, { data: socioOrders }, { data: allProducts }] = await Promise.all([
                supabaseAdmin.from('global_configs').select('key, value'),
                supabaseAdmin
                    .from('socios')
                    .select('id, limite_mensual_modo, limite_mensual_gramos')
                    .in('id', socioIds),
                supabaseAdmin
                    .from('pedidos')
                    .select('id, socio_id, estado, archivado, quota_month_start, fecha_entrega_efectiva, created_at, items')
                    .in('socio_id', socioIds)
                    .neq('estado', 'cancelado'),
                supabaseAdmin
                    .from('products')
                    .select('id, tipo, peso_gramos, nombre'),
            ]);

            const cfgObj: MonthlyLimitConfigInput = {};
            for (const row of cfgRows || []) {
                (cfgObj as any)[row.key] = row.value;
            }

            const fallbackProdMap = new Map<string, { tipo?: string; peso_gramos?: number; nombre?: string }>();
            for (const prod of allProducts || []) {
                fallbackProdMap.set(prod.id, prod);
                if (!catalogMap.has(prod.id) && prod.nombre) {
                    catalogMap.set(prod.id, prod.nombre);
                }
            }

            const socioLimitMap = new Map<string, { limite_mensual_modo?: string | null; limite_mensual_gramos?: number | null }>();
            for (const s of socioRows || []) {
                socioLimitMap.set(s.id, s);
            }

            const ordersBySocio = new Map<string, any[]>();
            for (const ord of socioOrders || []) {
                const arr = ordersBySocio.get(ord.socio_id) || [];
                arr.push(ord);
                ordersBySocio.set(ord.socio_id, arr);
            }

            for (const p of typedPedidos) {
                const sid = p.socio_id;
                if (!sid) continue;
                const mKey = resolveOrderQuotaMonthKey(p) || currentMonthKey;
                const cacheKey = `${sid}:${mKey}`;
                if (quotaCache.has(cacheKey)) continue;

                const sRow = socioLimitMap.get(sid);
                const limitResolution = resolveMonthlyLimit({
                    globalConfigs: cfgObj,
                    individualLimitGrams: sRow?.limite_mensual_gramos,
                    limiteMensualModo: sRow?.limite_mensual_modo,
                });
                const summary = computeMonthlyDispensationSummaryForMonth({
                    orders: ordersBySocio.get(sid) || [],
                    limitResolution,
                    monthKey: mKey,
                    fallbackProductMap: fallbackProdMap,
                });
                const totalCommittedGrams = Number((summary.dispensedGrams + summary.pendingGrams).toFixed(2));
                quotaCache.set(cacheKey, {
                    monthKey: summary.monthKey,
                    monthLabel: summary.monthLabel,
                    isHistoricalMonth: summary.monthKey !== currentMonthKey,
                    effectiveLimitGrams: summary.limitGrams,
                    dispensedGrams: summary.dispensedGrams,
                    pendingGrams: summary.pendingGrams,
                    totalCommittedGrams,
                    availableGrams: summary.availableAfterPendingGrams,
                    dispensedPercent: summary.dispensedPercent,
                    pendingPercent: summary.pendingPercent,
                    limitMode: summary.limitResolution.source,
                });
            }
        }

        const enrichedPedidos = typedPedidos.map((p: any) => {
            const mKey = resolveOrderQuotaMonthKey(p) || currentMonthKey;
            const monthlyQuota = p.socio_id ? (quotaCache.get(`${p.socio_id}:${mKey}`) ?? null) : null;
            if (!Array.isArray(p.items)) return { ...p, monthlyQuota };
            return {
                ...p,
                monthlyQuota,
                items: p.items.map((it: RawOrderItem) => {
                    const pid = it.productoId || it.producto_id || it.id || '';
                    const originalName = (typeof it.productoNombre === 'string' && it.productoNombre.trim())
                        || (typeof it.nombre === 'string' && it.nombre.trim())
                        || null;

                    if (originalName) {
                        return {
                            ...it,
                            productoId: pid,
                            cantidad: Number(it.cantidad) || 1,
                            productoNombre: originalName,
                            nombreOrigen: 'original' as const
                        };
                    }

                    const catalogName = pid ? catalogMap.get(pid) : null;
                    if (catalogName) {
                        return {
                            ...it,
                            productoId: pid,
                            cantidad: Number(it.cantidad) || 1,
                            productoNombre: catalogName,
                            nombreOrigen: 'catalogo' as const
                        };
                    }

                    return {
                        ...it,
                        productoId: pid,
                        cantidad: Number(it.cantidad) || 1,
                        productoNombre: pid ? `Producto no identificado (${pid.slice(0, 8)})` : 'Producto no identificado',
                        nombreOrigen: 'desconocido' as const
                    };
                })
            };
        });

        // Soporte retrocompatible para clientes legacy que esperan un array directo
        if (isLegacy) {
            return NextResponse.json(enrichedPedidos, {
                headers: { 'Cache-Control': 'private, no-store' }
            });
        }

        return NextResponse.json({
            pedidos: enrichedPedidos,
            pagination: {
                page,
                limit,
                totalCount: total,
                totalPages,
                hasMore
            },
            counts
        }, {
            headers: { 'Cache-Control': 'private, no-store' }
        });

    } catch (e: any) {
        console.error('API /api/admin/pedidos catch error:', e);
        return NextResponse.json(
            { error: `Error interno del servidor: ${e.message}` },
            { status: 500 }
        );
    }
}

// PATCH: Archivado y Restauración de Pedidos con Auditoría
export async function PATCH(request: Request) {
    try {
        const access = await requireStaff(request, supabaseAdmin);
        if (access.response || !access.user) {
            return access.response || NextResponse.json({ error: 'No autorizado' }, { status: 401 });
        }

        const body = await request.json().catch(() => null);
        if (!body || !body.orderId || typeof body.archivado !== 'boolean') {
            return NextResponse.json(
                { error: 'Parámetros inválidos. Se requiere orderId y archivado (boolean).' },
                { status: 400 }
            );
        }

        const { orderId, archivado, motivo } = body;

        // Validar formato UUID estricto
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId)) {
            return NextResponse.json(
                { error: 'Formato de orderId inválido (se requiere UUID canónico).' },
                { status: 400 }
            );
        }

        // 1. Verificar existencia y estado del pedido
        const { data: existing, error: findError } = await supabaseAdmin
            .from('pedidos')
            .select('id, estado, archivado, socio_id')
            .eq('id', orderId)
            .single();

        if (findError || !existing) {
            return NextResponse.json({ error: 'Pedido no encontrado' }, { status: 404 });
        }

        // 2. Control de reglas de negocio para archivado: solo se pueden archivar pedidos finalizados
        if (archivado && !FINALIZED_STATUSES.includes(existing.estado)) {
            return NextResponse.json({
                error: `No se puede archivar un pedido con estado activo '${existing.estado}'. Solo se permite archivar pedidos finalizados ('entregado', 'retirado' o 'cancelado').`
            }, { status: 400 });
        }

        // 3. Actualizar exclusivamente la columna 'archivado' (garantiza inmutabilidad de estado operativo y stock)
        const { data: updated, error: updateError } = await supabaseAdmin
            .from('pedidos')
            .update({ archivado })
            .eq('id', orderId)
            .select('id, estado, archivado, updated_at')
            .single();

        if (updateError) {
            console.error('Error al actualizar archivado de pedido:', updateError);
            return NextResponse.json({ error: updateError.message }, { status: 500 });
        }

        // 4. Registrar log de auditoría obligatorio
        try {
            await supabaseAdmin.from('audit_logs').insert({
                user_id: access.user.id,
                action: archivado ? 'ORDER_ARCHIVED' : 'ORDER_UNARCHIVED',
                entity_type: 'pedidos',
                entity_id: orderId,
                details: {
                    motivo: motivo || (archivado ? 'Archivado administrativo' : 'Restauración administrativa'),
                    estado_pedido: existing.estado,
                    socio_id: existing.socio_id
                }
            });
        } catch (auditErr) {
            console.warn('Aviso: fallo al registrar log de auditoría:', auditErr);
        }

        return NextResponse.json({
            success: true,
            orderId,
            archivado: updated.archivado,
            estado: updated.estado,
            updatedAt: updated.updated_at
        });

    } catch (e: any) {
        console.error('API /api/admin/pedidos PATCH error:', e);
        return NextResponse.json(
            { error: `Error interno al actualizar pedido: ${e.message}` },
            { status: 500 }
        );
    }
}

