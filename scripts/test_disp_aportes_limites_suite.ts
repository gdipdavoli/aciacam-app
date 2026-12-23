import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { getConfiguredProductAporte, resolveOrderTotal, tryGetConfiguredProductAporte } from '../app/lib/order-pricing';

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
  const BASE_URL = process.env.TEST_BASE_URL || 'http://localhost:3002';
  const env = loadIntegrationEnv();
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  assert.ok(url?.includes('uqwuhjxzazsexuvqxmfm'), 'ABORTAR: solo Integration autorizado');
  assert.ok(!url.includes('wfzbkcdmlcrjyrtauccu'), 'ABORTAR: Producción prohibida');

  const sb = createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } });
  const tag = `disp_lim_${Date.now()}`;

  // Save original limite_gramos_max so we always restore it
  const { data: origCfg } = await sb.from('global_configs').select('value').eq('key', 'limite_gramos_max').maybeSingle();
  const origLimitMax = origCfg?.value ?? 40;

  const createdOrderIds: string[] = [];
  const createdSocioIds: string[] = [];
  const createdProdIds: string[] = [];
  const createdAuthIds: string[] = [];

  try {
    // Create synthetic admin & staff users
    const adminEmail = `adm_${tag}@example.invalid`;
    const adminPass = `Adm_${crypto.randomUUID().slice(0, 8)}!`;
    const { data: aAuth, error: aErr } = await sb.auth.admin.createUser({
      email: adminEmail, password: adminPass, email_confirm: true, app_metadata: { role: 'admin' },
    });
    assert.ifError(aErr);
    createdAuthIds.push(aAuth.user!.id);

    const { data: exAdm } = await sb.from('socios').select('id').eq('auth_user_id', aAuth.user!.id);
    const adminSocioId = exAdm?.[0]?.id || crypto.randomUUID();
    createdSocioIds.push(adminSocioId);
    if (exAdm && exAdm.length > 0) {
      await sb.from('socios').update({ rol: 'admin', status: 'active', bloqueado: false }).eq('id', adminSocioId);
    } else {
      await sb.from('socios').insert({
        id: adminSocioId, auth_user_id: aAuth.user!.id, nombre: 'Adm', apellido: tag,
        dni: String(85000000 + Math.floor(Math.random() * 900000)), email: adminEmail,
        rol: 'admin', status: 'active', bloqueado: false,
      });
    }

    const staffEmail = `stf_${tag}@example.invalid`;
    const staffPass = `Stf_${crypto.randomUUID().slice(0, 8)}!`;
    const { data: sAuth, error: sErr } = await sb.auth.admin.createUser({
      email: staffEmail, password: staffPass, email_confirm: true,
    });
    assert.ifError(sErr);
    createdAuthIds.push(sAuth.user!.id);
    const { data: exStf } = await sb.from('socios').select('id').eq('auth_user_id', sAuth.user!.id);
    const staffSocioId = exStf?.[0]?.id || crypto.randomUUID();
    createdSocioIds.push(staffSocioId);
    if (exStf && exStf.length > 0) {
      await sb.from('socios').update({ rol: 'staff', status: 'active', bloqueado: false }).eq('id', staffSocioId);
    } else {
      await sb.from('socios').insert({
        id: staffSocioId, auth_user_id: sAuth.user!.id, nombre: 'Stf', apellido: tag,
        dni: String(86000000 + Math.floor(Math.random() * 900000)), email: staffEmail,
        rol: 'staff', status: 'active', bloqueado: false,
      });
    }

    const sbAdm = createClient(url, anonKey, { auth: { autoRefreshToken: false, persistSession: false } });
    const { data: admSignIn } = await sbAdm.auth.signInWithPassword({ email: adminEmail, password: adminPass });
    const admToken = admSignIn.session!.access_token;
    await sbAdm.auth.setSession({ access_token: admToken, refresh_token: admSignIn.session!.refresh_token });

    const sbStf = createClient(url, anonKey, { auth: { autoRefreshToken: false, persistSession: false } });
    const { data: stfSignIn } = await sbStf.auth.signInWithPassword({ email: staffEmail, password: staffPass });
    const stfToken = stfSignIn.session!.access_token;

    // Unit checks for individual product pricing (no per-gram fallback)
    assert.equal(getConfiguredProductAporte({ nombre: 'Flor 5G', tipo: 'flor', peso_gramos: 5, aporte_unidad: 65000 }), 65000);
    assert.equal(getConfiguredProductAporte({ nombre: 'Gotero', tipo: 'gotero', peso_gramos: 0, aporte_unidad: 25000 }), 25000);
    assert.equal(tryGetConfiguredProductAporte({ nombre: 'Sin Aporte', tipo: 'flor', peso_gramos: 10, aporte_unidad: null, precio: 0 }), null);
    assert.throws(
      () => getConfiguredProductAporte({ nombre: 'Sin Aporte', tipo: 'flor', peso_gramos: 10, aporte_unidad: null, precio: 0 }),
      /Error de configuración/
    );
    assert.equal(
      resolveOrderTotal({ total: 80000, items: [{ productoId: 'x', cantidad: 1 }] }, new Map()),
      80000,
      'Debe preservar total histórico de pedidos existentes'
    );

    const expected5 = 65000;
    const expected10 = 125000;
    const expectedOil = 45000;

    // Create 4 synthetic products: Flor 5g ($65.000), Flor 10g ($125.000), Gotero ($45.000), and Unconfigured ($0/null)
    const { data: p5, error: p5Err } = await sb.from('products').insert({
      nombre: `Flor 5G ${tag}`, tipo: 'flor', categoria: 'Híbrida', descripcion: 'Test',
      peso_gramos: 5, precio: expected5, stock_disponible: 50, activo: true,
    }).select('*').single();
    assert.ifError(p5Err);
    const { data: p10, error: p10Err } = await sb.from('products').insert({
      nombre: `Flor 10G ${tag}`, tipo: 'flor', categoria: 'Sativa', descripcion: 'Test',
      peso_gramos: 10, precio: expected10, stock_disponible: 50, activo: true,
    }).select('*').single();
    assert.ifError(p10Err);
    const { data: pOil, error: pOilErr } = await sb.from('products').insert({
      nombre: `Gotero 30ml ${tag}`, tipo: 'gotero', categoria: 'Aceite', descripcion: 'Test',
      peso_gramos: 0, precio: expectedOil, stock_disponible: 30, activo: true,
    }).select('*').single();
    assert.ifError(pOilErr);
    const { data: pUnconf, error: pUnconfErr } = await sb.from('products').insert({
      nombre: `Sin Aporte ${tag}`, tipo: 'flor', categoria: 'Híbrida', descripcion: 'Test',
      peso_gramos: 10, precio: 0, stock_disponible: 20, activo: true,
    }).select('*').single();
    assert.ifError(pUnconfErr);
    createdProdIds.push(p5.id, p10.id, pOil.id, pUnconf.id);

    // Create synthetic socio (general) & synthetic socio (individual 25g)
    const socioGenId = crypto.randomUUID();
    const socioIndId = crypto.randomUUID();
    createdSocioIds.push(socioGenId, socioIndId);
    await sb.from('socios').insert([
      {
        id: socioGenId, nombre: 'Gen', apellido: tag, dni: String(93000000 + Math.floor(Math.random() * 500000)),
        email: `gen_${tag}@example.invalid`, status: 'active', rol: 'socio', bloqueado: false,
        reprocann_estado: 'vigente', reprocann_fecha_alta: '2025-01-01', reprocann_fecha_vencimiento: '2027-12-31',
        limite_mensual_modo: 'general', limite_mensual_gramos: null,
      },
      {
        id: socioIndId, nombre: 'Ind', apellido: tag, dni: String(94000000 + Math.floor(Math.random() * 500000)),
        email: `ind_${tag}@example.invalid`, status: 'active', rol: 'socio', bloqueado: false,
        reprocann_estado: 'vigente', reprocann_fecha_alta: '2025-01-01', reprocann_fecha_vencimiento: '2027-12-31',
        limite_mensual_modo: 'individual', limite_mensual_gramos: 25,
      },
    ]);

    // --- INC-DISP-04 TESTS ---
    const orderId = crypto.randomUUID();
    createdOrderIds.push(orderId);
    const { error: insErr } = await sbAdm.from('pedidos').insert({
      id: orderId, socio_id: socioGenId, estado: 'pendiente', tipo_pedido: 'retiro_sede',
      origen: 'admin', created_by_user_id: aAuth.user!.id, total: expected5,
      items: [{ productoId: p5.id, productoNombre: p5.nombre, cantidad: 1, peso_gramos: 5, precioUnitario: expected5 }],
    });
    assert.ifError(insErr);

    // Record a partial payment ($30.000) to verify preservation without duplication
    await sb.from('pagos').insert({
      socio_id: socioGenId, pedido_id: orderId, monto: 30000,
      medio_de_pago: 'efectivo', concepto: 'Aporte parcial previo', created_by: aAuth.user!.id,
    });

    // 1) Increase qty (1 -> 2 x Flor 5g)
    const rInc = await fetch(`${BASE_URL}/api/admin/pedidos/${orderId}/items`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({ items: [{ productoId: p5.id, cantidad: 2 }] }),
    });
    assert.equal(rInc.status, 200);
    const dInc = await rInc.json();
    assert.equal(dInc.newTotal, expected5 * 2);
    assert.equal(dInc.pagosSum, 30000);
    assert.equal(dInc.saldoPendiente, expected5 * 2 - 30000);

    // 2) Reduce qty (2 -> 1 x Flor 5g)
    const rDec = await fetch(`${BASE_URL}/api/admin/pedidos/${orderId}/items`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({ items: [{ productoId: p5.id, cantidad: 1 }] }),
    });
    assert.equal(rDec.status, 200);
    const dDec = await rDec.json();
    assert.equal(dDec.newTotal, expected5);
    assert.equal(dDec.saldoPendiente, expected5 - 30000);

    // 3) Substitute product (Flor 5g -> Flor 10g + Gotero)
    const rSub = await fetch(`${BASE_URL}/api/admin/pedidos/${orderId}/items`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({ items: [{ productoId: p10.id, cantidad: 1 }, { productoId: pOil.id, cantidad: 1 }] }),
    });
    assert.equal(rSub.status, 200);
    const dSub = await rSub.json();
    assert.equal(dSub.newTotal, expected10 + expectedOil);
    assert.equal(dSub.saldoPendiente, expected10 + expectedOil - 30000);

    // 4) Unconfigured product (no individual aporte) must fail with 422 configuration error
    const rUnconf = await fetch(`${BASE_URL}/api/admin/pedidos/${orderId}/items`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({ items: [{ productoId: pUnconf.id, cantidad: 1 }] }),
    });
    assert.equal(rUnconf.status, 422);
    const dUnconf = await rUnconf.json();
    assert.match(dUnconf.error, /Error de configuración/i);

    // Verify pagos count is still 1 (not duplicated)
    const { data: pagosCheck } = await sb.from('pagos').select('id, monto').eq('pedido_id', orderId);
    assert.equal((pagosCheck || []).length, 1);
    assert.equal(Number(pagosCheck![0].monto), 30000);
    console.log('✓ INC-DISP-04: Aumento, reducción, sustitución (flor+gotero) y preservación de pagos OK');

    // --- UX-DISP-05 TEST ---
    const rSum = await fetch(`${BASE_URL}/api/socios/${socioGenId}/monthly-dispensation`, {
      headers: { Authorization: `Bearer ${admToken}` },
    });
    assert.equal(rSum.status, 200);
    const sumData = await rSum.json();
    assert.equal(sumData.dispensedGrams, 0);
    assert.equal(sumData.pendingGrams, 10); // orderId has 1x Flor 10g
    console.log('✓ UX-DISP-05: Resumen mensual diferencia dispensado efectivo (0g) y pendiente (10g) OK');

    // Deliver orderId -> terminal state must reject item edits (409)
    const { error: delErr } = await sbAdm.rpc('confirm_order_payment_command', {
      p_command_id: crypto.randomUUID(),
      p_order_id: orderId,
      p_target_status: 'retirado',
      p_payments: [],
      p_actor_id: aAuth.user!.id,
    });
    assert.ifError(delErr);

    const rTerm = await fetch(`${BASE_URL}/api/admin/pedidos/${orderId}/items`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({ items: [{ productoId: p5.id, cantidad: 1 }] }),
    });
    assert.equal(rTerm.status, 409, 'Pedido terminal no debe permitir edición de ítems');
    console.log('✓ INC-DISP-04: Pedido terminal rechazado (409) sin alterar historial OK');

    // --- CFG-LIM-06 TESTS ---
    const rPreview = await fetch(`${BASE_URL}/api/admin/configuracion`, {
      headers: { Authorization: `Bearer ${admToken}` },
    });
    assert.equal(rPreview.status, 200);
    const previewJson = await rPreview.json();
    assert.ok(previewJson.bulkPreview.totalSocios >= 2);
    assert.ok(previewJson.bulkPreview.individualCount >= 1);

    // 1) general_only preserves socioIndId individual limit (25g)
    const rGenOnly = await fetch(`${BASE_URL}/api/admin/configuracion`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({ configs: { limite_gramos_max: 45 }, bulkApplyGeneralLimit: 'general_only' }),
    });
    assert.equal(rGenOnly.status, 200);
    const { data: indAfterGenOnly } = await sb.from('socios').select('limite_mensual_modo, limite_mensual_gramos').eq('id', socioIndId).single();
    assert.equal(indAfterGenOnly!.limite_mensual_modo, 'individual');
    assert.equal(Number(indAfterGenOnly!.limite_mensual_gramos), 25);

    // 2) staff cannot run apply_to_all (403)
    const rStfBulk = await fetch(`${BASE_URL}/api/admin/configuracion`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${stfToken}` },
      body: JSON.stringify({ configs: { limite_gramos_max: 50 }, bulkApplyGeneralLimit: 'apply_to_all' }),
    });
    assert.equal(rStfBulk.status, 403);

    // 3) admin apply_to_all replaces socioIndId individual limit with general
    const rBulkAll = await fetch(`${BASE_URL}/api/admin/configuracion`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({ configs: { limite_gramos_max: 40 }, bulkApplyGeneralLimit: 'apply_to_all' }),
    });
    assert.equal(rBulkAll.status, 200);
    const bulkJson = await rBulkAll.json();
    assert.ok(bulkJson.bulkResult.replacedIndividualCount >= 1);

    const { data: indAfterBulk } = await sb.from('socios').select('limite_mensual_modo, limite_mensual_gramos').eq('id', socioIndId).single();
    assert.equal(indAfterBulk!.limite_mensual_modo, 'general');
    assert.equal(indAfterBulk!.limite_mensual_gramos, null);

    // Confirm historical orderId remained untouched
    const { data: ordHist } = await sb.from('pedidos').select('total, estado').eq('id', orderId).single();
    assert.equal(Number(ordHist!.total), expected10 + expectedOil);
    assert.equal(ordHist!.estado, 'retirado');
    console.log('✓ CFG-LIM-06: Solo límite general, permiso 403 staff, aplicación masiva admin e historial intacto OK');

    console.log('=== INC-DISP-04 + UX-DISP-05 + CFG-LIM-06 SUITE: ALL PASS ===');
  } finally {
    await sb.from('global_configs').upsert({ key: 'limite_gramos_max', value: origLimitMax }, { onConflict: 'key' });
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
