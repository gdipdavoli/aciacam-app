/**
 * app/lib/monthly-dispensation.ts
 *
 * Cálculo centralizado de dispensas mensuales y resolución extensible de límite vigente
 * en zona horaria civil America/Argentina/San_Luis (UTC-3 sin horario de verano).
 */

export interface MonthlyLimitConfigInput {
    limite_gramos_max?: number | string | null;
    limite_gramos_min?: number | string | null;
    limite_gramos_nuevos_socios?: number | string | null;
    limite_transitorio_activo?: boolean | string | null;
    limite_transitorio_gramos?: number | string | null;
    limite_transitorio_inicio?: string | null;
    limite_transitorio_fin?: string | null;
}

export interface MonthlyLimitResolution {
    effectiveLimitGrams: number;
    generalLimitGrams: number;
    individualLimitGrams: number | null;
    membershipLimitGrams: number | null;
    limitMode: 'individual' | 'membership' | 'general';
    transitory: {
        active: boolean;
        grams: number | null;
        startDate: string | null;
        endDate: string | null;
        inEffect: boolean;
    };
    source: 'transitory' | 'individual' | 'membership' | 'general';
}

export interface MonthlyDispensationSummary {
    monthKey: string;
    monthLabel: string;
    monthStartDate: string;
    nextMonthStartDate: string;
    limitGrams: number;
    limitResolution: MonthlyLimitResolution;
    dispensedGrams: number;
    pendingGrams: number;
    remainingAfterDispensedGrams: number;
    availableAfterPendingGrams: number;
    dispensedPercent: number;
    pendingPercent: number;
    deliveredOrdersCount: number;
    pendingOrdersCount: number;
    goterosDispensedCount: number;
    goterosPendingCount: number;
    missingEffectiveDateDeliveredCount: number;
}

const MONTH_NAMES_ES = [
    'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
    'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];

export const DELIVERED_DISPENSATION_STATUSES = new Set(['entregado', 'retirado']);
export const PENDING_DISPENSATION_STATUSES = new Set([
    'pendiente',
    'confirmado',
    'en_preparacion',
    'listo_para_retiro',
    'en_camino',
]);

export function resolveOrderQuotaMonthKey(order: {
    quota_month_start?: string | null;
    fecha_entrega_efectiva?: string | null;
    created_at?: string | null;
    estado?: string | null;
}): string | null {
    if (order.quota_month_start && /^\d{4}-\d{2}/.test(String(order.quota_month_start))) {
        return String(order.quota_month_start).slice(0, 7);
    }
    const estado = String(order.estado || '').toLowerCase();
    if (DELIVERED_DISPENSATION_STATUSES.has(estado)) {
        const eff = toSanLuisCivilDate(order.fecha_entrega_efectiva);
        if (eff) return eff.slice(0, 7);
    }
    const created = toSanLuisCivilDate(order.created_at);
    return created ? created.slice(0, 7) : null;
}

export function getMonthBoundsForKey(monthKey: string): {
    year: number;
    month: number;
    monthKey: string;
    monthLabel: string;
    monthStartDate: string;
    nextMonthStartDate: string;
} {
    const [yStr, mStr] = monthKey.split('-');
    const year = Number(yStr);
    const month = Number(mStr);
    const monthLabel = `${MONTH_NAMES_ES[month - 1] || mStr} ${year}`;
    const monthStartDate = `${year}-${String(month).padStart(2, '0')}-01`;
    const nextYear = month === 12 ? year + 1 : year;
    const nextMonth = month === 12 ? 1 : month + 1;
    const nextMonthStartDate = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;
    return { year, month, monthKey, monthLabel, monthStartDate, nextMonthStartDate };
}

/**
 * Convierte un timestamp ISO o fecha YYYY-MM-DD a fecha civil YYYY-MM-DD en America/Argentina/San_Luis (UTC-3).
 */
export function toSanLuisCivilDate(value: string | Date | null | undefined): string | null {
    if (!value) return null;
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
        return value.trim();
    }
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    const shifted = new Date(d.getTime() - 3 * 3600 * 1000);
    return shifted.toISOString().slice(0, 10);
}

