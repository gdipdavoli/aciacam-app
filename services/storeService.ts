import { Producto, Pedido, OrderType, OrderItem, Socio, Pago, ProductoWithStockInfo, CierreMensual, PedidosFilterOptions, PaginatedPedidosResult } from '@/types';
import { selectPreferredCierre } from '@/app/lib/cierres/constancia-print';
import { supabase } from './supabaseClient';
import { calculateCartSummary, getUnitAporte, isOilProduct } from '@/app/lib/order-pricing';
import { parseMonthlyLimitExceededMessage } from '@/app/lib/monthly-dispensation';
import * as DocService from './documentacionService';
import { fetchLinkedProfile } from './linkedProfile';
import {
    TERMINAL_ORDER_STATUSES,
    ORDER_STALE_STATE_MSG,
    translateOrderStateError,
    createOrderStateConflictError,
} from '@/app/lib/order-state-errors';

const STORAGE_KEY_PEDIDOS = 'aciacam_pedidos';
// const STORAGE_KEY_SOCIOS = 'aciacam_socios'; // No longer used for reading

// Helper to map DB row to Pago type
const mapPagoFromDB = (row: any): Pago => ({
    id: row.id,
    socioId: row.socio_id,
    fecha: row.fecha,
    concepto: row.concepto,
    monto: parseFloat(row.monto),
    medioDePago: row.medio_de_pago,
    pedidoId: row.pedido_id,
    referencia: row.referencia,
    socio: row.socio ? mapSocioFromDB(row.socio) : undefined
});

// Helper to map DB row to Socio type
const mapSocioFromDB = (row: any): Socio => {
    return {
        id: row.id,
        nombre: row.nombre || '',
        apellido: row.apellido || '',
        dni: row.dni || '',
        telefono: row.telefono || '',
        fechaNacimiento: row.fecha_nacimiento, // DB snake_case to camelCase if needed, but here it might be direct
        email: row.email || '',
        rol: row.rol || 'socio', // Default generic role for imported rows

        // Admin props
        ordenLibro: row.orden_libro,
        actaNumero: row.acta_numero,
        debe: row.debe,
        fechaIngresoOng: row.fecha_ingreso_ong,
        // vinculacion: row.vinculacion, // Field not in diagnosis sample, ignore for now
        activo: true, // Force active for now manually or derived
        envios_habilitados: row.envios_habilitados || false,

        // MEJ-06: Límite mensual individual de dispensación
        limite_mensual_modo: row.limite_mensual_modo ?? null,
        limite_mensual_gramos: row.limite_mensual_gramos !== undefined && row.limite_mensual_gramos !== null ? Number(row.limite_mensual_gramos) : null,
        limite_mensual_motivo: row.limite_mensual_motivo ?? null,
        limite_mensual_actualizado_at: row.limite_mensual_actualizado_at ?? null,
        limite_mensual_actualizado_por: row.limite_mensual_actualizado_por ?? null,

        // Location
        localidad: row.localidad,
        direccion: row.domicilio,

        // Reprocann (with fallback from joined reprocann document if present)
        reprocann: (() => {
            const reproDocs = Array.isArray(row.documentos)
                ? row.documentos.filter((d: any) => String(d.tipo || '').toLowerCase().trim().includes('reprocann'))
                : [];
            // Prefer current document (is_current === true), or fallback to newest version / first record
            const reproDoc = reproDocs.find((d: any) => d.is_current === true) || reproDocs[0];
            return {
                numeroTramite: row.reprocann_num_tramite,
                fechaAlta: row.reprocann_fecha_alta || reproDoc?.fecha_emision?.slice(0, 10),
                fechaVencimiento: row.reprocann_fecha_vencimiento || row.reprocann_vencimiento || reproDoc?.fecha_vencimiento?.slice(0, 10),
                estado: row.reprocann_estado || (reproDoc?.verificacion_estado === 'aprobado' ? 'vigente' : 'pendiente'),
            };
        })(),
        medicoNombre: row.medico_nombre,
        medicoMatricula: row.medico_matricula,
        diagnosticoPrincipal: row.diagnostico,

        // Documentacion (Construct from joined fields if they exist)
        documentacion: (() => {
            const docs: any = {
                contrato: {
                    estado: row.contrato_estado || 'pendiente',
                    monto: row.contrato_valor,
                }
            };
            
            if (row.documentos && Array.isArray(row.documentos)) {
                // Prioritize active/current documents: is_current === true first, then highest version
                const sortedDocs = [...row.documentos].sort((a, b) => {
                    if (a.is_current === true && b.is_current !== true) return -1;
                    if (b.is_current === true && a.is_current !== true) return 1;
                    return (b.version || 0) - (a.version || 0);
                });

                sortedDocs.forEach((d: any) => {
                    const rawTipo = String(d.tipo || '').toLowerCase().trim();
                    const isDeclaracion = rawTipo === 'declaracionjurada' || rawTipo === 'declaracion_jurada' || (rawTipo.includes('declaracion') && rawTipo.includes('jurada'));
                    
                    const canonicalKey = isDeclaracion
                        ? 'declaracion_jurada'
                        : rawTipo.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\s-]/g, '_');

                    // Prevent historical replaced documents (is_current === false) from overwriting current documents
                    if (docs[canonicalKey] && d.is_current === false) {
                        return;
                    }
                    
                    // Map verification state to legacy 'estado' for the DocumentStatusBadge
                    let estado = d.estado || (d.archivo_path ? 'completo' : 'pendiente');
                    if (d.verificacion_estado === 'aprobado') estado = 'completo';
                    else if (d.verificacion_estado === 'rechazado') estado = 'rechazado';
                    else if (d.verificacion_estado === 'en_revision') estado = 'en_revision';
                    else if (d.archivo_path && d.verificacion_estado === 'pendiente') estado = 'en_revision';

                    const docObj = {
                        estado,
                        archivoPath: d.archivo_path,
                        fechaEmision: d.fecha_emision?.slice(0, 10),
                        fechaVencimiento: d.fecha_vencimiento?.slice(0, 10),
                        verificacion_obs: d.verificacion_obs,
                        verificacion_estado: d.verificacion_estado
                    };

                    docs[canonicalKey] = docObj;
                    // Backward compatibility alias for UI consumers expecting camelCase
                    if (isDeclaracion) {
                        docs['declaracionJurada'] = docObj;
                    }
                });
            }
            return docs;
        })(),

        estadoCuenta: row.estado_cuenta || undefined,

        // Status & Auth
        auth_user_id: row.auth_user_id,
        status: row.status || 'draft',
        invited_at: row.invited_at,
        terms_accepted_at: row.terms_accepted_at,
        terms_version: row.terms_version,
        onboarding_completed_at: row.onboarding_completed_at,
        bloqueado: row.bloqueado,
        motivo_bloqueo: row.motivo_bloqueo,
        updated_at: row.updated_at,
        last_sign_in_at: row.last_sign_in_at
    };
};

// Start of StoreService Object
// Helper to get orders from storage
const getStoredPedidos = (): Pedido[] => {
    if (typeof window === 'undefined') return [];
    const stored = localStorage.getItem(STORAGE_KEY_PEDIDOS);
    if (!stored) return [];
    try {
        return JSON.parse(stored);
    } catch (e) {
        console.error('Error parsing orders from storage', e);
        return [];
    }
};

// Helper to save orders to storage
const saveStoredPedidos = (pedidos: Pedido[]) => {
    if (typeof window !== 'undefined') {
        localStorage.setItem(STORAGE_KEY_PEDIDOS, JSON.stringify(pedidos));
    }
};

// Helper to map DB Product
const mapProductFromDB = (row: any): Producto => ({
    id: row.id,
    nombre: row.nombre,
    tipo: row.tipo,
    descripcion: row.descripcion,
    categoria: row.categoria,
    stockDisponible: row.stock_disponible,
    activo: row.activo,
    imagen: row.imagen,
    peso_gramos: row.peso_gramos !== undefined && row.peso_gramos !== null
        ? Number(row.peso_gramos)
        : (String(row.tipo || '').toLowerCase() === 'gotero' || String(row.tipo || '').toLowerCase() === 'aceite' ? 0 : 1),
    aporte_unidad: row.aporte_unidad !== undefined && row.aporte_unidad !== null ? Number(row.aporte_unidad) : undefined,
    precio: row.precio !== undefined && row.precio !== null ? Number(row.precio) : undefined,
    ratio: row.ratio,
    concentracion: row.concentracion,
});

// Helper to map DB Order
export const mapPedidoFromDB = (row: any): Pedido => ({
    id: row.id,
    socioId: row.socio_id,
    tipoPedido: row.tipo_pedido,
    origen: row.origen,
    fechaCreacion: row.created_at,
    estado: row.estado,
    items: row.items, // JSONB auto-parsed
    observaciones: row.observaciones,
    direccionEntrega: row.direccion_entrega,
    localidad: row.localidad,
    ubicacion_gps: row.ubicacion_gps,
    fechaRetiroPreferida: row.fecha_retiro_preferida,
    franjaHoraria: row.franja_horaria,
    entrega_estimada: row.entrega_estimada,
    archivado: row.archivado,
    total: row.total !== undefined && row.total !== null ? Number(row.total) : undefined,
    socio: row.socio ? mapSocioFromDB(row.socio) : undefined,
    created_by_user_id: row.created_by_user_id,
    idempotency_key: row.idempotency_key,
    updated_at: row.updated_at,
    fecha_entrega_efectiva: row.fecha_entrega_efectiva ?? null,
    regularizado_fisicamente: Boolean(row.regularizado_fisicamente),
    regularizado_at: row.regularizado_at ?? null,
    monthlyQuota: row.monthlyQuota ?? null
} as any);

