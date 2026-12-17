import * as assert from 'node:assert/strict';
import {
    computeMonthlyDispensationSummary,
    resolveMonthlyLimit,
} from '../app/lib/monthly-dispensation';
import {
    computeAnnualComparisonStats,
    extractStatisticalOrderMetrics,
    resolveStatisticalDispensationDate,
} from '../app/lib/stats-dispensation';

function main() {
    const productos = [
        { id: 'prod-flor-10', nombre: 'Flor 10G', tipo: 'flor', peso_gramos: 10 },
        { id: 'prod-gotero', nombre: 'Aceite CBD', tipo: 'gotero', peso_gramos: 0 },
        { id: 'prod-sin-peso', nombre: 'Flor Sin Peso', tipo: 'flor', peso_gramos: 0 },
    ];
    const pMap = new Map(productos.map(p => [p.id, p]));

    // 1. Pedido histórico entregado sin fecha efectiva (< 2026-11-20)
    const rHist = resolveStatisticalDispensationDate({ created_at: '2026-09-15T15:00:00Z', fecha_entrega_efectiva: null });
    assert.equal(rHist.date, '2026-09-15');
    assert.equal(rHist.source, 'historical_created');

    // 1b. Anomalía posterior al 20/11/2026 sin fecha efectiva -> NO se oculta con fallback
    const rAnom = resolveStatisticalDispensationDate({ created_at: '2026-11-25T15:00:00Z', fecha_entrega_efectiva: null });
    assert.equal(rAnom.date, null);
    assert.equal(rAnom.source, 'anomaly_missing_effective');

    // 2 & 3. Pedido con fecha efectiva y cruce de mes (creado nov, entregado dic)
    const rCross = resolveStatisticalDispensationDate({
        created_at: '2026-11-29T15:00:00Z',
        fecha_entrega_efectiva: '2026-12-01T15:00:00Z',
    });
    assert.equal(rCross.date, '2026-12-01');
    assert.equal(rCross.source, 'effective');

    // 4-10. Estados, archivado, gotero, snapshot histórico, fallback catálogo, peso indeterminable
    const mSnap = extractStatisticalOrderMetrics(
        { items: [{ productoId: 'prod-flor-10', cantidad: 2, peso_gramos: 5, tipo: 'flor' }], total: 50000 },
        pMap
    );
    assert.equal(mSnap.flowerGrams, 10); // usa snapshot 5g*2, no catálogo 10g
    assert.equal(mSnap.orderAporte, 50000);
    assert.equal(mSnap.catalogDependent, false);

    const mCat = extractStatisticalOrderMetrics(
        { items: [{ productoId: 'prod-flor-10', cantidad: 3 }], total: 0 },
        pMap
    );
    assert.equal(mCat.flowerGrams, 30);
    assert.equal(mCat.catalogDependent, true);

    const mGotero = extractStatisticalOrderMetrics(
        { items: [{ productoId: 'prod-gotero', cantidad: 2, tipo: 'gotero' }], total: 90000 },
        pMap
    );
    assert.equal(mGotero.flowerGrams, 0);
    assert.equal(mGotero.goterosCount, 2);

    const mIndet = extractStatisticalOrderMetrics(
        { items: [{ productoId: 'prod-sin-peso', cantidad: 1 }], total: 0 },
        pMap
    );
    assert.equal(mIndet.indeterminable, true);
    assert.equal(mIndet.flowerGrams, 0);

    // 11, 12, 14. Comparación anual completa (base 0 -> yoyGrowth null, promedio por mes activo)
    const pedidos = [
        { id: '1', socioId: 's1', estado: 'entregado', archivado: false, created_at: '2026-05-10T14:00:00Z', fecha_entrega_efectiva: null, items: [{ productoId: 'prod-flor-10', cantidad: 2, peso_gramos: 10 }], total: 0 }, // 20g mayo
        { id: '2', socioId: 's2', estado: 'retirado', archivado: true, created_at: '2026-10-05T14:00:00Z', fecha_entrega_efectiva: null, items: [{ productoId: 'prod-flor-10', cantidad: 3, peso_gramos: 10 }], total: 0 }, // 30g oct (archivado)
        { id: '3', socioId: 's1', estado: 'entregado', archivado: false, created_at: '2026-11-29T14:00:00Z', fecha_entrega_efectiva: '2026-12-02T14:00:00Z', items: [{ productoId: 'prod-flor-10', cantidad: 1, peso_gramos: 10 }], total: 100000 }, // 10g dic
        { id: '4', socioId: 's1', estado: 'entregado', archivado: false, created_at: '2026-12-03T14:00:00Z', fecha_entrega_efectiva: '2026-12-03T14:00:00Z', items: [{ productoId: 'prod-gotero', cantidad: 2, tipo: 'gotero' }], total: 90000 }, // 2 goteros dic
        { id: '5', socioId: 's3', estado: 'cancelado', archivado: false, created_at: '2026-12-04T14:00:00Z', fecha_entrega_efectiva: null, items: [{ productoId: 'prod-flor-10', cantidad: 5, peso_gramos: 10 }], total: 0 }, // cancelado
        { id: '6', socioId: 's3', estado: 'pendiente', archivado: false, created_at: '2026-12-04T14:00:00Z', fecha_entrega_efectiva: null, items: [{ productoId: 'prod-flor-10', cantidad: 5, peso_gramos: 10 }], total: 0 }, // pendiente
        { id: '7', socioId: 's4', estado: 'entregado', archivado: false, created_at: '2026-11-25T14:00:00Z', fecha_entrega_efectiva: null, items: [{ productoId: 'prod-flor-10', cantidad: 1, peso_gramos: 10 }], total: 0 }, // anomalía post 20/11
    ];
    const resAnnual = computeAnnualComparisonStats({
        pedidos,
        productos,
        pagos: [],
        selectedYear: 2026,
        metric: 'gramos',
        currentYear: 2026,
    });
    assert.equal(resAnnual.totalSelected, 60); // 20 + 30 + 10
    assert.equal(resAnnual.activeMonthsCount, 3); // May, Oct, Dec
    assert.equal(resAnnual.avgMonthlyActive, 20); // 60 / 3
    assert.equal(resAnnual.yoyGrowth, null); // 2025 = 0 -> Sin base de comparación
    assert.equal(resAnnual.peakMonthName, 'Octubre');
    assert.equal(resAnnual.quality.effectiveCount, 2);
    assert.equal(resAnnual.quality.historicalEstimatedCount, 2);
    assert.equal(resAnnual.quality.anomalyMissingEffectiveCount, 1);
    assert.equal(resAnnual.months[11].goterosSelected, 2);

    // 13. Paginación > 1.000 pedidos (1.250 pedidos)
    const manyOrders = Array.from({ length: 1250 }, (_, i) => ({
        id: `m-${i}`,
        socioId: `s-${i % 20}`,
        estado: 'entregado',
        created_at: '2026-08-10T14:00:00Z',
        fecha_entrega_efectiva: null,
        items: [{ productoId: 'prod-flor-10', cantidad: 1, peso_gramos: 1 }],
        total: 1000,
    }));
    const resMany = computeAnnualComparisonStats({
        pedidos: manyOrders,
        productos,
        pagos: [],
        selectedYear: 2026,
        metric: 'gramos',
        currentYear: 2026,
    });
    assert.equal(resMany.totalSelected, 1250);

    // 15. Regresión límites mensuales (MEJ-01/MEJ-03 siguen exigiendo fecha_entrega_efectiva)
    const limitRes = resolveMonthlyLimit({ globalConfigs: { limite_gramos_max: 40 } });
    const summary = computeMonthlyDispensationSummary({
        orders: [
            { id: 'h1', estado: 'entregado', archivado: false, fecha_entrega_efectiva: null, items: [{ productoId: 'prod-flor-10', cantidad: 3, peso_gramos: 10 }] },
            { id: 'c1', estado: 'entregado', archivado: false, fecha_entrega_efectiva: '2026-12-05T14:00:00Z', items: [{ productoId: 'prod-flor-10', cantidad: 1, peso_gramos: 10 }] },
        ],
        limitResolution: limitRes,
        fallbackProductMap: pMap,
        now: new Date('2026-12-17T15:00:00Z'),
    });
    assert.equal(summary.dispensedGrams, 10);
    assert.equal(summary.missingEffectiveDateDeliveredCount, 1);

    console.log('=== INC-EST-01 HISTORICAL STATS SUITE COMPLETE: ALL 16 SCENARIOS VERIFIED ===');
}

main();
