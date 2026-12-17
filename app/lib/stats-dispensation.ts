/**
 * app/lib/stats-dispensation.ts
 *
 * Resolución estadística e histórica EXCLUSIVA para reportes y visualización en /admin/estadisticas.
 * NO utilizar este módulo para control operativo o transaccional de límites mensuales (MEJ-01/MEJ-03).
 */

import {
    DELIVERED_DISPENSATION_STATUSES,
    extractOrderDispensationUnits,
    toSanLuisCivilDate,
} from './monthly-dispensation';

export const HISTORICAL_EFFECTIVE_DATE_CUTOFF = '2026-11-20';

export type StatisticalDateSource =
    | 'effective'
    | 'audit'
    | 'historical_created'
    | 'anomaly_missing_effective'
    | 'indeterminate';

export interface StatisticalDateResolution {
    date: string | null;
    source: StatisticalDateSource;
}

export function resolveStatisticalDispensationDate(order: {
    fecha_entrega_efectiva?: string | null;
    auditRecoveredDate?: string | null;
    created_at?: string | null;
    fechaCreacion?: string | null;
}): StatisticalDateResolution {
    const eff = toSanLuisCivilDate(order?.fecha_entrega_efectiva);
    if (eff) {
        return { date: eff, source: 'effective' };
    }

    const auditDate = toSanLuisCivilDate(order?.auditRecoveredDate);
    if (auditDate) {
        return { date: auditDate, source: 'audit' };
    }

    const created = toSanLuisCivilDate(order?.created_at || order?.fechaCreacion);
    if (created) {
        if (created < HISTORICAL_EFFECTIVE_DATE_CUTOFF) {
            return { date: created, source: 'historical_created' };
        }
        return { date: null, source: 'anomaly_missing_effective' };
    }

    return { date: null, source: 'indeterminate' };
}

export interface StatisticalOrderMetrics {
    flowerGrams: number;
    goterosCount: number;
    orderAporte: number;
    indeterminable: boolean;
    catalogDependent: boolean;
}

export function extractStatisticalOrderMetrics(
    order: any,
    productsById: Map<string, { tipo?: string; peso_gramos?: number; nombre?: string }>
): StatisticalOrderMetrics {
    const items = Array.isArray(order?.items) ? order.items : [];
    const { flowerGrams, goterosCount } = extractOrderDispensationUnits(items, productsById);

    let indeterminable = items.length === 0;
    let catalogDependent = false;

    for (const item of items) {
        const qty = Number(item?.cantidad ?? 1);
        if (!Number.isFinite(qty) || qty <= 0) {
            indeterminable = true;
            continue;
        }
        const pid = item?.productoId || item?.producto_id || item?.id;
        const embeddedProd = item?.producto;
        const fallbackProd = pid ? productsById.get(String(pid)) : undefined;
        const tipo = String(embeddedProd?.tipo || item?.tipo || fallbackProd?.tipo || '').toLowerCase();
        const nombre = String(embeddedProd?.nombre || item?.productoNombre || item?.nombre || fallbackProd?.nombre || '');
        if (tipo === 'gotero' || tipo === 'aceite' || tipo === 'extracto' || nombre.toLowerCase().includes('gotero') || nombre.toLowerCase().includes('aceite')) {
            continue;
        }
        const snapW = Number(item?.peso_gramos ?? embeddedProd?.peso_gramos ?? 0);
        const catW = Number(fallbackProd?.peso_gramos ?? 0);
        if (Number.isFinite(snapW) && snapW > 0) continue;
        if (Number.isFinite(catW) && catW > 0) {
            catalogDependent = true;
            continue;
        }
        const nameMatch = nombre.match(/(\d+(?:[.,]\d+)?)\s*g(?:r|s|ramos)?\b/i);
        if (!nameMatch) {
            indeterminable = true;
        } else {
            catalogDependent = true;
        }
    }

    const rawTotal = Number(order?.total ?? 0);
    return {
        flowerGrams,
        goterosCount,
        orderAporte: Number.isFinite(rawTotal) ? rawTotal : 0,
        indeterminable,
        catalogDependent,
    };
}