export function getSanLuisMonthBounds(now: Date = new Date()): {
    year: number;
    month: number;
    monthKey: string;
    monthLabel: string;
    todayDate: string;
    monthStartDate: string;
    nextMonthStartDate: string;
} {
    const todayDate = toSanLuisCivilDate(now) || new Date().toISOString().slice(0, 10);
    const [yStr, mStr] = todayDate.split('-');
    const year = Number(yStr);
    const month = Number(mStr);
    const monthKey = `${yStr}-${mStr}`;
    const monthLabel = `${MONTH_NAMES_ES[month - 1] || mStr} ${year}`;
    const monthStartDate = `${year}-${String(month).padStart(2, '0')}-01`;
    const nextYear = month === 12 ? year + 1 : year;
    const nextMonth = month === 12 ? 1 : month + 1;
    const nextMonthStartDate = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;
    return { year, month, monthKey, monthLabel, todayDate, monthStartDate, nextMonthStartDate };
}

/**
 * Resuelve el límite mensual vigente de forma centralizada y extensible a futuras membresías.
 * Precedencia actual: límite transitorio institucional (si activo y vigente) -> membresía -> límite general.
 */
export function resolveMonthlyLimit(params: {
    globalConfigs?: MonthlyLimitConfigInput | null;
    individualLimitGrams?: number | null;
    limiteMensualModo?: 'general' | 'individual' | string | null;
    membershipLimitGrams?: number | null;
    now?: Date;
}): MonthlyLimitResolution {
    const cfg = params.globalConfigs || {};
    const parsedGeneral = Number(cfg.limite_gramos_max);
    const generalLimitGrams = Number.isFinite(parsedGeneral) && parsedGeneral > 0 ? parsedGeneral : 40;

    const rawInd = params.individualLimitGrams;
    const parsedInd = rawInd !== undefined && rawInd !== null ? Number(rawInd) : NaN;
    const useIndividual =
        params.limiteMensualModo === 'individual' ||
        (params.limiteMensualModo === undefined || params.limiteMensualModo === null);
    const individualLimitGrams =
        useIndividual && Number.isFinite(parsedInd) && parsedInd > 0 ? parsedInd : null;

    const membershipLimitGrams =
        params.membershipLimitGrams !== undefined &&
        params.membershipLimitGrams !== null &&
        Number.isFinite(Number(params.membershipLimitGrams)) &&
        Number(params.membershipLimitGrams) > 0
            ? Number(params.membershipLimitGrams)
            : null;

    const active = cfg.limite_transitorio_activo === true || cfg.limite_transitorio_activo === 'true';
    const parsedTrans = Number(cfg.limite_transitorio_gramos);
    const transGrams = Number.isFinite(parsedTrans) && parsedTrans > 0 ? parsedTrans : null;
    const startDate = cfg.limite_transitorio_inicio ? toSanLuisCivilDate(cfg.limite_transitorio_inicio) : null;
    const endDate = cfg.limite_transitorio_fin ? toSanLuisCivilDate(cfg.limite_transitorio_fin) : null;
    const { todayDate } = getSanLuisMonthBounds(params.now);

    const withinStart = !startDate || todayDate >= startDate;
    const withinEnd = !endDate || todayDate <= endDate;
    const inEffect = Boolean(active && transGrams !== null && withinStart && withinEnd);

    const limitMode: 'individual' | 'membership' | 'general' =
        individualLimitGrams !== null
            ? 'individual'
            : membershipLimitGrams !== null
              ? 'membership'
              : 'general';

    const baseLimitGrams =
        individualLimitGrams !== null
            ? individualLimitGrams
            : membershipLimitGrams !== null
              ? membershipLimitGrams
              : generalLimitGrams;

    if (inEffect && transGrams !== null) {
        const effectiveLimitGrams = Math.min(baseLimitGrams, transGrams);
        return {
            effectiveLimitGrams,
            generalLimitGrams,
            individualLimitGrams,
            membershipLimitGrams,
            limitMode,
            transitory: { active, grams: transGrams, startDate, endDate, inEffect: true },
            source: effectiveLimitGrams < baseLimitGrams ? 'transitory' : limitMode,
        };
    }

    return {
        effectiveLimitGrams: baseLimitGrams,
        generalLimitGrams,
        individualLimitGrams,
        membershipLimitGrams,
        limitMode,
        transitory: { active, grams: transGrams, startDate, endDate, inEffect: false },
        source: limitMode,
    };
}

