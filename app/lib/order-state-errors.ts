/**
 * app/lib/order-state-errors.ts
 *
 * INC-04: Traducción de errores técnicos de transición/pago de pedidos a mensajes
 * comprensibles en español y detección de conflictos de estado desactualizado.
 */

export const ORDER_CANCELLED_MSG = 'Este pedido fue cancelado y no puede confirmarse su entrega';
export const ORDER_DELIVERED_MSG = 'La entrega de este pedido ya fue registrada';
export const ORDER_STALE_STATE_MSG = 'El estado del pedido cambió. Actualizamos la información para que puedas continuar';

export const TERMINAL_ORDER_STATUSES = new Set(['cancelado', 'entregado', 'retirado']);

export function translateOrderStateError(rawMessage?: string | null, freshStatus?: string | null): string {
    const status = String(freshStatus || '').toLowerCase().trim();
    const raw = String(rawMessage || '');

    if (status === 'cancelado') {
        return ORDER_CANCELLED_MSG;
    }
    if (status === 'entregado' || status === 'retirado') {
        return ORDER_DELIVERED_MSG;
    }

    if (/PAYMENT_ORDER_ALREADY_FINALIZED|ORDER_ALREADY_FINALIZED|INVALID_STATE_TRANSITION/i.test(raw)) {
        return ORDER_STALE_STATE_MSG;
    }

    return raw || 'Error al procesar el pago y confirmar pedido.';
}

export function createOrderStateConflictError(message: string): Error & { isStateConflict: boolean } {
    const err = new Error(message) as Error & { isStateConflict: boolean };
    err.isStateConflict = true;
    return err;
}

export function isOrderStateConflictError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    if ((error as any).isStateConflict === true) return true;
    const msg = String((error as any).message || '');
    return (
        msg === ORDER_CANCELLED_MSG ||
        msg === ORDER_DELIVERED_MSG ||
        msg === ORDER_STALE_STATE_MSG ||
        /PAYMENT_ORDER_ALREADY_FINALIZED|ORDER_ALREADY_FINALIZED|INVALID_STATE_TRANSITION/i.test(msg)
    );
}
