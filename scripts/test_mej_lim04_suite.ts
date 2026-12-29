import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import {
  computeMonthlyDispensationSummaryForMonth,
  resolveOrderQuotaMonthKey,
} from '../app/lib/monthly-dispensation';

function loadIntegrationEnv(): Record<string, string> {
  const candidates = [
    path.join(process.cwd(), '.env.integration.local'),
    path.join('C:\\Users\\gdipd\\Documents\\Proyectos\\aciacam-app', '.env.integration.local'),
  ];
  const envPath = candidates.find((p) => fs.existsSync(p));
  if (!envPath) throw new Error('No se encontró .env.integration.local');
  const out: Record<string, string> = {};
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq === -1) continue;
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[t.slice(0, eq).trim()] = v;
  }
  return out;
}

async function main() {
  const BASE_URL = process.env.TEST_BASE_URL || 'http://localhost:3003';
  const env = loadIntegrationEnv();
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  assert.ok(url?.includes('uqwuhjxzazsexuvqxmfm'), 'ABORTAR: solo Integration autorizado');
  assert.ok(!url.includes('wfzbkcdmlcrjyrtauccu'), 'ABORTAR: Producción prohibida');

  // Unit check: historical vs cross-month period resolution
  assert.equal(
    resolveOrderQuotaMonthKey({
      quota_month_start: '2026-11-01',
      fecha_entrega_efectiva: '2026-12-05T15:00:00Z',
      created_at: '2026-11-28T15:00:00Z',
      estado: 'retirado',
    }),
    '2026-11'
  );
  assert.equal(
    resolveOrderQuotaMonthKey({
      quota_month_start: null,
      fecha_entrega_efectiva: '2026-11-10T15:00:00Z',
      created_at: '2026-11-09T15:00:00Z',
      estado: 'retirado',
    }),
    '2026-11'
  );
  const novSummary = computeMonthlyDispensationSummaryForMonth({
    orders: [
      {
        id: 'h1',
        estado: 'retirado',
        quota_month_start: null,
        fecha_entrega_efectiva: '2026-11-10T15:00:00Z',
        items: [{ productoId: 'p5', cantidad: 1, peso_gramos: 5 }],
      },
      {
        id: 'c1',
        estado: 'listo_para_retiro',
        quota_month_start: '2026-11-01',
        created_at: '2026-11-25T15:00:00Z',
        items: [{ productoId: 'p5', cantidad: 1, peso_gramos: 5 }],
      },
    ],
    limitResolution: {
      effectiveLimitGrams: 20,
      generalLimitGrams: 40,
      individualLimitGrams: 20,
      membershipLimitGrams: null,
      limitMode: 'individual',
      transitory: { active: false, grams: null, startDate: null, endDate: null, inEffect: false },
      source: 'individual',
    },
    monthKey: '2026-11',
  });
  assert.equal(novSummary.dispensedGrams, 5);
  assert.equal(novSummary.pendingGrams, 5);
  assert.equal(novSummary.availableAfterPendingGrams, 10);
  console.log('✓ Unit tests: período de imputación histórico y listo_para_retiro OK');

  const sb = createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } });
  const tag = `mejlim04${Date.now()}`;

  const createdOrderIds: string[] = [];
  const createdSocioIds: string[] = [];
  const createdProdIds: string[] = [];
  const createdAuthIds: string[] = [];

  try {
    // Admin & Socio users
    const adminEmail = `adm_${tag}@example.invalid`;
    const adminPass = `Adm_${crypto.randomUUID().slice(0, 8)}!`;
    const { data: aAuth } = await sb.auth.admin.createUser({
      email: adminEmail, password: adminPass, email_confirm: true, app_metadata: { role: 'admin' },
    });
    createdAuthIds.push(aAuth.user!.id);
    const { data: exAdm } = await sb.from('socios').select('id').eq('auth_user_id', aAuth.user!.id);
    const adminSocioId = exAdm?.[0]?.id || crypto.randomUUID();
    createdSocioIds.push(adminSocioId);
    if (exAdm && exAdm.length > 0) {
      await sb.from('socios').update({ rol: 'admin', status: 'active', bloqueado: false }).eq('id', adminSocioId);
    } else {
      await sb.from('socios').insert({
        id: adminSocioId, auth_user_id: aAuth.user!.id, nombre: 'Adm', apellido: tag,
        dni: String(81000000 + Math.floor(Math.random() * 900000)), email: adminEmail,
        rol: 'admin', status: 'active', bloqueado: false,
      });
    }

    const socioEmail = `soc_${tag}@example.invalid`;
    const socioPass = `Soc_${crypto.randomUUID().slice(0, 8)}!`;
    const { data: sAuth } = await sb.auth.admin.createUser({
      email: socioEmail, password: socioPass, email_confirm: true,
    });
    createdAuthIds.push(sAuth.user!.id);
    const { data: exSoc } = await sb.from('socios').select('id').eq('auth_user_id', sAuth.user!.id);
    const socioId = exSoc?.[0]?.id || crypto.randomUUID();
    createdSocioIds.push(socioId);
    const socData = {
      nombre: 'Soc', apellido: tag,
      dni: String(82000000 + Math.floor(Math.random() * 900000)),
      email: socioEmail, rol: 'socio', status: 'active', bloqueado: false,
      reprocann_estado: 'vigente', reprocann_fecha_alta: '2025-01-01', reprocann_fecha_vencimiento: '2027-12-31',
      limite_mensual_modo: 'individual', limite_mensual_gramos: 20,
    };
    if (exSoc && exSoc.length > 0) {
      await sb.from('socios').update(socData).eq('id', socioId);
    } else {
      await sb.from('socios').insert({ id: socioId, auth_user_id: sAuth.user!.id, ...socData });
    }

    const sbAdm = createClient(url, anonKey, { auth: { autoRefreshToken: false, persistSession: false } });
    const { data: admSignIn } = await sbAdm.auth.signInWithPassword({ email: adminEmail, password: adminPass });
    const admToken = admSignIn.session!.access_token;
    await sbAdm.auth.setSession({ access_token: admToken, refresh_token: admSignIn.session!.refresh_token });

    const sbSoc = createClient(url, anonKey, { auth: { autoRefreshToken: false, persistSession: false } });
    const { data: socSignIn } = await sbSoc.auth.signInWithPassword({ email: socioEmail, password: socioPass });
    const socToken = socSignIn.session!.access_token;
    await sbSoc.auth.setSession({ access_token: socToken, refresh_token: socSignIn.session!.refresh_token });

    const { data: p5 } = await sb.from('products').insert({
      nombre: `Flor 5G ${tag}`, tipo: 'flor', categoria: 'Sativa', descripcion: 'Test',
      peso_gramos: 5, precio: 65000, stock_disponible: 50, activo: true,
    }).select('*').single();
    createdProdIds.push(p5.id);

    // 1. Concurrent socio order creation: 2 x 15g (3 x 5g) simultaneously on 20g limit -> 1 succeeds, 1 fails
    const concId1 = crypto.randomUUID();
    const concId2 = crypto.randomUUID();
    createdOrderIds.push(concId1, concId2);
    const [res1, res2] = await Promise.all([
      sbAdm.from('pedidos').insert({
        id: concId1,
        socio_id: socioId,
        estado: 'pendiente',
        tipo_pedido: 'retiro_sede',
        origen: 'admin',
        created_by_user_id: aAuth.user!.id,
        total: 195000,
        idempotency_key: crypto.randomUUID(),
        items: [{ productoId: p5.id, productoNombre: p5.nombre, tipo: 'flor', peso_gramos: 5, cantidad: 3, precioUnitario: 65000 }],
      }),
      sbAdm.from('pedidos').insert({
        id: concId2,
        socio_id: socioId,
        estado: 'pendiente',
        tipo_pedido: 'retiro_sede',
        origen: 'admin',
        created_by_user_id: aAuth.user!.id,
        total: 195000,
        idempotency_key: crypto.randomUUID(),
        items: [{ productoId: p5.id, productoNombre: p5.nombre, tipo: 'flor', peso_gramos: 5, cantidad: 3, precioUnitario: 65000 }],
      }),
    ]);

    const okPair = [
      { id: concId1, res: res1 },
      { id: concId2, res: res2 },
    ].filter((x) => !x.res.error);
    const errRes = [res1, res2].filter((r) => r.error && /MONTHLY_LIMIT_EXCEEDED/i.test(r.error.message));
    if (okPair.length !== 1) {
      const [{ data: dbgSoc }, { data: dbgOrds, error: dbgOrdsErr }] = await Promise.all([
        sb.from('socios').select('id, limite_mensual_modo, limite_mensual_gramos').eq('id', socioId).single(),
        sb.from('pedidos').select('id, estado, created_at, items').eq('socio_id', socioId),
      ]);
      console.error('CONCURRENT_DEBUG:', { res1, res2, dbgSoc, dbgOrds, dbgOrdsErr });
    }
    assert.equal(okPair.length, 1, 'Exactamente 1 de las 2 solicitudes concurrentes debe crearse');
    assert.equal(errRes.length, 1, 'La segunda solicitud concurrente debe rechazarse con MONTHLY_LIMIT_EXCEEDED');
    const order1Id = okPair[0].id;
    createdOrderIds.push(order1Id);

    const { data: prodAfterConc } = await sb.from('products').select('stock_disponible').eq('id', p5.id).single();
    assert.equal(Number(prodAfterConc!.stock_disponible), 47, 'Solo debe reservarse stock del pedido aceptado (50 - 3 = 47)');
    console.log('✓ Test 1: Solicitudes simultáneas (2 x 15g en límite 20g) -> 1 aceptada, 1 rechazada, stock 47 OK');

    // 2. Edit order1Id: 3->4 (20g <= 20g) succeeds; 4->5 (25g > 20g) fails 409
    const rEditOk = await fetch(`${BASE_URL}/api/admin/pedidos/${order1Id}/items`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({ items: [{ productoId: p5.id, cantidad: 4 }] }),
    });
    assert.equal(rEditOk.status, 200);

    const rEditFail = await fetch(`${BASE_URL}/api/admin/pedidos/${order1Id}/items`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({ items: [{ productoId: p5.id, cantidad: 5 }] }),
    });
    assert.equal(rEditFail.status, 409);
    console.log('✓ Test 2: Edición dentro de cupo (20g) OK y ampliación sobre cupo (25g) rechazada 409 OK');

    // 3. Cancel order1Id -> frees quota & stock (stock back to 50)
    const { error: cancelErr } = await sbAdm.rpc('cancelar_pedido_administrativo_transaccional', {
      p_pedido_id: order1Id,
      p_motivo: 'Test cancelación MEJ-LIM-04',
    });
    assert.ifError(cancelErr);
    const { data: prodAfterCancel } = await sb.from('products').select('stock_disponible').eq('id', p5.id).single();
    assert.equal(Number(prodAfterCancel!.stock_disponible), 50);

    // Now socio can create a new 20g order!
    const { data: ord2Res, error: ord2Err } = await sbAdm.from('pedidos').insert({
      id: crypto.randomUUID(),
      socio_id: socioId,
      estado: 'pendiente',
      tipo_pedido: 'retiro_sede',
      origen: 'admin',
      created_by_user_id: aAuth.user!.id,
      total: 260000,
      idempotency_key: crypto.randomUUID(),
      items: [{ productoId: p5.id, productoNombre: p5.nombre, tipo: 'flor', peso_gramos: 5, cantidad: 4, precioUnitario: 65000 }],
    }).select('id').single();
    assert.ifError(ord2Err);
    const order2Id = ord2Res!.id;
    createdOrderIds.push(order2Id);
    console.log('✓ Test 3: Cancelación libera cupo y stock, permitiendo nueva solicitud de 20g OK');

    // 4. Ordinary delivery of reserved 20g order -> transitions pending->retirado without double-counting
    const { error: del2Err } = await sbAdm.rpc('confirm_order_payment_command', {
      p_command_id: crypto.randomUUID(),
      p_order_id: order2Id,
      p_target_status: 'retirado',
      p_payments: [{ monto: 260000, medio_de_pago: 'efectivo', concepto: 'Aporte' }],
      p_actor_id: aAuth.user!.id,
    });
    assert.ifError(del2Err);
    console.log('✓ Test 4: Entrega ordinaria transforma 20g pendiente en 20g dispensado sin doble conteo OK');

    // 5. Cross-month order: created in prior month (2026-11) & delivered now -> does NOT consume current month quota
    const prevMonthOrderId = crypto.randomUUID();
    createdOrderIds.push(prevMonthOrderId);
    const { error: pmInsErr } = await sbAdm.from('pedidos').insert({
      id: prevMonthOrderId, socio_id: socioId, estado: 'pendiente', tipo_pedido: 'retiro_sede',
      origen: 'admin', created_by_user_id: aAuth.user!.id, total: 65000,
      quota_month_start: '2026-11-01',
      items: [{ productoId: p5.id, productoNombre: p5.nombre, cantidad: 1, peso_gramos: 5, precioUnitario: 65000 }],
    });
    assert.ifError(pmInsErr);
    const { error: pmDelErr } = await sbAdm.rpc('confirm_order_payment_command', {
      p_command_id: crypto.randomUUID(),
      p_order_id: prevMonthOrderId,
      p_target_status: 'retirado',
      p_payments: [],
      p_actor_id: aAuth.user!.id,
    });
    assert.ifError(pmDelErr);
    console.log('✓ Test 5: Pedido de mes anterior (2026-11) entregado hoy conserva imputación 2026-11 sin afectar mes actual OK');

    // 6. Batch GET /api/admin/pedidos returns monthlyQuota without N+1
    const rList = await fetch(`${BASE_URL}/api/admin/pedidos?status=all&search=${encodeURIComponent(tag)}&limit=15`, {
      headers: { Authorization: `Bearer ${admToken}` },
    });
    assert.equal(rList.status, 200);
    const listJson = await rList.json();
    assert.ok(Array.isArray(listJson.pedidos) && listJson.pedidos.length >= 2);
    const rowCurr = listJson.pedidos.find((o: any) => o.id === order2Id);
    const rowHist = listJson.pedidos.find((o: any) => o.id === prevMonthOrderId);
    assert.ok(rowCurr?.monthlyQuota && rowCurr.monthlyQuota.dispensedGrams === 20 && rowCurr.monthlyQuota.isHistoricalMonth === false);
    assert.ok(rowHist?.monthlyQuota && rowHist.monthlyQuota.monthKey === '2026-11' && rowHist.monthlyQuota.isHistoricalMonth === true);

    // 6b. Regression: mapPedidoFromDB (usado por StoreService.getPedidosPaginated en /admin) preserva monthlyQuota en pedidos activos
    const activePendId = crypto.randomUUID();
    createdOrderIds.push(activePendId);
    const { error: actPendErr } = await sbAdm.from('pedidos').insert({
      id: activePendId, socio_id: socioId, estado: 'pendiente', tipo_pedido: 'retiro_sede',
      origen: 'admin', created_by_user_id: aAuth.user!.id, total: 65000,
      quota_month_start: null,
      items: [{ productoId: p5.id, productoNombre: p5.nombre, cantidad: 1, peso_gramos: 5, precioUnitario: 65000 }],
    });
    // Socio already has 20g in current month on 20g limit; raise limit temporarily to 25g to insert active pending order
    if (actPendErr) {
      await sb.from('socios').update({ limite_mensual_gramos: 25 }).eq('id', socioId);
      const { error: actPendErr2 } = await sbAdm.from('pedidos').insert({
        id: activePendId, socio_id: socioId, estado: 'pendiente', tipo_pedido: 'retiro_sede',
        origen: 'admin', created_by_user_id: aAuth.user!.id, total: 65000,
        quota_month_start: null,
        items: [{ productoId: p5.id, productoNombre: p5.nombre, cantidad: 1, peso_gramos: 5, precioUnitario: 65000 }],
      });
      assert.ifError(actPendErr2);
    }
    const rActive = await fetch(`${BASE_URL}/api/admin/pedidos?status=active&search=${encodeURIComponent(tag)}&limit=15`, {
      headers: { Authorization: `Bearer ${admToken}` },
    });
    assert.equal(rActive.status, 200);
    const activeJson = await rActive.json();
    const rawActiveRow = (activeJson.pedidos || []).find((o: any) => o.id === activePendId);
    assert.ok(rawActiveRow?.monthlyQuota, 'API /api/admin/pedidos?status=active debe devolver monthlyQuota');
    process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || url;
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || anonKey;
    const { mapPedidoFromDB } = await import('../services/storeService');
    const mappedActiveRow: any = mapPedidoFromDB(rawActiveRow);
    assert.ok(mappedActiveRow.monthlyQuota, 'mapPedidoFromDB debe preservar monthlyQuota para /admin');
    assert.equal(mappedActiveRow.monthlyQuota.effectiveLimitGrams, 25);
    assert.equal(mappedActiveRow.monthlyQuota.pendingGrams, 5);
    assert.equal(mappedActiveRow.monthlyQuota.dispensedGrams, 20);
    assert.equal(mappedActiveRow.monthlyQuota.availableGrams, 0);
    // Cancel temporary active order and restore 20g limit so subsequent tests keep exact 20g baseline
    // First test 6c: while socio is at 20g dispensed on 20g limit and has a pre-existing 5g pending order (temporarily created under 25g),
    // reducing or keeping <=5g is ALLOWED even though 20g + 5g > 20g, while increasing to 10g is REJECTED 409!
    await sb.from('socios').update({ limite_mensual_gramos: 20 }).eq('id', socioId);
    const rReduceOk = await fetch(`${BASE_URL}/api/admin/pedidos/${activePendId}/items`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({ items: [{ productoId: p5.id, cantidad: 1 }] }),
    });
    assert.equal(rReduceOk.status, 200, 'Reducción/edición <= gramos previos debe permitirse aunque el socio ya alcance su límite');
    const rIncreaseBlocked = await fetch(`${BASE_URL}/api/admin/pedidos/${activePendId}/items`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({ items: [{ productoId: p5.id, cantidad: 2 }] }),
    });
    assert.equal(rIncreaseBlocked.status, 409, 'Ampliación por encima de gramos previos y del límite debe seguir bloqueada');
    await sbAdm.from('pedidos').update({ estado: 'cancelado' }).eq('id', activePendId);
    console.log('✓ Test 6: GET /api/admin/pedidos en lote + mapPedidoFromDB + reducción en límite alcanzado OK');

    // 7. Admin physical regularization still works above limit
    const regOrderId = crypto.randomUUID();
    createdOrderIds.push(regOrderId);
    // Insert pending in 2026-10 first? No, socio already has 20g in current month, so ordinary insert in current month is blocked;
    // Test regularization on an existing pending order from prior month or when limit was lowered after creation:
    await sb.from('socios').update({ limite_mensual_gramos: 25 }).eq('id', socioId);
    await sbAdm.from('pedidos').insert({
      id: regOrderId, socio_id: socioId, estado: 'pendiente', tipo_pedido: 'retiro_sede',
      origen: 'admin', created_by_user_id: aAuth.user!.id, total: 65000,
      items: [{ productoId: p5.id, productoNombre: p5.nombre, cantidad: 1, peso_gramos: 5, precioUnitario: 65000 }],
    });
    // Lower limit to 20g after creation, then regularize physical delivery
    await sb.from('socios').update({ limite_mensual_gramos: 20 }).eq('id', socioId);
    await new Promise((r) => setTimeout(r, 1500));
    const rReg = await fetch(`${BASE_URL}/api/admin/pedidos/${regOrderId}/regularize-physical-delivery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({
        confirm_occurred: true,
        target_status: 'retirado',
        physical_delivered_at: new Date(Date.now() - 100).toISOString(),
        reason: 'Entrega física real por encima del límite MEJ-LIM-04',
        evidence_ref: 'CUADERNO-MEJ-LIM-04',
        command_id: crypto.randomUUID(),
        payments: [{ amount: 65000, method: 'efectivo', concepto: 'aporte_sostenimiento' }],
        duplicate_reviewed: true,
      }),
    });
    if (rReg.status !== 200) {
      console.error('REG_DEBUG:', rReg.status, await rReg.json().catch(() => ({})));
    }
    assert.equal(rReg.status, 200);
    console.log('✓ Test 7: Regularización administrativa auditada operativa por encima del límite OK');

    // 8. December orders edited, cancelled, and delivered in January preserve 2026-12 imputation without double-counting
    const decSocioId = crypto.randomUUID();
    createdSocioIds.push(decSocioId);
    const { error: decSocioErr } = await sb.from('socios').insert({
      id: decSocioId,
      nombre: 'DecJan',
      apellido: `LIM04_${tag}`,
      dni: String(92000000 + Math.floor(Math.random() * 7000000)),
      email: `${tag}_decjan@example.invalid`,
      status: 'active',
      rol: 'socio',
      bloqueado: false,
      reprocann_estado: 'vigente',
      reprocann_fecha_alta: '2025-01-01',
      reprocann_fecha_vencimiento: '2027-12-31',
      limite_mensual_modo: 'individual',
      limite_mensual_gramos: 20,
    });
    assert.ifError(decSocioErr);

    const decEditOrderId = crypto.randomUUID();
    const decCancelOrderId = crypto.randomUUID();
    const decBlockedOrderId = crypto.randomUUID();
    const janOrderId = crypto.randomUUID();
    createdOrderIds.push(decEditOrderId, decCancelOrderId, janOrderId);

    const { error: dec1Err } = await sbAdm.from('pedidos').insert({
      id: decEditOrderId, socio_id: decSocioId, estado: 'pendiente', tipo_pedido: 'retiro_sede',
      origen: 'admin', created_by_user_id: aAuth.user!.id, total: 130000,
      quota_month_start: '2026-12-01',
      items: [{ productoId: p5.id, productoNombre: p5.nombre, cantidad: 2, peso_gramos: 5, precioUnitario: 65000 }],
    });
    assert.ifError(dec1Err);

    const { error: dec2Err } = await sbAdm.from('pedidos').insert({
      id: decCancelOrderId, socio_id: decSocioId, estado: 'pendiente', tipo_pedido: 'retiro_sede',
      origen: 'admin', created_by_user_id: aAuth.user!.id, total: 130000,
      quota_month_start: '2026-12-01',
      items: [{ productoId: p5.id, productoNombre: p5.nombre, cantidad: 2, peso_gramos: 5, precioUnitario: 65000 }],
    });
    assert.ifError(dec2Err);

    const { error: dec3BlockErr } = await sbAdm.from('pedidos').insert({
      id: decBlockedOrderId, socio_id: decSocioId, estado: 'pendiente', tipo_pedido: 'retiro_sede',
      origen: 'admin', created_by_user_id: aAuth.user!.id, total: 65000,
      quota_month_start: '2026-12-01',
      items: [{ productoId: p5.id, productoNombre: p5.nombre, cantidad: 1, peso_gramos: 5, precioUnitario: 65000 }],
    });
    assert.ok(dec3BlockErr && /MONTHLY_LIMIT_EXCEEDED/i.test(dec3BlockErr.message), 'Tercer pedido de diciembre debe exceder 20g');

    // Cancel in January -> frees 10g in December
    const { error: decCancelErr } = await sbAdm.from('pedidos').update({ estado: 'cancelado' }).eq('id', decCancelOrderId);
    assert.ifError(decCancelErr);

    // Edit in January: +5g (total 15g <= 20g) succeeds; 25g fails 409
    const rDecEditOk = await fetch(`${BASE_URL}/api/admin/pedidos/${decEditOrderId}/items`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({ items: [{ productoId: p5.id, cantidad: 3 }] }),
    });
    assert.equal(rDecEditOk.status, 200);

    const rDecEditFail = await fetch(`${BASE_URL}/api/admin/pedidos/${decEditOrderId}/items`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({ items: [{ productoId: p5.id, cantidad: 5 }] }),
    });
    assert.equal(rDecEditFail.status, 409);

    // Deliver in January -> stays imputed to 2026-12 with 15g dispensed, 0g pending (no double counting)
    const { error: decDelErr } = await sbAdm.rpc('confirm_order_payment_command', {
      p_command_id: crypto.randomUUID(),
      p_order_id: decEditOrderId,
      p_target_status: 'retirado',
      p_payments: [],
      p_actor_id: aAuth.user!.id,
    });
    assert.ifError(decDelErr);

    const { data: decRow } = await sb.from('pedidos').select('quota_month_start, estado').eq('id', decEditOrderId).single();
    assert.equal(decRow?.quota_month_start, '2026-12-01');
    assert.equal(decRow?.estado, 'retirado');

    // Separate January period (2027-01) has full 20g available independently of December's 15g
    const { error: janInsErr } = await sbAdm.from('pedidos').insert({
      id: janOrderId, socio_id: decSocioId, estado: 'pendiente', tipo_pedido: 'retiro_sede',
      origen: 'admin', created_by_user_id: aAuth.user!.id, total: 260000,
      quota_month_start: '2027-01-01',
      items: [{ productoId: p5.id, productoNombre: p5.nombre, cantidad: 4, peso_gramos: 5, precioUnitario: 65000 }],
    });
    assert.ifError(janInsErr);

    const rDecList = await fetch(`${BASE_URL}/api/admin/pedidos?status=all&search=${encodeURIComponent(tag)}&limit=15`, {
      headers: { Authorization: `Bearer ${admToken}` },
    });
    assert.equal(rDecList.status, 200);
    const decListJson = await rDecList.json();
    const decListRow = decListJson.pedidos.find((o: any) => o.id === decEditOrderId);
    const janListRow = decListJson.pedidos.find((o: any) => o.id === janOrderId);
    assert.ok(decListRow?.monthlyQuota && decListRow.monthlyQuota.monthKey === '2026-12' && decListRow.monthlyQuota.dispensedGrams === 15 && decListRow.monthlyQuota.pendingGrams === 0);
    assert.ok(janListRow?.monthlyQuota && janListRow.monthlyQuota.monthKey === '2027-01' && janListRow.monthlyQuota.pendingGrams === 20 && janListRow.monthlyQuota.dispensedGrams === 0);
    console.log('✓ Test 8: Pedidos de diciembre editados, cancelados y entregados en enero conservan 2026-12 sin duplicar ni afectar 2027-01 OK');

    // 9. Regularización administrativa sin pedido previo (límite excedido, rechazo no-admin, idempotencia, duplicados, stock/pagos/período)
    const { data: prodBeforeNoOrd } = await sb.from('products').select('stock_disponible').eq('id', p5.id).single();
    const stockBeforeNoOrd = Number(prodBeforeNoOrd?.stock_disponible || 0);

    // 9a) Rechazo para socio (API 403 y RPC directa 42501)
    const rSocNoOrd = await fetch(`${BASE_URL}/api/admin/pedidos/regularize-physical-delivery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${socToken}` },
      body: JSON.stringify({
        socio_id: socioId,
        tipo_pedido: 'retiro_sede',
        target_status: 'retirado',
        items: [{ productoId: p5.id, cantidad: 1 }],
        physical_delivered_at: new Date(Date.now() - 120_000).toISOString(),
        reason: 'Intento socio',
        evidence_ref: 'SOC-1',
        confirm_occurred: true,
      }),
    });
    assert.equal(rSocNoOrd.status, 403);

    const { error: rpcSocErr } = await sbSoc.rpc('admin_create_and_regularize_physical_delivery', {
      p_socio_id: socioId,
      p_tipo_pedido: 'retiro_sede',
      p_target_status: 'retirado',
      p_items: [{ productoId: p5.id, cantidad: 1 }],
      p_physical_delivered_at: new Date(Date.now() - 120_000).toISOString(),
      p_reason: 'Intento directo socio',
      p_evidence_ref: 'SOC-RPC',
      p_confirm_occurred: true,
    });
    assert.ok(rpcSocErr && /UNAUTHORIZED|42501/i.test(rpcSocErr.message), `Socio RPC debe fallar: ${rpcSocErr?.message}`);

    // 9b) Rechazo para staff (API 403)
    const staffEmail = `stf_${tag}@example.invalid`;
    const staffPass = `Stf_${crypto.randomUUID().slice(0, 8)}!`;
    const { data: stfAuth } = await sb.auth.admin.createUser({
      email: staffEmail, password: staffPass, email_confirm: true, app_metadata: { role: 'staff' },
    });
    createdAuthIds.push(stfAuth.user!.id);
    const { data: exStf } = await sb.from('socios').select('id').eq('auth_user_id', stfAuth.user!.id);
    const staffSocioId = exStf?.[0]?.id || crypto.randomUUID();
    createdSocioIds.push(staffSocioId);
    if (exStf && exStf.length > 0) {
      await sb.from('socios').update({ rol: 'staff', status: 'active', bloqueado: false }).eq('id', staffSocioId);
    } else {
      await sb.from('socios').insert({
        id: staffSocioId, auth_user_id: stfAuth.user!.id, nombre: 'Staff', apellido: tag,
        dni: String(93000000 + Math.floor(Math.random() * 6000000)), email: staffEmail,
        status: 'active', rol: 'staff', bloqueado: false,
      });
    }
    const sbStf = createClient(url, anonKey, { auth: { autoRefreshToken: false, persistSession: false } });
    const { data: stfSign } = await sbStf.auth.signInWithPassword({ email: staffEmail, password: staffPass });
    const rStfNoOrd = await fetch(`${BASE_URL}/api/admin/pedidos/regularize-physical-delivery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${stfSign.session!.access_token}` },
      body: JSON.stringify({
        socio_id: socioId,
        tipo_pedido: 'retiro_sede',
        target_status: 'retirado',
        items: [{ productoId: p5.id, cantidad: 1 }],
        physical_delivered_at: new Date(Date.now() - 120_000).toISOString(),
        reason: 'Intento staff',
        evidence_ref: 'STF-1',
        confirm_occurred: true,
      }),
    });
    assert.equal(rStfNoOrd.status, 403);

    // 9c) Socio sigue bloqueado para pedido ordinario fuera de límite
    const { error: ordBlockErr } = await sbSoc.from('pedidos').insert({
      id: crypto.randomUUID(),
      socio_id: socioId,
      estado: 'pendiente',
      tipo_pedido: 'retiro_sede',
      origen: 'socio',
      created_by_user_id: sAuth.user!.id,
      total: 65000,
      items: [{ productoId: p5.id, productoNombre: p5.nombre, tipo: 'flor', peso_gramos: 5, cantidad: 1, precioUnitario: 65000 }],
    });
    assert.ok(ordBlockErr && /MONTHLY_LIMIT_EXCEEDED/i.test(ordBlockErr.message), `Socio INSERT ordinario debe fallar por límite: ${ordBlockErr?.message}`);

    // 9d) Admin registra entrega física sin pedido previo por encima del límite (25g + 5g = 30g > 20g) con aporte y command_id idempotente
    const noOrdCmdId = crypto.randomUUID();
    const noOrdDeliveredAt = new Date(Date.now() - 90_000).toISOString();
    const rNoOrdOk = await fetch(`${BASE_URL}/api/admin/pedidos/regularize-physical-delivery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({
        socio_id: socioId,
        tipo_pedido: 'retiro_sede',
        target_status: 'retirado',
        items: [{ productoId: p5.id, cantidad: 1 }],
        physical_delivered_at: noOrdDeliveredAt,
        reason: 'Entrega física en sede sin pedido previo en sistema',
        evidence_ref: 'CUADERNO-NO-ORD-01',
        confirm_occurred: true,
        command_id: noOrdCmdId,
        duplicate_reviewed: true,
        payments: [{ monto: 65000, medio_de_pago: 'efectivo', referencia: 'REC-NO-ORD-1' }],
      }),
    });
    assert.equal(rNoOrdOk.status, 200);
    const noOrdJson = await rNoOrdOk.json();
    assert.equal(noOrdJson.regularized, true);
    assert.equal(noOrdJson.idempotent, false);
    assert.equal(noOrdJson.without_prior_order, true);
    assert.equal(noOrdJson.total, 65000);
    assert.equal(noOrdJson.pagos_count, 1);
    assert.equal(noOrdJson.pagos_sum, 65000);
    createdOrderIds.push(noOrdJson.order_id);

    const { data: prodAfterNoOrd } = await sb.from('products').select('stock_disponible').eq('id', p5.id).single();
    assert.equal(Number(prodAfterNoOrd?.stock_disponible), stockBeforeNoOrd - 1);

    const { data: noOrdRow } = await sb
      .from('pedidos')
      .select('estado, total, regularizado_fisicamente, fecha_entrega_efectiva, quota_month_start')
      .eq('id', noOrdJson.order_id)
      .single();
    assert.equal(noOrdRow?.estado, 'retirado');
    assert.equal(Number(noOrdRow?.total), 65000);
    assert.equal(noOrdRow?.regularizado_fisicamente, true);
    assert.ok(noOrdRow?.quota_month_start);

    // 9e) Reintento idempotente con mismo command_id -> no duplica pedido, stock ni pagos
    const rNoOrdRetry = await fetch(`${BASE_URL}/api/admin/pedidos/regularize-physical-delivery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({
        socio_id: socioId,
        tipo_pedido: 'retiro_sede',
        target_status: 'retirado',
        items: [{ productoId: p5.id, cantidad: 1 }],
        physical_delivered_at: noOrdDeliveredAt,
        reason: 'Entrega física en sede sin pedido previo en sistema',
        evidence_ref: 'CUADERNO-NO-ORD-01',
        confirm_occurred: true,
        command_id: noOrdCmdId,
        duplicate_reviewed: true,
        payments: [{ monto: 65000, medio_de_pago: 'efectivo', referencia: 'REC-NO-ORD-1' }],
      }),
    });
    assert.equal(rNoOrdRetry.status, 200);
    const noOrdRetryJson = await rNoOrdRetry.json();
    assert.equal(noOrdRetryJson.idempotent, true);
    assert.equal(noOrdRetryJson.order_id, noOrdJson.order_id);

    const { data: prodAfterRetry } = await sb.from('products').select('stock_disponible').eq('id', p5.id).single();
    assert.equal(Number(prodAfterRetry?.stock_disponible), stockBeforeNoOrd - 1);
    const { data: pagosNoOrd } = await sb.from('pagos').select('id, monto').eq('pedido_id', noOrdJson.order_id);
    assert.equal((pagosNoOrd || []).length, 1);

    // 9f) Prevención de duplicados +-24h con otro command_id sin duplicate_reviewed -> 409
    const rNoOrdDup = await fetch(`${BASE_URL}/api/admin/pedidos/regularize-physical-delivery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({
        socio_id: socioId,
        tipo_pedido: 'retiro_sede',
        target_status: 'retirado',
        items: [{ productoId: p5.id, cantidad: 1 }],
        physical_delivered_at: noOrdDeliveredAt,
        reason: 'Segundo intento sin revisar duplicado',
        evidence_ref: 'CUADERNO-NO-ORD-02',
        confirm_occurred: true,
        command_id: crypto.randomUUID(),
        duplicate_reviewed: false,
      }),
    });
    assert.equal(rNoOrdDup.status, 409);
    console.log('✓ Test 9: Regularización sin pedido previo (límite excedido, rechazo socio/staff, idempotencia, duplicados +-24h, stock/pagos/período) OK');

    // 10. Regularización sin pedido previo: aportes completos, parciales y pendientes sin duplicar stock ni pagos
    const { data: stockStartRow } = await sb.from('products').select('stock_disponible').eq('id', p5.id).single();
    const stockStart10 = Number(stockStartRow?.stock_disponible || 0);

    // 10a) Aporte completo ($65.000 / $65.000)
    const cmdFull = crypto.randomUUID();
    const rFull = await fetch(`${BASE_URL}/api/admin/pedidos/regularize-physical-delivery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({
        socio_id: socioId, tipo_pedido: 'retiro_sede', target_status: 'retirado',
        items: [{ productoId: p5.id, cantidad: 1 }],
        physical_delivered_at: new Date(Date.now() - 80_000).toISOString(),
        reason: 'Prueba aporte completo', evidence_ref: 'PREFLIGHT-FULL',
        confirm_occurred: true, command_id: cmdFull, duplicate_reviewed: true,
        payments: [{ monto: 65000, medio_de_pago: 'efectivo', referencia: 'PF-FULL' }],
      }),
    });
    assert.equal(rFull.status, 200);
    const jFull = await rFull.json();
    createdOrderIds.push(jFull.order_id);
    assert.equal(jFull.total, 65000);
    assert.equal(jFull.pagos_count, 1);
    assert.equal(jFull.pagos_sum, 65000);

    // 10b) Aporte parcial ($30.000 / $65.000 -> saldo $35.000) + reintento idempotente
    const cmdPartial = crypto.randomUUID();
    const rPartial = await fetch(`${BASE_URL}/api/admin/pedidos/regularize-physical-delivery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({
        socio_id: socioId, tipo_pedido: 'retiro_sede', target_status: 'retirado',
        items: [{ productoId: p5.id, cantidad: 1 }],
        physical_delivered_at: new Date(Date.now() - 70_000).toISOString(),
        reason: 'Prueba aporte parcial', evidence_ref: 'PREFLIGHT-PARTIAL',
        confirm_occurred: true, command_id: cmdPartial, duplicate_reviewed: true,
        payments: [{ monto: 30000, medio_de_pago: 'transferencia_galicia', referencia: 'PF-PART' }],
      }),
    });
    assert.equal(rPartial.status, 200);
    const jPartial = await rPartial.json();
    createdOrderIds.push(jPartial.order_id);
    assert.equal(jPartial.total, 65000);
    assert.equal(jPartial.pagos_count, 1);
    assert.equal(jPartial.pagos_sum, 30000);

    const rPartialRetry = await fetch(`${BASE_URL}/api/admin/pedidos/regularize-physical-delivery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({
        socio_id: socioId, tipo_pedido: 'retiro_sede', target_status: 'retirado',
        items: [{ productoId: p5.id, cantidad: 1 }],
        physical_delivered_at: new Date(Date.now() - 70_000).toISOString(),
        reason: 'Prueba aporte parcial', evidence_ref: 'PREFLIGHT-PARTIAL',
        confirm_occurred: true, command_id: cmdPartial, duplicate_reviewed: true,
        payments: [{ monto: 30000, medio_de_pago: 'transferencia_galicia', referencia: 'PF-PART' }],
      }),
    });
    assert.equal(rPartialRetry.status, 200);
    const jPartialRetry = await rPartialRetry.json();
    assert.equal(jPartialRetry.idempotent, true);
    const { data: pagosPartial } = await sb.from('pagos').select('monto').eq('pedido_id', jPartial.order_id);
    assert.equal((pagosPartial || []).length, 1);
    assert.equal(Number(pagosPartial![0].monto), 30000);

    // 10c) Aporte pendiente ($0 / $65.000 -> 0 pagos)
    const rPending = await fetch(`${BASE_URL}/api/admin/pedidos/regularize-physical-delivery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({
        socio_id: socioId, tipo_pedido: 'retiro_sede', target_status: 'retirado',
        items: [{ productoId: p5.id, cantidad: 1 }],
        physical_delivered_at: new Date(Date.now() - 60_000).toISOString(),
        reason: 'Prueba aporte pendiente', evidence_ref: 'PREFLIGHT-PENDING',
        confirm_occurred: true, command_id: crypto.randomUUID(), duplicate_reviewed: true,
        payments: [],
      }),
    });
    assert.equal(rPending.status, 200);
    const jPending = await rPending.json();
    createdOrderIds.push(jPending.order_id);
    assert.equal(jPending.total, 65000);
    assert.equal(jPending.pagos_count, 0);
    assert.equal(jPending.pagos_sum, 0);
    const { data: pagosPending } = await sb.from('pagos').select('id').eq('pedido_id', jPending.order_id);
    assert.equal((pagosPending || []).length, 0);

    // Stock total descontado debe ser exactamente 3 unidades (1 por cada pedido, sin duplicar en retry)
    const { data: stockEndRow } = await sb.from('products').select('stock_disponible').eq('id', p5.id).single();
    assert.equal(Number(stockEndRow?.stock_disponible), stockStart10 - 3);
    console.log('✓ Test 10: Aportes completos, parciales y pendientes en regularización sin pedido previo OK (sin duplicar stock ni pagos)');

    console.log('=== MEJ-LIM-04 FULL INTEGRATION SUITE: ALL PASS ===');
  } finally {
    if (createdOrderIds.length > 0) {
      await sb.from('pagos').delete().in('pedido_id', createdOrderIds);
      await sb.from('pedidos').delete().in('id', createdOrderIds);
    }
    if (createdSocioIds.length > 0) {
      await sb.from('socios').delete().in('id', createdSocioIds);
    }
    if (createdProdIds.length > 0) {
      await sb.from('products').delete().in('id', createdProdIds);
    }
    for (const uid of createdAuthIds) {
      await sb.auth.admin.deleteUser(uid);
    }
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