/**
 * Extrae los gramos de flores y cantidad de goteros de un pedido usando exclusivamente
 * los datos históricos del ítem en el pedido (peso_gramos/nombre embebido), y solo usa
 * fallbackProductMap si el snapshot histórico no registró peso ni nombre con gramaje.
 */
export function extractOrderDispensationUnits(
    items: any[] | null | undefined,
    fallbackProductMap?: Map<string, { tipo?: string; peso_gramos?: number; nombre?: string }>
): { flowerGrams: number; goterosCount: number } {
    let flowerGrams = 0;
    let goterosCount = 0;
    if (!Array.isArray(items)) return { flowerGrams: 0, goterosCount: 0 };

    for (const item of items) {
        const qty = Number(item?.cantidad ?? 1);
        if (!Number.isFinite(qty) || qty <= 0) continue;

        const pid = item?.productoId || item?.producto_id || item?.id;
        const embeddedProd = item?.producto;
        const fallbackProd = pid && fallbackProductMap ? fallbackProductMap.get(String(pid)) : undefined;

        const tipo = String(embeddedProd?.tipo || item?.tipo || fallbackProd?.tipo || '').toLowerCase();
        const nombre = String(embeddedProd?.nombre || item?.productoNombre || item?.nombre || fallbackProd?.nombre || '');

        if (tipo === 'gotero' || tipo === 'aceite' || tipo === 'extracto' || nombre.toLowerCase().includes('gotero') || nombre.toLowerCase().includes('aceite')) {
            goterosCount += qty;
            continue;
        }

        const embeddedWeight = Number(item?.peso_gramos ?? embeddedProd?.peso_gramos ?? 0);
        if (Number.isFinite(embeddedWeight) && embeddedWeight > 0) {
            flowerGrams += embeddedWeight * qty;
            continue;
        }

        const catalogWeight = Number(fallbackProd?.peso_gramos ?? 0);
        if (Number.isFinite(catalogWeight) && catalogWeight > 0) {
            flowerGrams += catalogWeight * qty;
            continue;
        }

        const nameMatch = nombre.match(/(\d+(?:[.,]\d+)?)\s*g(?:r|s|ramos)?\b/i);
        if (nameMatch) {
            const parsed = parseFloat(nameMatch[1].replace(',', '.'));
            if (Number.isFinite(parsed) && parsed > 0) {
                flowerGrams += parsed * qty;
            }
        }
    }

    return {
        flowerGrams: Number(flowerGrams.toFixed(2)),
        goterosCount,
    };
}

/**
 * REV-01: Valida que los ítems de un pedido sean aptos para el control mensual de entregas.
 * - Rechaza null, no-array o array vacío [].
 * - Rechaza ítems sin cantidad válida (> 0) o flores sin peso histórico ni de catálogo.
 * - Permite pedidos válidos compuestos exclusivamente por goteros/aceites/extractos (0g flores).
 */