const pendingPaymentCommands = new Map<string, { commandId: string; expiresAt: number }>();

const isTransientNetworkError = (err: unknown): boolean => {
    const msg = String((err as any)?.message || err || '').toLowerCase();
    return msg.includes('network')
        || msg.includes('fetch')
        || msg.includes('timeout')
        || msg.includes('timed out')
        || msg.includes('econnreset')
        || msg.includes('failed to fetch')
        || msg.includes('502')
        || msg.includes('503')
        || msg.includes('504');
};

export const StoreService = {
    getProductos: async (includeInactive = false): Promise<Producto[]> => {
        if (!supabase) return [];

        // 1. Fetch Products
        let query = supabase.from('products').select('*').order('created_at', { ascending: false });
        if (!includeInactive) {
            query = query.eq('activo', true);
        }
        const { data: productsData, error: prodError } = await query;
        if (prodError) {
            console.error('Error fetching products:', prodError);
            return [];
        }

        // 2. Fetch Pending/Preparing orders to calculate "Committed Stock"
        // We only care about orders that are NOT yet delivered, picked up, or cancelled.
        const { data: pendingOrders, error: orderError } = await supabase
            .from('pedidos')
            .select('items')
            .not('estado', 'in', '("entregado","retirado","cancelado")');

        if (orderError) {
            console.error('Error fetching pending orders for stock calc:', orderError);
            // Fallback to raw stock if orders fetch fails
            return (productsData || []).map(mapProductFromDB);
        }

        // 3. Aggregate committed stock per product
        const committedStockMap: Record<string, number> = {};
        pendingOrders?.forEach((order: any) => {
            const items = order.items as any[];
            if (Array.isArray(items)) {
                items.forEach(item => {
                    const id = item.productoId;
                    const qty = item.cantidad || 0;
                    committedStockMap[id] = (committedStockMap[id] || 0) + qty;
                });
            }
        });

        // 4. Map
        return (productsData || []).map(row => {
            const product = mapProductFromDB(row);
            const committed = committedStockMap[product.id] || 0;
            product.stockReal = row.stock_disponible + committed; // Physical stock in warehouse
            product.stockReservado = committed; // Reserved stock
            product.stockDisponible = row.stock_disponible; // Net available stock (trigger already deducted active ones)
            return product;
        });
    },

    getVariedadesWithStockInfo: async (): Promise<ProductoWithStockInfo[]> => {
        if (!supabase) return [];

        // 1. Fetch Products
        const { data: productsData, error: prodError } = await supabase
            .from('products')
            .select('*')
            .order('nombre', { ascending: true });

        if (prodError) {
            console.error('Error fetching products for stock info:', prodError);
            throw prodError;
        }

        // 2. Fetch all orders with state 'pendiente' or 'en_preparacion'
        const { data: activeOrders, error: orderError } = await supabase
            .from('pedidos')
            .select('items')
            .in('estado', ['pendiente', 'en_preparacion']);

        if (orderError) {
            console.error('Error fetching active orders for stock info:', orderError);
            throw orderError;
        }

        // 3. Aggregate reserved stock and count of orders
        const reservedStockMap: Record<string, number> = {};
        const countMap: Record<string, number> = {};

        activeOrders?.forEach((order: any) => {
            const items = order.items as any[];
            if (Array.isArray(items)) {
                items.forEach(item => {
                    const id = item.productoId;
                    const qty = parseInt(item.cantidad) || 0;
                    if (id) {
                        reservedStockMap[id] = (reservedStockMap[id] || 0) + qty;
                        countMap[id] = (countMap[id] || 0) + 1;
                    }
                });
            }
        });

        // 4. Map to ProductoWithStockInfo
        return (productsData || []).map(row => {
            const prod = mapProductFromDB(row);
            const stock_reservado = reservedStockMap[prod.id] || 0;
            const stock_disponible = row.stock_disponible || 0;
            const stock_fisico = stock_disponible + stock_reservado;
            const pedidos_reservados_count = countMap[prod.id] || 0;

            return {
                ...prod,
                stock_disponible,
                stock_reservado,
                stock_fisico,
                pedidos_reservados_count
            };
        });
    },

    getProductById: async (id: string): Promise<Producto | undefined> => {
        const { data, error } = await supabase
            .from('products')
            .select('*')
            .eq('id', id)
            .single();

        if (error || !data) return undefined;
        return mapProductFromDB(data);
    },

    // ... Pedido methods ...



    // ... Pedido methods ...

    createPedido: async (
        socioId: string,
        items: OrderItem[],
        tipo: OrderType,
        details: Partial<Pedido> & { slotId?: string }
    ): Promise<Pedido> => {
        if (!supabase) throw new Error("Supabase client not initialized");

        console.log("Creating Pedido Payload:", { socioId, items, tipo, details });

        // 1. Check Slot (if required)
        if (details.slotId) {
            const { data: slotCheck, error: slotError } = await supabase
                .from('pickup_slots')
                .select('id')
                .eq('id', details.slotId)
                .maybeSingle();

            if (slotError || !slotCheck) {
                console.error("DEBUG: Slot ID Invalid or Not Found:", details.slotId);
            }
        }

        // 2. Resolve authenticated user ID (Strictly required by DB trigger tr_order_operator_guard)
        const sessionRes = await supabase.auth.getSession();
        const sessionUserId = sessionRes.data.session?.user?.id;

        if (!sessionUserId) {
            throw new Error("No hay una sesión activa de usuario para autorizar la creación del pedido.");
        }

        // Prevent client spoofing: created_by_user_id must match authenticated session
        const currentAuthUserId = sessionUserId;

        // 3. Generate or preserve idempotency key to prevent double submissions
        const idempotencyKey = details.idempotency_key || (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : undefined);

        // 4. Authoritative aporte calculation from DB catalog + global_configs (consistent with checkout & preserves historical orders)
        let authoritativeItems = items;
        let authoritativeTotal: number | undefined = undefined;
        const productIds = Array.from(new Set(items.map(i => i.productoId).filter(Boolean)));
        const { data: dbProds, error: prodLookupErr } = productIds.length > 0
            ? await supabase.from('products').select('id, nombre, tipo, peso_gramos, aporte_unidad, precio').in('id', productIds)
            : { data: [] as any[], error: null };

        if (prodLookupErr) {
            throw new Error('No se pudo verificar la configuración de aportes de los productos.');
        }

        const prodMap = new Map((dbProds || []).map((p: any) => [p.id, p]));
        authoritativeItems = items.map(item => {
            const dbProd = prodMap.get(item.productoId);
            if (!dbProd) {
                throw new Error(`Producto no encontrado en el catálogo (${item.productoNombre || item.productoId}).`);
            }
            const unitAporte = getUnitAporte(dbProd);
            return {
                ...item,
                productoNombre: dbProd.nombre,
                tipo: dbProd.tipo,
                peso_gramos: dbProd.peso_gramos,
                aporte_unidad: dbProd.aporte_unidad,
                precioUnitario: unitAporte,
            };
        });
        const summary = calculateCartSummary(
            authoritativeItems.map(i => ({ ...i, producto: prodMap.get(i.productoId) || null }))
        );
        authoritativeTotal = summary.aporteTotal;

        const dbRow: any = {
            socio_id: socioId,
            items: authoritativeItems,
            tipo_pedido: tipo,
            origen: details.origen || 'app',
            estado: 'pendiente', // tr_order_operator_guard strictly requires initial status 'pendiente' on INSERT
            observaciones: details.observaciones,
            direccion_entrega: details.direccionEntrega,
            localidad: details.localidad,
            ubicacion_gps: details.ubicacion_gps,
            fecha_retiro_preferida: details.fechaRetiroPreferida,
            franja_horaria: details.franjaHoraria,
            entrega_estimada: details.entrega_estimada,
            slot_id: details.slotId,
            total: authoritativeTotal,
            created_by_user_id: currentAuthUserId,
            idempotency_key: idempotencyKey,
            motivo_admin: (details as any).motivo_admin
        };

        console.log("Sending to Supabase 'pedidos':", dbRow);

        const { data, error } = await supabase
            .from('pedidos')
            .insert(dbRow)
            .select()
            .single();

        if (error) {
            // Check if this is an idempotent retry of an order that was already created
            if (error.code === '23505' && idempotencyKey) {
                console.warn("Idempotency collision detected (23505). Recovering existing order for key:", idempotencyKey);
                const { data: existing, error: fetchExistingErr } = await supabase
                    .from('pedidos')
                    .select('*')
                    .eq('idempotency_key', idempotencyKey)
                    .maybeSingle();

                if (!fetchExistingErr && existing) {
                    console.log("Idempotent retry successfully recovered existing order:", existing.id);
                    return mapPedidoFromDB(existing);
                }
            }

            console.error("StoreService: Create Order Failed", error);
            console.error("Full Error Details:", JSON.stringify(error, null, 2));
            const rawMsg = String(error?.message || '');
            if (rawMsg.includes('SOCIO_BLOQUEADO')) {
                throw new Error('SOCIO_BLOQUEADO: El socio posee bloqueo preventivo o suspensión vigente.');
            }
            if (rawMsg.includes('REPROCANN_VENCIDO')) {
                throw new Error('REPROCANN_VENCIDO: El certificado REPROCANN del socio está vencido o sin fecha válida.');
            }
            if (rawMsg.includes('REPROCANN_SIN_VERIFICAR')) {
                throw new Error('REPROCANN_SIN_VERIFICAR: El certificado REPROCANN del socio aún no fue verificado.');
            }
            if (rawMsg.includes('REQUIERE_REVISION_DOCUMENTAL')) {
                throw new Error(`REQUIERE_REVISION_DOCUMENTAL: ${rawMsg}`);
            }
            if (rawMsg.includes('MONTHLY_LIMIT_EXCEEDED')) {
                const errObj: any = new Error(rawMsg);
                errObj.code = 'MONTHLY_LIMIT_EXCEEDED';
                const parsed = parseMonthlyLimitExceededMessage(rawMsg);
                if (parsed) {
                    errObj.limitDetails = parsed;
                }
                throw errObj;
            }
            if (rawMsg.includes('DELIVERY_DISABLED_OR_ADDRESS_MISSING')) {
                throw new Error('DELIVERY_DISABLED_OR_ADDRESS_MISSING: El socio no tiene envíos habilitados o falta dirección/localidad.');
            }
            throw error;
        }

        // If an administrative order requested an immediate confirmed status, update after insert and NEVER swallow errors
        if (details.estado && details.estado !== 'pendiente') {
            const { data: updated, error: updateErr } = await supabase
                .from('pedidos')
                .update({ estado: details.estado })
                .eq('id', data.id)
                .select()
                .single();

            if (updateErr || !updated) {
                console.error("StoreService: Failed post-insert status update", updateErr);
                throw new Error(updateErr?.message || `No se pudo actualizar el estado del pedido a '${details.estado}'.`);
            }
            return mapPedidoFromDB(updated);
        }

        return mapPedidoFromDB(data);
    },

    createAdminPedidoTransactional: async (
        socioId: string,
        items: OrderItem[],
        tipo: OrderType,
        details: {
            motivo: string;
            idempotencyKey: string;
            direccionEntrega?: string;
            localidad?: string;
            observaciones?: string;
            fechaRetiroPreferida?: string;
            franjaHoraria?: string;
            slotId?: string;
        }
    ): Promise<{ pedido: Pedido; deduplicated: boolean }> => {
        if (!supabase) throw new Error("Supabase client not initialized");

        const { data, error } = await supabase.rpc('crear_pedido_administrativo_transaccional', {
            p_socio_id: socioId,
            p_items: items,
            p_tipo_pedido: tipo,
            p_motivo: details.motivo,
            p_idempotency_key: details.idempotencyKey,
            p_direccion_entrega: tipo === 'delivery' ? (details.direccionEntrega || null) : null,
            p_localidad: tipo === 'delivery' ? (details.localidad || null) : null,
            p_observaciones: details.observaciones || null,
            p_fecha_retiro: tipo === 'retiro_sede' ? (details.fechaRetiroPreferida || null) : null,
            p_franja_horaria: tipo === 'retiro_sede' ? (details.franjaHoraria || null) : null,
            p_slot_id: tipo === 'retiro_sede' ? (details.slotId || null) : null,
            p_es_sobreturno: false
        });

        if (error) {
            console.error("StoreService: createAdminPedidoTransactional failed", error);
            throw new Error(error.message || "No se pudo registrar la dispensa administrativa.");
        }

        if (!data || data.success !== true || !data.pedido) {
            throw new Error(data?.error || "La operación transaccional de dispensa no finalizó correctamente.");
        }

        return {
            pedido: mapPedidoFromDB(data.pedido),
            deduplicated: Boolean(data.deduplicated)
        };
    },

    getPedidosBySocio: async (socioId: string): Promise<Pedido[]> => {
        if (!supabase) return [];

        const { data, error } = await supabase
            .from('pedidos')
            .select('*')
            .eq('socio_id', socioId)
            .order('created_at', { ascending: false });

        if (error) {
            console.error("StoreService: Get Pedidos Failed", error.message || error);
            return [];
        }

        return (data || []).map(mapPedidoFromDB);
    },

    getPagosBySocio: async (socioId: string): Promise<Pago[]> => {
        if (!supabase) return [];

        const { data, error } = await supabase
            .from('pagos')
            .select('*')
            .eq('socio_id', socioId)
            .order('fecha', { ascending: false });

        if (error) {
            console.error("StoreService: Get Pagos Failed", error.message || error);
            return [];
        }

        return (data || []).map(mapPagoFromDB);
    },

    getAllPagos: async (): Promise<Pago[]> => {
        if (!supabase) return [];

        const { data, error } = await supabase
            .from('pagos')
            .select('*')
            .order('fecha', { ascending: false });

        if (error) {
            console.error("StoreService: Get All Pagos Failed", error.message || error);
            return [];
        }

        return (data || []).map(mapPagoFromDB);
    },

    createPago: async (pago: Omit<Pago, 'id'>, actorId: string): Promise<Pago> => {
        if (!supabase) throw new Error("Supabase client not initialized");

        const sessionRes = await supabase.auth.getSession();
        const sessionUserId = sessionRes.data.session?.user?.id;
        if (!sessionUserId) {
            throw new Error("No hay una sesión activa de usuario para registrar el aporte.");
        }
        if (!actorId || actorId !== sessionUserId) {
            throw new Error("La identidad del operador no coincide con la sesión autenticada.");
        }

        const dbRow: any = {
            socio_id: pago.socioId,
            fecha: pago.fecha,
            concepto: pago.concepto,
            monto: pago.monto,
            medio_de_pago: pago.medioDePago,
            created_by: sessionUserId
        };

        if (pago.pedidoId) dbRow.pedido_id = pago.pedidoId;
        if (pago.referencia) dbRow.referencia = pago.referencia;

        const { data, error } = await supabase
            .from('pagos')
            .insert(dbRow)
            .select()
            .single();

        if (error) {
            console.error("StoreService: Create Pago Failed", error);
            throw error;
        }

        await StoreService.createAuditLog(sessionUserId, 'CREATE', 'PAYMENT', data.id, dbRow);

        return mapPagoFromDB(data);
    },

    getPedidosPaginated: async (options: PedidosFilterOptions = {}): Promise<PaginatedPedidosResult> => {
        try {
            const session = (await supabase?.auth.getSession())?.data?.session;
            const headers: Record<string, string> = {
                'Cache-Control': 'no-cache'
            };
            if (session?.access_token) {
                headers['Authorization'] = `Bearer ${session.access_token}`;
            }

            const params = new URLSearchParams();
            if (options.page) params.set('page', String(options.page));
            if (options.limit) params.set('limit', String(options.limit));
            if (options.status) params.set('status', options.status);
            if (options.origen) params.set('origen', options.origen);
            if (options.tipoPedido) params.set('tipoPedido', options.tipoPedido);
            if (options.desde) params.set('desde', options.desde);
            if (options.hasta) params.set('hasta', options.hasta);
            if (options.search) params.set('search', options.search);
            if (options.sortBy) params.set('sortBy', options.sortBy);
            if (options.sortDir) params.set('sortDir', options.sortDir);
            if (options.includeArchived) params.set('includeArchived', 'true');

            const url = `/api/admin/pedidos?${params.toString()}`;
            const res = await fetch(url, { headers, cache: 'no-store' });

            if (!res.ok) {
                const errJson = await res.json().catch(() => null);
                const errMsg = errJson?.error || `Error HTTP ${res.status} al consultar pedidos`;
                throw new Error(errMsg);
            }

            const data = await res.json();
            const rawPedidos = Array.isArray(data) ? data : (data.pedidos || []);
            const mappedPedidos = rawPedidos.map(mapPedidoFromDB);

            return {
                pedidos: mappedPedidos,
                pagination: data.pagination || {
                    page: options.page || 1,
                    limit: options.limit || mappedPedidos.length || 15,
                    totalCount: mappedPedidos.length,
                    totalPages: 1,
                    hasMore: false
                },
                counts: data.counts || {
                    all: mappedPedidos.length,
                    active: 0,
                    en_preparacion: 0,
                    finalized: mappedPedidos.length,
                    archived: 0
                }
            };
        } catch (e: any) {
            console.error("StoreService: getPedidosPaginated failed", e);
            throw e;
        }
    },

    setOrderArchived: async (orderId: string, archivado: boolean, motivo?: string): Promise<boolean> => {
        try {
            const session = (await supabase?.auth.getSession())?.data?.session;
            const headers: Record<string, string> = {
                'Content-Type': 'application/json'
            };
            if (session?.access_token) {
                headers['Authorization'] = `Bearer ${session.access_token}`;
            }

            const res = await fetch('/api/admin/pedidos', {
                method: 'PATCH',
                headers,
                body: JSON.stringify({ orderId, archivado, motivo })
            });

            if (!res.ok) {
                const errJson = await res.json().catch(() => null);
                throw new Error(errJson?.error || `Error HTTP ${res.status} al cambiar estado de archivado`);
            }

            return true;
        } catch (e: any) {
            console.error("StoreService: setOrderArchived Failed", e);
            throw e;
        }
    },

    getAllPedidos: async (includeArchived = false): Promise<Pedido[]> => {
        try {
            const paginated = await StoreService.getPedidosPaginated({
                status: 'all',
                limit: 1000,
                includeArchived
            });
            return paginated.pedidos;
        } catch (err) {
            console.warn("StoreService: Fallback a consulta directa en getAllPedidos", err);
            if (!supabase) return [];

            let query = supabase
                .from('pedidos')
                .select('*')
                .order('created_at', { ascending: false });

            if (!includeArchived) {
                query = query.or('archivado.is.null,archivado.eq.false');
            }

            const { data, error } = await query;

            if (error) {
                console.error("StoreService: GetAllPedidos Failed", error);
                return [];
            }

            return (data || []).map(mapPedidoFromDB);
        }
    },

    getPedidoById: async (orderId: string): Promise<Pedido | null> => {
        if (!supabase) return null;
        const { data, error } = await supabase
            .from('pedidos')
            .select('*, socio:socios(*)')
            .eq('id', orderId)
            .maybeSingle();
        if (error || !data) return null;
        return mapPedidoFromDB(data);
    },

    checkOrderBeforeDeliveryModal: async (
        orderId: string,
        knownStatus?: string
    ): Promise<
        | { ok: false; reason: string; freshOrder?: Pedido }
        | { ok: true; statusChanged: boolean; message?: string; freshOrder: Pedido }
    > => {
        const freshOrder = await StoreService.getPedidoById(orderId);
        if (!freshOrder) {
            return { ok: false, reason: 'El pedido ya no existe o fue eliminado.' };
        }
        if (TERMINAL_ORDER_STATUSES.has(String(freshOrder.estado || '').toLowerCase())) {
            return {
                ok: false,
                reason: translateOrderStateError(undefined, freshOrder.estado),
                freshOrder,
            };
        }
        if (knownStatus && freshOrder.estado !== knownStatus) {
            return {
                ok: true,
                statusChanged: true,
                message: ORDER_STALE_STATE_MSG,
                freshOrder,
            };
        }
        return { ok: true, statusChanged: false, freshOrder };
    },

    confirmOrderAndPayments: async (
        orderId: string,
        targetStatus: string,
        payments: Array<{ amount: number, method: string, reference?: string, concepto: string }>,
        isDonation: boolean,
        donationReason?: string,
        actorId?: string,
        commandId?: string
    ): Promise<void> => {
        if (!supabase) throw new Error("Supabase client not initialized");

        // Pre-check de estado actualizado para evitar enviar pagos sobre un pedido ya cancelado/entregado
        const { data: preCheckRow } = await supabase
            .from('pedidos')
            .select('id, estado')
            .eq('id', orderId)
            .maybeSingle();
        if (preCheckRow && TERMINAL_ORDER_STATUSES.has(String(preCheckRow.estado || '').toLowerCase())) {
            throw createOrderStateConflictError(translateOrderStateError(undefined, preCheckRow.estado));
        }

        const formattedPayments = isDonation ? [
            {
                monto: 0,
                medio_de_pago: 'efectivo',
                concepto: `Aporte institucional bonificado: ${donationReason}`
            }
        ] : payments.map(p => {
            let conceptoStr = 'Aporte social de sostenimiento de cultivo solidario - No Cancelatorio de precio de venta';
            if (p.concepto === 'cuota_social') conceptoStr = 'Cuota social';
            else if (p.concepto === 'donacion') conceptoStr = 'Donación extraordinaria';
            else if (p.concepto === 'otro') conceptoStr = 'Otro aporte';

            return {
                monto: p.amount,
                medio_de_pago: p.method,
                concepto: conceptoStr,
                referencia: p.reference
            };
        });

        const attemptKey = JSON.stringify({
            orderId,
            targetStatus,
            payments: formattedPayments,
            actorId: actorId || null
        });
        const now = Date.now();
        const cached = pendingPaymentCommands.get(attemptKey);
        const resolvedCommandId = commandId
            || (cached && cached.expiresAt > now ? cached.commandId : null)
            || (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
                ? crypto.randomUUID()
                : `${now}-0000-4000-8000-000000000000`);

        if (!commandId) {
            pendingPaymentCommands.set(attemptKey, { commandId: resolvedCommandId, expiresAt: now + 5 * 60 * 1000 });
        }

        const executeRpc = () => supabase.rpc('confirm_order_payment_command', {
            p_command_id: resolvedCommandId,
            p_order_id: orderId,
            p_target_status: targetStatus,
            p_payments: formattedPayments,
            p_actor_id: actorId || null
        });

        let rpcResult: { data: any; error: any };
        try {
            rpcResult = await executeRpc();
            if (rpcResult.error && isTransientNetworkError(rpcResult.error)) {
                rpcResult = await executeRpc();
            }
        } catch (err) {
            if (isTransientNetworkError(err)) {
                rpcResult = await executeRpc();
            } else {
                pendingPaymentCommands.delete(attemptKey);
                throw err;
            }
        }

        const { data, error } = rpcResult;

        if (error) {
            if (!isTransientNetworkError(error)) {
                pendingPaymentCommands.delete(attemptKey);
            }
            console.error("StoreService: confirmOrderAndPayments failed", error);
            if (/PAYMENT_ORDER_ALREADY_FINALIZED|ORDER_ALREADY_FINALIZED|INVALID_STATE_TRANSITION/i.test(error.message || '')) {
                const { data: freshRow } = await supabase
                    .from('pedidos')
                    .select('estado')
                    .eq('id', orderId)
                    .maybeSingle();
                throw createOrderStateConflictError(translateOrderStateError(error.message, freshRow?.estado));
            }
            if (/MONTHLY_LIMIT_EXCEEDED/i.test(error.message || '')) {
                const errObj: any = new Error(error.message);
                errObj.code = 'MONTHLY_LIMIT_EXCEEDED';
                const parsed = parseMonthlyLimitExceededMessage(error.message);
                if (parsed) {
                    errObj.limitDetails = parsed;
                }
                throw errObj;
            }
            throw new Error(error.message || "Error al procesar el pago y confirmar pedido.");
        }

        if (data && data.success === false) {
            pendingPaymentCommands.delete(attemptKey);
            if (/MONTHLY_LIMIT_EXCEEDED/i.test(data.error || '')) {
                const errObj: any = new Error(data.error);
                errObj.code = 'MONTHLY_LIMIT_EXCEEDED';
                const parsed = parseMonthlyLimitExceededMessage(data.error);
                if (parsed) {
                    errObj.limitDetails = parsed;
                }
                throw errObj;
            }
            throw new Error(data.error || "Error al procesar el pago.");
        }

        pendingPaymentCommands.delete(attemptKey);
    },

    updatePedidoStatus: async (pedidoId: string, status: Pedido['estado']): Promise<void> => {
        if (!supabase) return;

        // 1. Verificar estado actual del pedido para prevenir modificaciones sobre estados terminales
        const { data: currentOrder, error: checkErr } = await supabase
            .from('pedidos')
            .select('id, estado, tipo_pedido, items')
            .eq('id', pedidoId)
            .single();

        if (checkErr || !currentOrder) {
            throw new Error("No se pudo cargar la información del pedido para actualizar su estado.");
        }

        const TERMINAL_STATES: Pedido['estado'][] = ['cancelado', 'entregado', 'retirado'];
        if (TERMINAL_STATES.includes(currentOrder.estado)) {
            throw new Error(`Operación inválida: El pedido se encuentra en estado terminal '${currentOrder.estado}' y no admite cambios de estado.`);
        }

        if (currentOrder.estado === status) {
            return; // Ya se encuentra en el estado deseado
        }

        // Validation for legal transport limits (Resolution 800/2021)
        if (status === 'entregado' || status === 'retirado') {
            const items = currentOrder.items as any[];
            if (Array.isArray(items) && items.length > 0) {
                const productIds = items.map(i => i.productoId || i.producto_id);
                const { data: products, error: prodError } = await supabase
                    .from('products')
                    .select('id, tipo, nombre, peso_gramos')
                    .in('id', productIds);

                if (prodError || !products) {
                    throw new Error("No se pudo cargar la información de los productos para validación legal.");
                }

                let totalFlores = 0;
                let totalGoteros = 0;

                items.forEach(item => {
                    const pid = item.productoId || item.producto_id;
                    const product = products.find(p => p.id === pid);
                    if (product) {
                        if (product.tipo === 'flor') {
                            const pesoUnitario = product.peso_gramos || 1;
                            totalFlores += item.cantidad * pesoUnitario;
                        } else if (product.tipo === 'gotero') {
                            totalGoteros += item.cantidad;
                        }
                    }
                });

                if (totalFlores > 40) {
                    throw new Error(`Límite legal de transporte excedido. El pedido contiene ${totalFlores}g de flores secas (máximo permitido por remito: 40g). Por favor, divida la entrega en remitos independientes.`);
                }

                if (totalGoteros > 6) {
                    throw new Error(`Límite de transporte excedido. El pedido contiene ${totalGoteros} goteros (máximo permitido por remito: 6 unidades). Por favor, divida la entrega en remitos independientes.`);
                }
            }
        }

        const resolvedCommandId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : null;

        if ((status === 'entregado' || status === 'retirado') && typeof window !== 'undefined') {
            const { data: { session } } = await supabase.auth.getSession();
            const headers: Record<string, string> = { 'Content-Type': 'application/json' };
            if (session?.access_token) headers['Authorization'] = `Bearer ${session.access_token}`;
            const res = await fetch(`/api/admin/pedidos/${pedidoId}/deliver`, {
                method: 'POST',
                headers,
                credentials: 'include',
                body: JSON.stringify({ target_status: status, command_id: resolvedCommandId })
            });
            if (!res.ok) {
                const err = await res.json().catch(() => ({ error: 'Error al confirmar entrega' }));
                const thrown: any = new Error(err.error || 'Error al confirmar entrega');
                if (err.code) thrown.code = err.code;
                if (err.limitDetails) thrown.limitDetails = err.limitDetails;
                throw thrown;
            }
            return;
        }

        const { data, error } = await supabase.rpc('transition_order_status_transaccional', {
            p_pedido_id: pedidoId,
            p_target_status: status,
            p_motivo: null,
            p_command_id: resolvedCommandId
        });

        if (error) {
            console.error("StoreService: transition_order_status_transaccional failed", error);
            throw new Error(error.message || "Error al actualizar el estado del pedido.");
        }

        if (data && data.success === false) {
            throw new Error(data.error || 'Error al actualizar el estado del pedido.');
        }
    },

    updatePedidoItems: async (pedidoId: string, items: OrderItem[]): Promise<{
        items: OrderItem[];
        total: number;
        previousTotal: number;
        pagosSum: number;
        saldoPendiente: number;
    }> => {
        if (!supabase) {
            throw new Error('Supabase no inicializado.');
        }

        const { data: { session } } = await supabase.auth.getSession();
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (session?.access_token) {
            headers['Authorization'] = `Bearer ${session.access_token}`;
        }

        const res = await fetch(`/api/admin/pedidos/${pedidoId}/items`, {
            method: 'PATCH',
            headers,
            credentials: 'include',
            body: JSON.stringify({ items }),
        });

        const payload = await res.json().catch(() => ({}));
        if (!res.ok) {
            throw new Error(payload?.error || 'Error al actualizar los ítems del pedido.');
        }

        return {
            items: payload.items || items,
            total: Number(payload.newTotal ?? 0),
            previousTotal: Number(payload.previousTotal ?? 0),
            pagosSum: Number(payload.pagosSum ?? 0),
            saldoPendiente: Number(payload.saldoPendiente ?? 0),
        };
    },

    updatePedidoDelivery: async (pedidoId: string, deliveryInfo: { entrega_estimada?: string }): Promise<void> => {
        if (!supabase) return;

        const { data: currentOrder, error: checkErr } = await supabase
            .from('pedidos')
            .select('estado')
            .eq('id', pedidoId)
            .single();

        if (checkErr || !currentOrder) {
            throw new Error("No se pudo cargar la información del pedido.");
        }

        const TERMINAL_STATES: Pedido['estado'][] = ['cancelado', 'entregado', 'retirado'];
        if (TERMINAL_STATES.includes(currentOrder.estado)) {
            throw new Error(`Operación inválida: No se puede modificar la entrega de un pedido en estado terminal '${currentOrder.estado}'.`);
        }

        const { error } = await supabase
            .from('pedidos')
            .update(deliveryInfo)
            .eq('id', pedidoId);

        if (error) throw error;
    },

    cancelOrderSocio: async (pedidoId: string, socioId: string): Promise<void> => {
        if (!supabase) return;

        // 1. Check if allowed (Must be own order and 'pendiente' or 'confirmado')
        const { data: order, error: fetchError } = await supabase
            .from('pedidos')
            .select('estado, socio_id')
            .eq('id', pedidoId)
            .single();

        if (fetchError || !order) throw new Error("Pedido no encontrado");
        if (order.socio_id !== socioId) throw new Error("No autorizado");
        if (order.estado !== 'pendiente' && order.estado !== 'confirmado') {
            throw new Error("Solo se pueden cancelar pedidos pendientes o confirmados");
        }

        // 2. Transactional RPC (bypasses direct UPDATE RLS safely with ownership + state checks)
        const { data, error } = await supabase.rpc('cancelar_pedido_socio_transaccional', {
            p_pedido_id: pedidoId,
            p_motivo: 'Cancelado por el socio'
        });

        if (error) throw new Error(error.message || "Error al cancelar el pedido.");
        if (data && data.success === false) {
            throw new Error(data.error || "Error al cancelar el pedido.");
        }
    },

    archiveFinishedOrders: async (motivo = 'Archivado masivo de pedidos finalizados', actorId?: string): Promise<number> => {
        if (!supabase) return 0;

        // Archive: Entregado, Retirado, Cancelado
        const statusesToArchive = ['entregado', 'retirado', 'cancelado'];

        console.log("StoreService: Attempting to archive orders with status:", statusesToArchive);

        const { data, error } = await supabase
            .from('pedidos')
            .update({ archivado: true })
            .in('estado', statusesToArchive)
            .or('archivado.is.null,archivado.eq.false')
            .select('id');

        if (error) {
            console.error("StoreService: Archive Failed", error);
            throw error;
        }

        const count = data?.length || 0;
        console.log(`StoreService: Archived ${count} orders.`);

        if (count > 0 && actorId) {
            try {
                await StoreService.createAuditLog(actorId, 'UPDATE', 'ORDERS_MASS_ARCHIVE', 'pedidos', {
                    motivo,
                    archivedCount: count,
                    statuses: statusesToArchive
                });
            } catch (auditErr) {
                console.warn('Aviso: no se pudo registrar audit log de archivado masivo:', auditErr);
            }
        }

        return count;
    },

    addProduct: async (producto: Omit<Producto, 'id'>, actorId: string): Promise<Producto> => {
        const dbRow = {
            nombre: producto.nombre,
            tipo: producto.tipo,
            descripcion: producto.descripcion,
            categoria: producto.categoria,
            stock_disponible: producto.stockDisponible,
            activo: producto.activo !== undefined ? producto.activo : true,
            imagen: producto.imagen,
            peso_gramos: isOilProduct(producto.tipo) ? (producto.peso_gramos ?? 0) : (producto.peso_gramos || 10),
            aporte_unidad: producto.aporte_unidad ?? null
        };

        const { data, error } = await supabase
            .from('products')
            .insert(dbRow)
            .select()
            .single();

        if (error) throw error;

        await StoreService.createAuditLog(actorId, 'CREATE', 'PRODUCT', data.id, dbRow);

        return mapProductFromDB(data);
    },

    updateProduct: async (id: string, updates: Partial<Producto> & { last_audit_note?: string }, actorId: string): Promise<void> => {
        const dbUpdates: any = {};
        if (updates.nombre !== undefined) dbUpdates.nombre = updates.nombre;
        if (updates.tipo !== undefined) dbUpdates.tipo = updates.tipo;
        if (updates.descripcion !== undefined) dbUpdates.descripcion = updates.descripcion;
        if (updates.categoria !== undefined) dbUpdates.categoria = updates.categoria;
        if (updates.stockDisponible !== undefined) dbUpdates.stock_disponible = updates.stockDisponible;
        if (updates.activo !== undefined) dbUpdates.activo = updates.activo;
        if (updates.imagen !== undefined) dbUpdates.imagen = updates.imagen;
        if (updates.peso_gramos !== undefined) dbUpdates.peso_gramos = updates.peso_gramos;
        if (updates.aporte_unidad !== undefined) dbUpdates.aporte_unidad = updates.aporte_unidad;
        if (updates.last_audit_note !== undefined) dbUpdates.last_audit_note = updates.last_audit_note;

        // Clear last_audit_order_id on manual updates to prevent carrying over previous order associations
        dbUpdates.last_audit_order_id = null;

        const { error } = await supabase
            .from('products')
            .update(dbUpdates)
            .eq('id', id);

        if (error) throw error;
    },

    deleteProduct: async (id: string, actorId: string): Promise<void> => {
        const { error } = await supabase.from('products').delete().eq('id', id);
        if (error) throw error;
    },

    createAuditLog: async (actorId: string, action: string, entityType: string, entityId: string, details: any) => {
        try {
            const { error } = await supabase.from('audit_logs').insert({
                user_id: actorId,
                action,
                entity_type: entityType,
                entity_id: entityId,
                details
            });
            if (error) throw error;
        } catch (e) {
            console.error('Failed to create audit log', e);
            // Don't block main flow if audit fails, but log it critical
        }
    },

    // --- SOCIOS: NOW USING SUPABASE ---

    getSocioDispensationEligibility: async (socioId: string): Promise<any> => {
        if (!supabase) throw new Error("Supabase client not initialized");
        const { data, error } = await supabase.rpc('get_socio_dispensation_eligibility', { p_socio_id: socioId });
        if (error) throw new Error(error.message || 'No se pudo consultar la habilitación del socio.');
        return data;
    },

    registerLegacyDocumentRecognition: async (params: {
        commandId: string;
        socioId: string;
        requisito: 'admision_institucional' | 'consentimiento' | 'declaracion_jurada' | 'contrato';
        referenciaFisica: string;
        observaciones?: string;
    }): Promise<any> => {
        if (!supabase) throw new Error("Supabase client not initialized");
        const { data, error } = await supabase.rpc('register_legacy_document_recognition_command', {
            p_command_id: params.commandId,
            p_socio_id: params.socioId,
            p_requisito: params.requisito,
            p_referencia_fisica: params.referenciaFisica,
            p_observaciones: params.observaciones || null
        });
        if (error) throw new Error(error.message || 'No se pudo registrar el reconocimiento documental físico.');
        return data;
    },

    grantDispensationException: async (params: {
        commandId: string;
        socioId: string;
        requisitoPendiente: 'admision_institucional' | 'consentimiento' | 'declaracion_jurada' | 'contrato';
        justificacion: string;
        evidenciaReferencia: string;
    }): Promise<any> => {
        if (!supabase) throw new Error("Supabase client not initialized");
        const { data, error } = await supabase.rpc('grant_dispensation_exception_command', {
            p_command_id: params.commandId,
            p_socio_id: params.socioId,
            p_requisito_pendiente: params.requisitoPendiente,
            p_justificacion: params.justificacion,
            p_evidencia_referencia: params.evidenciaReferencia
        });
        if (error) throw new Error(error.message || 'No se pudo autorizar la excepción administrativa.');
        return data;
    },

    registerReprocannExternalVerificationAck: async (params: {
        commandId: string;
        socioId: string;
        evidencia: string;
        estadoObservado?: string;
        pedidoId?: string;
    }): Promise<any> => {
        if (!supabase) throw new Error("Supabase client not initialized");
        const { data, error } = await supabase.rpc('register_reprocann_external_verification_ack_command', {
            p_command_id: params.commandId,
            p_socio_id: params.socioId,
            p_evidencia: params.evidencia,
            p_estado_observado: params.estadoObservado || 'no_cargado',
            p_pedido_id: params.pedidoId || null
        });
        if (error) throw new Error(error.message || 'No se pudo registrar la confirmación de verificación REPROCANN.');
        return data;
    },

    getAllSocios: async (role?: string): Promise<Socio[]> => {
        try {
            if (!supabase) throw new Error("Supabase client not initialized");
            const { data: { session } } = await supabase.auth.getSession();
            const headers: Record<string, string> = {};
            if (session?.access_token) {
                headers['Authorization'] = `Bearer ${session.access_token}`;
            }

            const url = role ? `/api/admin/socios?role=${role}` : '/api/admin/socios';
            const res = await fetch(url, { headers });
            if (!res.ok) throw new Error('Failed to fetch socios');
            const data = await res.json();
            return (data || []).map(mapSocioFromDB);
        } catch (e) {
            console.error('StoreService: API Fetch failed, falling back to Client (Restricted by RLS)', e);
            if (!supabase) return [];

            let query = supabase
                .from('socios_with_auth')
                .select('*')
                .order('created_at', { ascending: false });

            if (role) {
                query = query.eq('rol', role);
            }

            const { data, error } = await query;

            if (error) return [];
            return (data || []).map(mapSocioFromDB);
        }
    },

    getSocioById: async (id: string, token?: string): Promise<Socio | undefined> => {
        // Try API first (Admin & Socio access via authorized BFF)
        try {
            let authToken = token;
            if (!authToken && supabase) {
                try {
                    const { data } = await supabase.auth.getSession();
                    authToken = data.session?.access_token;
                } catch {
                    // Ignore fallback error
                }
            }
            const headers: Record<string, string> = {};
            if (authToken) headers['Authorization'] = `Bearer ${authToken}`;

            const res = await fetch(`/api/admin/socios/${id}`, { headers });
            if (res.ok) {
                const data = await res.json();
                const docs = Array.isArray(data.documentos) ? data.documentos : await StoreService.getDocumentosBySocio(data.id);
                return mapSocioFromDB({ ...data, documentos: docs });
            }
        } catch (e) {
            console.log("StoreService: API Fetch failed for detail", e);
        }

        if (!supabase) return undefined;

        // Fallback to Client (RLS restricted)
        const { data, error } = await supabase
            .from('socios')
            .select('*')
            .eq('id', id)
            .single();

        if (error || !data) {
            console.log('Socio not found in DB', id);
            return undefined;
        }

        // Fetch documents separately to be robust against schema cache errors
        const docs = await StoreService.getDocumentosBySocio(data.id);
        const mergedData = { ...data, documentos: docs };

        return mapSocioFromDB(mergedData);
    },

    getSocioByUserId: async (userId: string, token?: string): Promise<Socio | undefined> => {
        let authToken = token;
        if (!authToken && supabase) {
            try {
                const { data } = await supabase.auth.getSession();
                authToken = data.session?.access_token;
            } catch {
                // Ignore fallback error
            }
        }
        const data = await fetchLinkedProfile(userId, fetch, authToken);
        return data ? mapSocioFromDB(data) : undefined;
    },

    getSocios: async (): Promise<Socio[]> => {
        if (!supabase) return [];
        const { data, error } = await supabase
            .from('socios')
            .select('*')
            .eq('status', 'active')
            .order('apellido', { ascending: true });

        if (error) throw error;
        return (data || []).map(mapSocioFromDB);
    },


    getSocioByEmail: async (email: string): Promise<Socio | undefined> => {
        if (!supabase) return undefined;

        const { data, error } = await supabase
            .from('socios')
            .select('*')
            .eq('email', email)
            .single();

        if (error || !data) return undefined;
        return mapSocioFromDB(data);
    },

    createSocio: async (socio: Omit<Socio, 'id'>): Promise<Socio> => {
        // If in browser, use authenticated BFF endpoint
        if (typeof window !== 'undefined') {
            const { data: { session } } = await supabase.auth.getSession();
            const headers: Record<string, string> = { 'Content-Type': 'application/json' };
            if (session?.access_token) headers['Authorization'] = `Bearer ${session.access_token}`;

            const idempotencyKey = (socio as any).idempotencyKey || (socio as any).idempotency_key;
            if (idempotencyKey) {
                headers['Idempotency-Key'] = String(idempotencyKey).trim();
            }

            const payload = {
                nombre: socio.nombre,
                apellido: socio.apellido,
                dni: socio.dni,
                email: socio.email,
                telefono: socio.telefono,
                domicilio: socio.direccion,
                localidad: socio.localidad,
                fecha_nacimiento: socio.fechaNacimiento,
                envios_habilitados: socio.envios_habilitados !== undefined ? socio.envios_habilitados : true,
                rol: socio.rol || 'socio',
                status: socio.status || 'draft',
                reprocann_num_tramite: socio.reprocann?.numeroTramite,
                reprocann_fecha_alta: socio.reprocann?.fechaAlta,
                reprocann_fecha_vencimiento: socio.reprocann?.fechaVencimiento,
                reprocann_tipo: (socio.reprocann as any)?.tipo,
                medico_nombre: socio.medicoNombre,
                medico_matricula: socio.medicoMatricula,
                diagnostico: socio.diagnosticoPrincipal,
                fecha_ingreso_ong: socio.fechaIngresoOng,
                limite_mensual_modo: (socio as any).limite_mensual_modo,
                limite_mensual_gramos: (socio as any).limite_mensual_gramos,
                limite_mensual_motivo: (socio as any).limite_mensual_motivo,
                idempotency_key: idempotencyKey
            };

            let res: Response;
            try {
                res = await fetch('/api/admin/socios', {
                    method: 'POST',
                    headers,
                    credentials: 'include',
                    body: JSON.stringify(payload)
                });
            } catch (networkErr: any) {
                console.warn('Fallo de red en POST /api/admin/socios, verificando si el socio ya fue creado:', networkErr);
                // Si la conexión falló pero la petición pudo haber llegado al backend, verificar por DNI
                if (supabase && socio.dni) {
                    try {
                        const { data: existing } = await supabase
                            .from('socios')
                            .select('*')
                            .eq('dni', String(socio.dni).trim())
                            .maybeSingle();
                        if (existing) {
                            return mapSocioFromDB(existing);
                        }
                    } catch (checkErr) {
                        console.warn('No se pudo verificar existencia tras error de red:', checkErr);
                    }
                }
                throw new Error(`Error de conexión al registrar el socio (${networkErr.message || 'Failed to fetch'}). El borrador permanece a salvo.`);
            }

            if (!res.ok) {
                const err = await res.json().catch(() => ({ error: 'Error al crear socio' }));
                throw new Error(err.error || 'Error al crear socio');
            }

            const data = await res.json();
            return mapSocioFromDB(data);
        }

        if (!supabase) {
            console.warn('Supabase not configured, using mock');
            return { id: 'mock-id', ...socio } as Socio;
        }

        const dbRow: any = {
            nombre: socio.nombre,
            apellido: socio.apellido,
            dni: socio.dni,
            email: socio.email,
            telefono: socio.telefono,
            rol: socio.rol || 'socio',
            status: socio.status || 'draft'
        };

        if (socio.direccion) dbRow.domicilio = socio.direccion;
        if (socio.localidad) dbRow.localidad = socio.localidad;
        if (socio.fechaNacimiento) dbRow.fecha_nacimiento = socio.fechaNacimiento;
        if (socio.reprocann?.numeroTramite) dbRow.reprocann_num_tramite = socio.reprocann.numeroTramite;
        if (socio.reprocann?.fechaAlta) dbRow.reprocann_fecha_alta = socio.reprocann.fechaAlta;
        if (socio.reprocann?.fechaVencimiento) dbRow.reprocann_fecha_vencimiento = socio.reprocann.fechaVencimiento;
        if ((socio.reprocann as any)?.tipo) dbRow.reprocann_tipo = (socio.reprocann as any).tipo;
        if (socio.medicoNombre) dbRow.medico_nombre = socio.medicoNombre;
        if (socio.medicoMatricula) dbRow.medico_matricula = socio.medicoMatricula;
        if (socio.diagnosticoPrincipal) dbRow.diagnostico = socio.diagnosticoPrincipal;
        if (socio.fechaIngresoOng) dbRow.fecha_ingreso_ong = socio.fechaIngresoOng;

        const { data, error } = await supabase
            .from('socios')
            .insert(dbRow)
            .select()
            .single();

        if (error) {
            console.error('Error creating socio:', JSON.stringify(error, Object.getOwnPropertyNames(error)));
            throw error;
        }
        return mapSocioFromDB(data);
    },

    updateSocio: async (id: string, updates: Partial<Socio> & { expected_updated_at?: string }): Promise<Socio | void> => {
        // If in browser, use authenticated BFF endpoint
        if (typeof window !== 'undefined') {
            const { data: { session } } = await supabase.auth.getSession();
            const headers: Record<string, string> = { 'Content-Type': 'application/json' };
            if (session?.access_token) headers['Authorization'] = `Bearer ${session.access_token}`;

            const payload: Record<string, any> = {};
            if (updates.nombre !== undefined) payload.nombre = updates.nombre;
            if (updates.apellido !== undefined) payload.apellido = updates.apellido;
            if (updates.dni !== undefined) payload.dni = updates.dni;
            if (updates.telefono !== undefined) payload.telefono = updates.telefono;
            if (updates.email !== undefined) payload.email = updates.email;
            if (updates.localidad !== undefined) payload.localidad = updates.localidad;
            if (updates.direccion !== undefined) payload.domicilio = updates.direccion;
            if (updates.fechaNacimiento !== undefined) payload.fecha_nacimiento = updates.fechaNacimiento;
            if (updates.envios_habilitados !== undefined) payload.envios_habilitados = updates.envios_habilitados;
            if (updates.bloqueado !== undefined) payload.bloqueado = updates.bloqueado;
            if (updates.motivo_bloqueo !== undefined) payload.motivo_bloqueo = updates.motivo_bloqueo;
            if (updates.ordenLibro !== undefined) payload.orden_libro = Number.isNaN(updates.ordenLibro as any) ? null : updates.ordenLibro;
            if (updates.actaNumero !== undefined) payload.acta_numero = Number.isNaN(updates.actaNumero as any) ? null : updates.actaNumero;
            if (updates.fechaIngresoOng !== undefined) payload.fecha_ingreso_ong = updates.fechaIngresoOng;
            if (updates.rol !== undefined) payload.rol = updates.rol;
            if (updates.status !== undefined) payload.status = updates.status;
            if ((updates as any).limite_mensual_modo !== undefined) payload.limite_mensual_modo = (updates as any).limite_mensual_modo;
            if ((updates as any).limite_mensual_gramos !== undefined) payload.limite_mensual_gramos = (updates as any).limite_mensual_gramos;
            if ((updates as any).limite_mensual_motivo !== undefined) payload.limite_mensual_motivo = (updates as any).limite_mensual_motivo;
            if (updates.reprocann) {
                if (updates.reprocann.numeroTramite !== undefined) payload.reprocann_num_tramite = updates.reprocann.numeroTramite;
                if (updates.reprocann.fechaAlta !== undefined) payload.reprocann_fecha_alta = updates.reprocann.fechaAlta;
                if (updates.reprocann.fechaVencimiento !== undefined) payload.reprocann_fecha_vencimiento = updates.reprocann.fechaVencimiento;
                if (updates.reprocann.estado !== undefined) payload.reprocann_estado = updates.reprocann.estado;
                if ((updates.reprocann as any).tipo !== undefined) payload.reprocann_tipo = (updates.reprocann as any).tipo;
            }
            if (updates.medicoNombre !== undefined) payload.medico_nombre = updates.medicoNombre;
            if (updates.medicoMatricula !== undefined) payload.medico_matricula = updates.medicoMatricula;
            if (updates.diagnosticoPrincipal !== undefined) payload.diagnostico = updates.diagnosticoPrincipal;
            if (updates.expected_updated_at !== undefined) payload.expected_updated_at = updates.expected_updated_at;
            else if (updates.updated_at !== undefined) payload.expected_updated_at = updates.updated_at;

            const res = await fetch(`/api/admin/socios/${id}`, {
                method: 'PATCH',
                headers,
                credentials: 'include',
                body: JSON.stringify(payload)
            });

            if (!res.ok) {
                const err = await res.json().catch(() => ({ error: 'Error al actualizar socio' }));
                throw new Error(err.error || 'Error al actualizar socio');
            }
            const updatedRow = await res.json().catch(() => null);
            if (!updatedRow || !updatedRow.id) {
                throw new Error('El servidor no devolvió el registro actualizado.');
            }
            if (payload.bloqueado !== undefined && Boolean(updatedRow.bloqueado) !== Boolean(payload.bloqueado)) {
                throw new Error('La modificación de bloqueo preventivo no se reflejó en el servidor.');
            }
            if (payload.status !== undefined && updatedRow.status !== payload.status) {
                throw new Error('El cambio de estado institucional no se reflejó en el servidor.');
            }
            if (payload.rol !== undefined && updatedRow.rol !== payload.rol) {
                throw new Error('El cambio de rol no se reflejó en el servidor.');
            }
            return mapSocioFromDB(updatedRow);
        }

        if (!supabase) return;

        const dbUpdates: any = {};
        if (updates.nombre !== undefined) dbUpdates.nombre = updates.nombre;
        if (updates.apellido !== undefined) dbUpdates.apellido = updates.apellido;
        if (updates.dni !== undefined) dbUpdates.dni = updates.dni;
        if (updates.telefono !== undefined) dbUpdates.telefono = updates.telefono;
        if (updates.email !== undefined) dbUpdates.email = updates.email;
        if (updates.localidad !== undefined) dbUpdates.localidad = updates.localidad;
        if (updates.direccion !== undefined) dbUpdates.domicilio = updates.direccion;
        if (updates.fechaNacimiento !== undefined) dbUpdates.fecha_nacimiento = updates.fechaNacimiento;

        // Admin
        if (updates.ordenLibro !== undefined) dbUpdates.orden_libro = updates.ordenLibro;
        if (updates.actaNumero !== undefined) dbUpdates.acta_numero = updates.actaNumero;
        if (updates.fechaIngresoOng !== undefined) dbUpdates.fecha_ingreso_ong = updates.fechaIngresoOng;
        if (updates.envios_habilitados !== undefined) dbUpdates.envios_habilitados = updates.envios_habilitados;
        if (updates.status !== undefined) dbUpdates.status = updates.status;
        if (updates.rol !== undefined) dbUpdates.rol = updates.rol;
        if (updates.bloqueado !== undefined) dbUpdates.bloqueado = updates.bloqueado;
        if (updates.motivo_bloqueo !== undefined) dbUpdates.motivo_bloqueo = updates.motivo_bloqueo;

        // Reprocann
        if (updates.reprocann) {
            if (updates.reprocann.numeroTramite !== undefined) dbUpdates.reprocann_num_tramite = updates.reprocann.numeroTramite;
            if (updates.reprocann.fechaAlta !== undefined) dbUpdates.reprocann_fecha_alta = updates.reprocann.fechaAlta;
            if (updates.reprocann.fechaVencimiento !== undefined) dbUpdates.reprocann_fecha_vencimiento = updates.reprocann.fechaVencimiento;
            if (updates.reprocann.estado !== undefined) dbUpdates.reprocann_estado = updates.reprocann.estado;
        }

        // Medical
        if (updates.medicoNombre !== undefined) dbUpdates.medico_nombre = updates.medicoNombre;
        if (updates.medicoMatricula !== undefined) dbUpdates.medico_matricula = updates.medicoMatricula;
        if (updates.diagnosticoPrincipal !== undefined) dbUpdates.diagnostico = updates.diagnosticoPrincipal;

        if (Object.keys(dbUpdates).length > 0) {
            const { error } = await supabase.from('socios').update(dbUpdates).eq('id', id);
            if (error) {
              console.error("StoreService.updateSocio error:", error);
              throw error;
            }
        }
    },

    // --- DOCUMENTACION: DELEGATED TO DocService ---
    getDocumentosBySocio: DocService.getDocumentosBySocio,
    getDocumentoByTipo: DocService.getDocumentoByTipo,
    upsertDocumentoSocio: DocService.upsertDocumentoSocio,
    verificarDocumento: DocService.verificarDocumento,
    uploadDocumento: DocService.uploadDocumento,
    getUrlDocumento: DocService.getUrlDocumento,
    registrarRecordatorioEnviado: DocService.registrarRecordatorioEnviado,
    getEstadoDocumentacionTodos: DocService.getEstadoDocumentacionTodos,
    getSociosConDocsPendientes: DocService.getSociosConDocsPendientes,
    getSociosReprocannPorVencer: DocService.getSociosReprocannPorVencer,

    // --- SLOTS (AGENDA) ---
    getSlots: async (startDate?: string): Promise<any[]> => {
        if (!supabase) return [];
        let query = supabase.from('pickup_slots').select('*').order('start_time', { ascending: true });
        
        if (startDate) {
            const startOfDate = new Date(`${startDate}T00:00:00`).toISOString();
            query = query.gte('start_time', startOfDate);
        }

        const { data, error } = await query;
        if (error) throw error;
        
        return (data || []).map(slot => {
            const startObj = new Date(slot.start_time);
            const endObj = new Date(slot.end_time);
            return {
                ...slot,
                date: startObj.toLocaleDateString('en-CA'), // Formato YYYY-MM-DD para el UI
                start_time: startObj.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' }),
                end_time: endObj.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' })
            };
        });
    },

    deleteSlot: async (id: string): Promise<void> => {
        if (!supabase) return;
        const { error } = await supabase.from('pickup_slots').delete().eq('id', id);
        if (error) throw error;
    },

    createMassiveSlots: async (dates: string[], startTime: string, endTime: string, intervalMinutes: number): Promise<void> => {
        if (!supabase) return;
        
        const slotsToInsert: any[] = [];
        
        dates.forEach(date => {
            let current = new Date(`${date}T${startTime}`);
            const end = new Date(`${date}T${endTime}`);
            
            while (current < end) {
                const startStr = current.toISOString();
                current.setMinutes(current.getMinutes() + intervalMinutes);
                const endStr = current.toISOString();
                
                if (current <= end) {
                    slotsToInsert.push({
                        start_time: startStr,
                        end_time: endStr,
                        capacity: 1 // Default capacity
                    });
                }
            }
        });

        if (slotsToInsert.length > 0) {
            const { error } = await supabase.from('pickup_slots').insert(slotsToInsert);
            if (error) throw error;
        }
    },

    inviteSocio: async (socioId: string): Promise<any> => {
        // Retrieve Token using Supabase Client (Auth Context)
        if (!supabase) throw new Error("Supabase client not initialized");
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) throw new Error("No active session");

        const res = await fetch('/api/admin/invite', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${session.access_token}`
            },
            body: JSON.stringify({
                socioId,
                redirectTo: typeof window !== 'undefined' ? window.location.origin : undefined
            })
        });

        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to invite');
        return data;
    }
    ,

    bulkInviteSocios: async (socioIds: string[]): Promise<any> => {
        if (!supabase) throw new Error("Supabase client not initialized");
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) throw new Error("No active session");

        const res = await fetch('/api/admin/invite/bulk', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${session.access_token}`
            },
            body: JSON.stringify({
                socioIds,
                redirectTo: typeof window !== 'undefined' ? window.location.origin : undefined
            })
        });

        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to bulk invite');
        return data;
    },

    getGlobalConfigs: async (): Promise<Record<string, any>> => {
        if (!supabase) return { aporte_por_gramo: 10000, limite_gramos_max: 40, limite_gramos_min: 5 };
        const { data, error } = await supabase.from('global_configs').select('*');
        if (error) {
            console.error("Error fetching configs:", error);
            return { aporte_por_gramo: 10000, limite_gramos_max: 40, limite_gramos_min: 5 };
        }
        const configs: Record<string, any> = {};
        data.forEach(row => {
            configs[row.key] = row.value;
        });
        return configs;
    },

    updateGlobalConfig: async (key: string, value: any): Promise<void> => {
        if (!supabase) return;
        const { error } = await supabase
            .from('global_configs')
            .upsert({ key, value, updated_at: new Date().toISOString() });
        if (error) throw error;
    },

    getProductAuditLogs: async (): Promise<any[]> => {
        if (!supabase) return [];
        const { data, error } = await supabase
            .from('audit_logs')
            .select(`
                id,
                actor_socio_id,
                action,
                entity_type,
                entity_id,
                details,
                created_at,
                actor:socios!actor_socio_id(nombre, apellido)
            `)
            .eq('entity_type', 'PRODUCT')
            .order('created_at', { ascending: false });

        if (error) {
            console.error("StoreService: getProductAuditLogs failed", error);
            return [];
        }
        return data || [];
    },

    getStatsData: async (startDate?: string, endDate?: string) => {
        if (!supabase) throw new Error("Supabase client not initialized");

        const fetchAllPaginated = async (table: string, applyDate?: (q: any) => any) => {
            const rows: any[] = [];
            let from = 0;
            const step = 1000;
            while (true) {
                let q = supabase.from(table).select('*').range(from, from + step - 1);
                if (applyDate) q = applyDate(q);
                const { data, error } = await q;
                if (error) throw error;
                if (!data || data.length === 0) break;
                rows.push(...data);
                if (data.length < step) break;
                from += step;
            }
            return rows;
        };

        let prevStartStr = '';
        if (startDate && endDate) {
            const start = new Date(startDate);
            const end = new Date(endDate);
            end.setHours(23, 59, 59, 999);
            const rangeDuration = end.getTime() - start.getTime();
            const prevStartDate = new Date(start.getTime() - rangeDuration);
            prevStartStr = prevStartDate.toISOString().split('T')[0];
        }

        try {
            const [pedidos, sociosRes, productosRes, pagos] = await Promise.all([
                fetchAllPaginated('pedidos'),
                supabase.from('socios').select('*'),
                supabase.from('products').select('*'),
                fetchAllPaginated('pagos', prevStartStr && endDate
                    ? (q) => q.gte('fecha', prevStartStr).lte('fecha', endDate + 'T23:59:59.999Z')
                    : undefined)
            ]);

            if (sociosRes.error || productosRes.error) {
                console.error("Error fetching stats data:", { errS: sociosRes.error, errProd: productosRes.error });
                throw new Error("Error al obtener datos para estadísticas");
            }

            return {
                pedidos: pedidos.map(mapPedidoFromDB),
                socios: sociosRes.data || [],
                productos: (productosRes.data || []).map(mapProductFromDB),
                pagos
            };
        } catch (err) {
            console.error("Error fetching stats data:", err);
            throw new Error("Error al obtener datos para estadísticas");
        }
    },

    getPagosBySocioAndMonth: async (socioId: string, month: string): Promise<Pago[]> => {
        if (!supabase) return [];
        const start = `${month}-01`;
        const [yearStr, monthStr] = month.split('-');
        const year = parseInt(yearStr);
        const monthNum = parseInt(monthStr);
        const lastDay = new Date(year, monthNum, 0).getDate();
        const end = `${month}-${String(lastDay).padStart(2, '0')}`;

        const { data, error } = await supabase
            .from('pagos')
            .select('*')
            .eq('socio_id', socioId)
            .gte('fecha', start)
            .lte('fecha', end)
            .order('fecha', { ascending: true });

        if (error) {
            console.error("StoreService: getPagosBySocioAndMonth failed", error);
            throw error;
        }

        return (data || []).map(mapPagoFromDB);
    },

    getPedidosBySocioAndMonth: async (socioId: string, month: string): Promise<Pedido[]> => {
        if (!supabase) return [];
        const start = `${month}-01T00:00:00-03:00`;
        const [yearStr, monthStr] = month.split('-');
        const year = parseInt(yearStr);
        const monthNum = parseInt(monthStr);
        const lastDay = new Date(year, monthNum, 0).getDate();
        const end = `${new Date(Date.UTC(year, monthNum, 1)).toISOString().slice(0, 10)}T00:00:00-03:00`;

        const { data, error } = await supabase
            .from('pedidos')
            .select('*')
            .eq('socio_id', socioId)
            .in('estado', ['entregado', 'retirado'])
            .gte('created_at', start)
            .lt('created_at', end)
            .order('created_at', { ascending: true });

        if (error) {
            console.error("StoreService: getPedidosBySocioAndMonth failed", error);
            throw error;
        }

        return (data || []).map(mapPedidoFromDB);
    },

    getCierreMensual: async (socioId: string, periodo: string): Promise<CierreMensual | null> => {
        if (!supabase) return null;
        const { data: rows, error } = await supabase
            .from('cierres_mensuales')
            .select('*')
            .eq('socio_id', socioId)
            .eq('periodo', periodo)
            .order('fecha_generacion', { ascending: false });

        if (error) {
            console.error("StoreService: getCierreMensual failed", error);
            throw error;
        }

        const data = selectPreferredCierre(rows);
        if (!data) return null;

        return {
            id: data.id,
            socioId: data.socio_id,
            periodo: data.periodo,
            numeroConstancia: data.numero_constancia,
            fechaGeneracion: data.fecha_generacion,
            generadoPor: data.generado_por,
            datos: data.datos,
            hashSha256: data.hash_sha256,
            estado: data.estado,
            fechaAnulacion: data.fecha_anulacion,
            motivoAnulacion: data.motivo_anulacion,
            anuladoPor: data.anulado_por
        };
    },

    createCierreMensual: async (socioId: string, periodo: string, datos: any, actorId: string): Promise<CierreMensual> => {
        if (!supabase) throw new Error("Supabase client not initialized");

        // PostgreSQL constructs the snapshot and hash and records the audit atomically.
        const dbRow = { socio_id: socioId, periodo };

        const { data, error } = await supabase
            .from('cierres_mensuales')
            .insert(dbRow)
            .select()
            .single();

        if (error) {
            console.error("StoreService: createCierreMensual failed", error);
            throw error;
        }

        return {
            id: data.id,
            socioId: data.socio_id,
            periodo: data.periodo,
            numeroConstancia: data.numero_constancia,
            fechaGeneracion: data.fecha_generacion,
            generadoPor: data.generado_por,
            datos: data.datos,
            hashSha256: data.hash_sha256,
            estado: data.estado
        };
    },

    anularCierreMensual: async (cierreId: string, motivo: string, actorId: string): Promise<void> => {
        if (!supabase) return;

        const { error } = await supabase
            .from('cierres_mensuales')
            .update({
                estado: 'anulado',
                fecha_anulacion: new Date().toISOString(),
                motivo_anulacion: motivo,
                anulado_por: actorId
            })
            .eq('id', cierreId)
            .select('id')
            .single();

        if (error) {
            console.error("StoreService: anularCierreMensual failed", error);
            throw error;
        }

    }
};