export interface AnnualMonthPoint {
    monthIndex: number;
    name: string;
    monthFull: string;
    valSelected: number;
    valCompare: number;
    gramosSelected: number;
    gramosCompare: number;
    goterosSelected: number;
    goterosCompare: number;
    aportesSelected: number;
    aportesCompare: number;
    aportesPedidosSelected: number;
    aportesPedidosCompare: number;
    pedidosSelected: number;
    pedidosCompare: number;
    sociosCount: number;
    effectiveSelected: number;
    historicalSelected: number;
}

export interface AnnualComparisonResult {
    months: AnnualMonthPoint[];
    totalSelected: number;
    totalCompare: number;
    totalAportesPedidosSelected: number;
    activeMonthsCount: number;
    compareActiveMonthsCount: number;
    avgMonthlyActive: number;
    peakMonthName: string;
    peakMonthVal: number;
    yoyGrowth: number | null;
    isPartialYear: boolean;
    isCompareBasePartial: boolean;
    quality: {
        effectiveCount: number;
        historicalEstimatedCount: number;
        anomalyMissingEffectiveCount: number;
        indeterminateCount: number;
        indeterminableItemsCount: number;
    };
}

const MONTH_SHORTS = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
const MONTH_FULLS = [
    'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
    'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];

export function computeAnnualComparisonStats(params: {
    pedidos: any[];
    productos: any[];
    pagos: any[];
    selectedYear: number;
    metric: 'gramos' | 'aportes' | 'pedidos';
    currentYear?: number;
}): AnnualComparisonResult {
    const currentYear = params.currentYear ?? new Date().getFullYear();
    const compareYear = params.selectedYear - 1;

    const buckets = Array.from({ length: 12 }, (_, i) => ({
        monthIndex: i,
        name: MONTH_SHORTS[i],
        monthFull: MONTH_FULLS[i],
        gramosSelected: 0,
        gramosCompare: 0,
        goterosSelected: 0,
        goterosCompare: 0,
        aportesSelected: 0,
        aportesCompare: 0,
        aportesPedidosSelected: 0,
        aportesPedidosCompare: 0,
        pedidosSelected: 0,
        pedidosCompare: 0,
        uniqueSociosSelected: new Set<string>(),
        effectiveSelected: 0,
        historicalSelected: 0,
    }));

    const productsById = new Map<string, { tipo?: string; peso_gramos?: number; nombre?: string }>(
        (params.productos || []).map((pr: any) => [
            String(pr.id),
            { tipo: pr.tipo, peso_gramos: pr.peso_gramos, nombre: pr.nombre },
        ])
    );

    const quality = {
        effectiveCount: 0,
        historicalEstimatedCount: 0,
        anomalyMissingEffectiveCount: 0,
        indeterminateCount: 0,
        indeterminableItemsCount: 0,
        regularizedCount: 0,
        regularizedFlowerGrams: 0,
    };

    const deliveredOrders = (params.pedidos || []).filter((p: any) =>
        DELIVERED_DISPENSATION_STATUSES.has(String(p.estado || '').toLowerCase())
    );

    for (const p of deliveredOrders) {
        const res = resolveStatisticalDispensationDate(p);
        if (res.source === 'anomaly_missing_effective') {
            quality.anomalyMissingEffectiveCount++;
            continue;
        }
        if (!res.date) {
            quality.indeterminateCount++;
            continue;
        }

        const y = Number(res.date.slice(0, 4));
        const m = Number(res.date.slice(5, 7)) - 1;
        if (m < 0 || m > 11) continue;

        const metrics = extractStatisticalOrderMetrics(p, productsById);
        if (metrics.indeterminable) quality.indeterminableItemsCount++;

        if (y === params.selectedYear) {
            if (res.source === 'effective') quality.effectiveCount++;
            else quality.historicalEstimatedCount++;
            if (p.regularizado_fisicamente === true) {
                quality.regularizedCount++;
                quality.regularizedFlowerGrams = Number((quality.regularizedFlowerGrams + metrics.flowerGrams).toFixed(2));
            }

            buckets[m].gramosSelected = Number((buckets[m].gramosSelected + metrics.flowerGrams).toFixed(2));
            buckets[m].goterosSelected += metrics.goterosCount;
            buckets[m].aportesPedidosSelected += metrics.orderAporte;
            buckets[m].pedidosSelected += 1;
            if (res.source === 'effective') buckets[m].effectiveSelected += 1;
            else buckets[m].historicalSelected += 1;
            if (p.socioId || p.socio_id) buckets[m].uniqueSociosSelected.add(String(p.socioId || p.socio_id));
        } else if (y === compareYear) {
            buckets[m].gramosCompare = Number((buckets[m].gramosCompare + metrics.flowerGrams).toFixed(2));
            buckets[m].goterosCompare += metrics.goterosCount;
            buckets[m].aportesPedidosCompare += metrics.orderAporte;
            buckets[m].pedidosCompare += 1;
        }
    }

    for (const pg of params.pagos || []) {
        const d = toSanLuisCivilDate(pg.fecha || pg.created_at);
        if (!d) continue;
        const y = Number(d.slice(0, 4));
        const m = Number(d.slice(5, 7)) - 1;
        if (m < 0 || m > 11) continue;
        const monto = Number(pg.monto || 0);
        if (!Number.isFinite(monto)) continue;
        if (y === params.selectedYear) buckets[m].aportesSelected += monto;
        else if (y === compareYear) buckets[m].aportesCompare += monto;
    }

    const months: AnnualMonthPoint[] = buckets.map((b) => {
        const valSelected =
            params.metric === 'gramos'
                ? b.gramosSelected
                : params.metric === 'aportes'
                  ? b.aportesSelected
                  : b.pedidosSelected;
        const valCompare =
            params.metric === 'gramos'
                ? b.gramosCompare
                : params.metric === 'aportes'
                  ? b.aportesCompare
                  : b.pedidosCompare;

        return {
            monthIndex: b.monthIndex,
            name: b.name,
            monthFull: b.monthFull,
            valSelected,
            valCompare,
            gramosSelected: b.gramosSelected,
            gramosCompare: b.gramosCompare,
            goterosSelected: b.goterosSelected,
            goterosCompare: b.goterosCompare,
            aportesSelected: b.aportesSelected,
            aportesCompare: b.aportesCompare,
            aportesPedidosSelected: b.aportesPedidosSelected,
            aportesPedidosCompare: b.aportesPedidosCompare,
            pedidosSelected: b.pedidosSelected,
            pedidosCompare: b.pedidosCompare,
            sociosCount: b.uniqueSociosSelected.size,
            effectiveSelected: b.effectiveSelected,
            historicalSelected: b.historicalSelected,
        };
    });

    const totalSelected = Number(months.reduce((acc, m) => acc + m.valSelected, 0).toFixed(2));
    const totalCompare = Number(months.reduce((acc, m) => acc + m.valCompare, 0).toFixed(2));
    const totalAportesPedidosSelected = Number(months.reduce((acc, m) => acc + m.aportesPedidosSelected, 0).toFixed(2));
    const activeMonthsCount = months.filter((m) => m.valSelected > 0).length;
    const compareActiveMonthsCount = months.filter((m) => m.valCompare > 0).length;
    const avgMonthlyActive = activeMonthsCount > 0 ? totalSelected / activeMonthsCount : 0;

    let peak = months[0];
    for (const m of months) {
        if (m.valSelected > peak.valSelected) peak = m;
    }

    const yoyGrowth = totalCompare > 0 ? ((totalSelected - totalCompare) / totalCompare) * 100 : null;

    return {
        months,
        totalSelected,
        totalCompare,
        totalAportesPedidosSelected,
        activeMonthsCount,
        compareActiveMonthsCount,
        avgMonthlyActive,
        peakMonthName: peak.valSelected > 0 ? peak.monthFull : 'Sin datos',
        peakMonthVal: peak.valSelected,
        yoyGrowth,
        isPartialYear: params.selectedYear === currentYear,
        isCompareBasePartial: compareActiveMonthsCount > 0 && compareActiveMonthsCount < 12,
        quality,
    };
}