export function validateOrderDispensationItems(
    items: any[] | null | undefined,
    fallbackProductMap?: Map<string, { tipo?: string; peso_gramos?: number; nombre?: string }>
): { valid: true; flowerGrams: number; goterosCount: number } | { valid: false; reason: string } {
    if (!Array.isArray(items) || items.length === 0) {
        return { valid: false, reason: 'El pedido no posee ítems válidos para calcular el límite mensual.' };
    }

    let flowerGrams = 0;
    let goterosCount = 0;

    for (const item of items) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            return { valid: false, reason: 'Ítem con estructura inválida en el pedido.' };
        }
        const qty = Number(item.cantidad);
        if (!Number.isFinite(qty) || qty <= 0) {
            return { valid: false, reason: 'Cantidad inválida o faltante en ítem de pedido.' };
        }

        const pid = item.productoId || item.producto_id || item.id;
        const embeddedProd = item.producto;
        const fallbackProd = pid && fallbackProductMap ? fallbackProductMap.get(String(pid)) : undefined;
        const tipo = String(embeddedProd?.tipo || item.tipo || fallbackProd?.tipo || '').toLowerCase();

        if (tipo === 'gotero' || tipo === 'aceite' || tipo === 'extracto') {
            goterosCount += qty;
            continue;
        }

        const embeddedWeight = Number(item.peso_gramos ?? embeddedProd?.peso_gramos ?? 0);
        const catalogWeight = Number(fallbackProd?.peso_gramos ?? 0);
        if (Number.isFinite(embeddedWeight) && embeddedWeight > 0) {
            flowerGrams += embeddedWeight * qty;
        } else if (Number.isFinite(catalogWeight) && catalogWeight > 0) {
            flowerGrams += catalogWeight * qty;
        } else {
            return {
                valid: false,
                reason: `Peso histórico o de catálogo faltante para producto (${item.productoNombre || pid || 'desconocido'}).`,
            };
        }
    }

    return {
        valid: true,
        flowerGrams: Number(flowerGrams.toFixed(2)),
        goterosCount,
    };
}

/**
 * Calcula el resumen mensual de dispensaciones para un socio.
 * - Efectivamente dispensado: pedidos 'entregado' / 'retirado' cuya fecha_entrega_efectiva
 *   pertenece al mes calendario vigente en America/Argentina/San_Luis.
 *   (No sustituye fecha_creacion/created_at cuando falta fecha_entrega_efectiva.)
 * - Pendiente de entrega: pedidos en estado 'pendiente', 'confirmado' o 'en_preparacion' (no archivados).
 */
export function computeMonthlyDispensationSummaryForMonth(params: {
    orders: Array<{
        id?: string;
        estado: string;
        archivado?: boolean | null;
        quota_month_start?: string | null;
        fecha_entrega_efectiva?: string | null;
        created_at?: string | null;
        items?: any[] | null;
    }>;
    limitResolution: MonthlyLimitResolution;
    monthKey: string;
    fallbackProductMap?: Map<string, { tipo?: string; peso_gramos?: number; nombre?: string }>;
}): MonthlyDispensationSummary {
    const bounds = getMonthBoundsForKey(params.monthKey);
    let dispensedGrams = 0;
    let pendingGrams = 0;
    let deliveredOrdersCount = 0;
    let pendingOrdersCount = 0;
    let goterosDispensedCount = 0;
    let goterosPendingCount = 0;
    let missingEffectiveDateDeliveredCount = 0;

    for (const order of params.orders || []) {
        const estado = String(order.estado || '').toLowerCase();
        if (order.archivado === true && !DELIVERED_DISPENSATION_STATUSES.has(estado)) continue;
        if (estado === 'cancelado') continue;

        if (DELIVERED_DISPENSATION_STATUSES.has(estado)) {
            if (!order.quota_month_start && !toSanLuisCivilDate(order.fecha_entrega_efectiva)) {
                missingEffectiveDateDeliveredCount++;
                continue;
            }
            const orderMonth = resolveOrderQuotaMonthKey(order);
            if (orderMonth === bounds.monthKey) {
                const { flowerGrams, goterosCount } = extractOrderDispensationUnits(order.items, params.fallbackProductMap);
                dispensedGrams += flowerGrams;
                goterosDispensedCount += goterosCount;
                deliveredOrdersCount++;
            }
        } else if (PENDING_DISPENSATION_STATUSES.has(estado)) {
            const orderMonth = resolveOrderQuotaMonthKey(order);
            if (!orderMonth || orderMonth === bounds.monthKey) {
                const { flowerGrams, goterosCount } = extractOrderDispensationUnits(order.items, params.fallbackProductMap);
                pendingGrams += flowerGrams;
                goterosPendingCount += goterosCount;
                pendingOrdersCount++;
            }
        }
    }

    dispensedGrams = Number(dispensedGrams.toFixed(2));
    pendingGrams = Number(pendingGrams.toFixed(2));
    const limitGrams = params.limitResolution.effectiveLimitGrams;
    const remainingAfterDispensedGrams = Number(Math.max(0, limitGrams - dispensedGrams).toFixed(2));
    const availableAfterPendingGrams = Number(Math.max(0, limitGrams - dispensedGrams - pendingGrams).toFixed(2));

    const dispensedPercent = limitGrams > 0 ? Math.min(100, Math.round((dispensedGrams / limitGrams) * 100)) : 0;
    const pendingPercent = limitGrams > 0
        ? Math.min(Math.max(0, 100 - dispensedPercent), Math.round((pendingGrams / limitGrams) * 100))
        : 0;

    return {
        monthKey: bounds.monthKey,
        monthLabel: bounds.monthLabel,
        monthStartDate: bounds.monthStartDate,
        nextMonthStartDate: bounds.nextMonthStartDate,
        limitGrams,
        limitResolution: params.limitResolution,
        dispensedGrams,
        pendingGrams,
        remainingAfterDispensedGrams,
        availableAfterPendingGrams,
        dispensedPercent,
        pendingPercent,
        deliveredOrdersCount,
        pendingOrdersCount,
        goterosDispensedCount,
        goterosPendingCount,
        missingEffectiveDateDeliveredCount,
    };
}

