/**
 * app/lib/order-pricing.ts
 *
 * Cálculo unificado de aportes, gramos de flores y unidades de aceites/goteros.
 * - Todos los productos utilizan exclusivamente su aporte individual configurado
 *   (`aporte_unidad`, o `precio > 0` en registros legados sin `aporte_unidad`).
 * - No se utiliza `aporte_por_gramo` como criterio ni fallback de cálculo.
 * - Pedidos históricos: preserva el valor persistido en order.total o precioUnitario del ítem.
 */

export interface PricingProductLike {
    id?: string;
    nombre?: string | null;
    tipo?: string | null;
    peso_gramos?: number | null;
    aporte_unidad?: number | null;
    precio?: number | null;
}

export interface PricingCartItemLike {
    productoId?: string;
    cantidad: number;
    precioUnitario?: number;
    producto?: PricingProductLike | null;
}

export function isOilProduct(tipo?: string | null): boolean {
    const t = String(tipo || '').toLowerCase().trim();
    return t === 'gotero' || t === 'aceite' || t.includes('gotero') || t.includes('aceite');
}

export function tryGetConfiguredProductAporte(
    product: PricingProductLike | null | undefined
): number | null {
    if (!product) return null;
    if (product.aporte_unidad !== null && product.aporte_unidad !== undefined) {
        const unit = Number(product.aporte_unidad);
        if (Number.isFinite(unit) && unit >= 0) return unit;
    }
    if (product.precio !== null && product.precio !== undefined) {
        const legacyPrice = Number(product.precio);
        if (Number.isFinite(legacyPrice) && legacyPrice > 0) return legacyPrice;
    }
    return null;
}

export function getConfiguredProductAporte(
    product: PricingProductLike | null | undefined
): number {
    const resolved = tryGetConfiguredProductAporte(product);
    if (resolved === null) {
        const label = product?.nombre || product?.id || 'desconocido';
        throw new Error(
            `Error de configuración: el producto "${label}" no tiene configurado su aporte individual.`
        );
    }
    return resolved;
}

export function getUnitAporte(
    product: PricingProductLike | null | undefined,
    _ignoredAportePorGramo?: number
): number {
    return getConfiguredProductAporte(product);
}

export function calculateItemAporte(
    product: PricingProductLike | null | undefined,
    cantidad: number,
    _ignoredAportePorGramo?: number
): number {
    const qty = Number(cantidad || 0);
    if (!Number.isFinite(qty) || qty <= 0) return 0;
    return getConfiguredProductAporte(product) * qty;
}

export function calculateCartSummary(
    items: PricingCartItemLike[],
    _ignoredAportePorGramo?: number
): {
    floresGramos: number;
    aceitesUnidades: number;
    aporteTotal: number;
} {
    let floresGramos = 0;
    let aceitesUnidades = 0;
    let aporteTotal = 0;

    for (const item of items) {
        const qty = Number(item.cantidad || 0);
        if (!Number.isFinite(qty) || qty <= 0) continue;
        const prod = item.producto;
        if (prod && isOilProduct(prod.tipo)) {
            aceitesUnidades += qty;
        } else if (prod) {
            floresGramos += qty * Number(prod.peso_gramos || 0);
        }
        if (typeof item.precioUnitario === 'number' && Number.isFinite(item.precioUnitario) && item.precioUnitario >= 0) {
            aporteTotal += item.precioUnitario * qty;
        } else {
            aporteTotal += calculateItemAporte(prod, qty);
        }
    }

    return { floresGramos, aceitesUnidades, aporteTotal };
}

export function resolveOrderTotal(
    order: {
        total?: number | null;
        items?: Array<{
            productoId?: string;
            cantidad: number;
            precioUnitario?: number;
            producto?: PricingProductLike | null;
        }>;
    },
    productsById: Map<string, PricingProductLike>,
    _ignoredAportePorGramo?: number
): number {
    if (typeof order.total === 'number' && Number.isFinite(order.total) && order.total > 0) {
        return order.total;
    }
    const items = Array.isArray(order.items) ? order.items : [];
    let sum = 0;
    for (const item of items) {
        const qty = Number(item.cantidad || 0);
        if (!Number.isFinite(qty) || qty <= 0) continue;
        if (typeof item.precioUnitario === 'number' && Number.isFinite(item.precioUnitario) && item.precioUnitario >= 0) {
            sum += item.precioUnitario * qty;
            continue;
        }
        const prod = item.producto || (item.productoId ? productsById.get(item.productoId) : undefined);
        const unit = tryGetConfiguredProductAporte(prod);
        if (unit !== null) {
            sum += unit * qty;
        }
    }
    return sum;
}
