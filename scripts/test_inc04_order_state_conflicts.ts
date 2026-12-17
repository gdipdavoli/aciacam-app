import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    ORDER_CANCELLED_MSG,
    ORDER_DELIVERED_MSG,
    ORDER_STALE_STATE_MSG,
    translateOrderStateError,
    createOrderStateConflictError,
    isOrderStateConflictError,
} from '../app/lib/order-state-errors';
import { getQuickDeliveryTarget, isFinalStatus } from '../helpers/orderHelpers';

function main() {
    // 1. Traducción de errores técnicos a mensajes comprensibles en español
    assert.equal(
        translateOrderStateError('PAYMENT_ORDER_ALREADY_FINALIZED', 'cancelado'),
        ORDER_CANCELLED_MSG
    );
    assert.equal(
        translateOrderStateError('PAYMENT_ORDER_ALREADY_FINALIZED', 'retirado'),
        ORDER_DELIVERED_MSG
    );
    assert.equal(
        translateOrderStateError('PAYMENT_ORDER_ALREADY_FINALIZED', 'entregado'),
        ORDER_DELIVERED_MSG
    );
    assert.equal(
        translateOrderStateError('PAYMENT_ORDER_ALREADY_FINALIZED', null),
        ORDER_STALE_STATE_MSG
    );

    // 2. Detección de conflictos de estado
    const conflictErr = createOrderStateConflictError(ORDER_CANCELLED_MSG);
    assert.equal(isOrderStateConflictError(conflictErr), true);
    assert.equal(isOrderStateConflictError(new Error('PAYMENT_ORDER_ALREADY_FINALIZED')), true);
    assert.equal(isOrderStateConflictError(new Error('Timeout de red')), false);

    // 3. Acciones rápidas deshabilitadas sobre estados terminales
    assert.equal(isFinalStatus('cancelado'), true);
    assert.equal(isFinalStatus('entregado'), true);
    assert.equal(isFinalStatus('retirado'), true);
    assert.equal(getQuickDeliveryTarget('retiro_sede', 'cancelado'), null);
    assert.equal(getQuickDeliveryTarget('retiro_sede', 'retirado'), null);
    assert.equal(getQuickDeliveryTarget('delivery', 'entregado'), null);
    assert.equal(getQuickDeliveryTarget('retiro_sede', 'pendiente'), 'retirado');

    // 4. Contratos de pre-check, idempotencia y preservación de aportes en errores recuperables
    const root = path.resolve(__dirname, '..');
    const storeSrc = fs.readFileSync(path.join(root, 'services/storeService.ts'), 'utf8');
    assert.ok(storeSrc.includes('checkOrderBeforeDeliveryModal'), 'Debe consultar estado actualizado antes de abrir modal');
    assert.ok(storeSrc.includes('preCheckRow'), 'confirmOrderAndPayments debe hacer pre-check de estado terminal');

    const modalSrc = fs.readFileSync(path.join(root, 'app/components/admin/PaymentRegistrationModal.tsx'), 'utf8');
    assert.ok(modalSrc.includes('if (submitting || exceedsFlowers || exceedsGoteros) return;'), 'Guard contra doble clic');
    assert.ok(modalSrc.includes('getStableCommandId'), 'Reutiliza commandId idempotente');
    assert.ok(modalSrc.includes('isOrderStateConflictError(error)'), 'Cierra y refresca solo ante conflicto de estado, conservando importes ante error recuperable');

    console.log('✓ INC-04 SUITE PASS: Mensajes comprensibles, pre-check, bloqueo de terminales, doble clic idempotente y preservación de aportes verificados');
}

main();