export function computeMonthlyDispensationSummary(params: {
    orders: Array<{
        id?: string;
        estado: string;
        archivado?: boolean | null;
        quota_month_start?: string | null;
        fecha_entrega_efectiva?: string | null;
        created_at?: string | null;
        items?: any[] | null;
    }>;
    limitResolution: MonthlyLimitResolution;
    now?: Date;
    fallbackProductMap?: Map<string, { tipo?: string; peso_gramos?: number; nombre?: string }>;
}): MonthlyDispensationSummary {
    const bounds = getSanLuisMonthBounds(params.now);
    return computeMonthlyDispensationSummaryForMonth({
        orders: params.orders,
        limitResolution: params.limitResolution,
        monthKey: bounds.monthKey,
        fallbackProductMap: params.fallbackProductMap,
    });
}

export interface ParsedMonthlyLimitExceededDetails {
    effectiveLimitGrams: number;
    dispensedGrams: number;
    orderFlowerGrams: number;
    projectedDispensedGrams: number;
    excessGrams: number;
    availableGrams: number;
}

/**
 * Parsea el detalle numérico del error MONTHLY_LIMIT_EXCEEDED emitido por PostgreSQL
 * (soporta tanto `> 40` como `> 40g` y valores decimales).
 */
export function parseMonthlyLimitExceededMessage(
    message: string | null | undefined
): ParsedMonthlyLimitExceededDetails | null {
    if (!message || !/MONTHLY_LIMIT_EXCEEDED/i.test(message)) return null;
    const match = String(message).match(
        /(\d+(?:\.\d+)?)g?\s+dispensados\s+\+\s+(\d+(?:\.\d+)?)g?\s+pedido\s*=\s*(\d+(?:\.\d+)?)g?\s*>\s*(\d+(?:\.\d+)?)g?/i
    );
    if (!match) return null;

    const dispensedGrams = Number(match[1]);
    const orderFlowerGrams = Number(match[2]);
    const projectedDispensedGrams = Number(match[3]);
    const effectiveLimitGrams = Number(match[4]);

    if (
        !Number.isFinite(dispensedGrams) ||
        !Number.isFinite(orderFlowerGrams) ||
        !Number.isFinite(projectedDispensedGrams) ||
        !Number.isFinite(effectiveLimitGrams)
    ) {
        return null;
    }

    return {
        effectiveLimitGrams,
        dispensedGrams,
        orderFlowerGrams,
        projectedDispensedGrams,
        excessGrams: Number(Math.max(0, projectedDispensedGrams - effectiveLimitGrams).toFixed(2)),
        availableGrams: Number(Math.max(0, effectiveLimitGrams - dispensedGrams).toFixed(2)),
    };
}
