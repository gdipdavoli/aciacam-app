import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { parseMonthlyLimitExceededMessage } from '../app/lib/monthly-dispensation';

function loadIntegrationEnv(): Record<string, string> {
  const candidates = [
    path.join(process.cwd(), '.env.integration.local'),
    path.join('C:\\Users\\gdipd\\Documents\\Proyectos\\aciacam-app', '.env.integration.local'),
  ];
  const envPath = candidates.find((p) => fs.existsSync(p));
  if (!envPath) {
    throw new Error('No se encontró .env.integration.local');
  }
  const out: Record<string, string> = {};
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

function runUnitTests() {
  // 1. Exact Production SQL format (no trailing 'g' on limit) + UTF-8 mojibake
  const prodMsg = 'MONTHLY_LIMIT_EXCEEDED: LÃ­mite mensual vigente excedido (35g dispensados + 10g pedido = 45g > 40)';
  const d1 = parseMonthlyLimitExceededMessage(prodMsg);
  assert.deepEqual(d1, {
    effectiveLimitGrams: 40,
    dispensedGrams: 35,
    orderFlowerGrams: 10,
    projectedDispensedGrams: 45,
    excessGrams: 5,
    availableGrams: 5,
  });

  // 2. Trailing 'g' on limit (legacy/alternate format)
  const legacyMsg = 'MONTHLY_LIMIT_EXCEEDED: Límite mensual vigente excedido (35g dispensados + 10g pedido = 45g > 40g)';
  assert.deepEqual(parseMonthlyLimitExceededMessage(legacyMsg), d1);

  // 3. Already exceeded (45g dispensed + 5g order > 40)
  const alreadyExceeded = parseMonthlyLimitExceededMessage(
    'MONTHLY_LIMIT_EXCEEDED: Límite mensual vigente excedido (45g dispensados + 5g pedido = 50g > 40)'
  );
  assert.deepEqual(alreadyExceeded, {
    effectiveLimitGrams: 40,
    dispensedGrams: 45,
    orderFlowerGrams: 5,
    projectedDispensedGrams: 50,
    excessGrams: 10,
    availableGrams: 0,
  });

  // 4. Individual limit 20g (15g + 10g = 25g > 20)
  const indiv = parseMonthlyLimitExceededMessage(
    'MONTHLY_LIMIT_EXCEEDED: Límite mensual vigente excedido (15g dispensados + 10g pedido = 25g > 20)'
  );
  assert.deepEqual(indiv, {
    effectiveLimitGrams: 20,
    dispensedGrams: 15,
    orderFlowerGrams: 10,
    projectedDispensedGrams: 25,
    excessGrams: 5,
    availableGrams: 5,
  });

  // 5. Decimals
  const dec = parseMonthlyLimitExceededMessage(
    'MONTHLY_LIMIT_EXCEEDED: Límite mensual vigente excedido (17.5g dispensados + 5g pedido = 22.5g > 20)'
  );
  assert.deepEqual(dec, {
    effectiveLimitGrams: 20,
    dispensedGrams: 17.5,
    orderFlowerGrams: 5,
    projectedDispensedGrams: 22.5,
    excessGrams: 2.5,
    availableGrams: 2.5,
  });

  // 6. Unrelated / null / malformed messages must return null (never fake 0/40)
  assert.equal(parseMonthlyLimitExceededMessage(null), null);
  assert.equal(parseMonthlyLimitExceededMessage(''), null);
  assert.equal(parseMonthlyLimitExceededMessage('PAYMENT_ORDER_ALREADY_FINALIZED'), null);
  assert.equal(parseMonthlyLimitExceededMessage('MONTHLY_LIMIT_EXCEEDED: error genérico sin detalle'), null);

  // 7. Transitory limit message format (e.g. 25g ceiling)
  const trans = parseMonthlyLimitExceededMessage(
    'MONTHLY_LIMIT_EXCEEDED: Límite mensual vigente excedido (20g dispensados + 10g pedido = 30g > 25)'
  );
  assert.deepEqual(trans, {
    effectiveLimitGrams: 25,
    dispensedGrams: 20,
    orderFlowerGrams: 10,
    projectedDispensedGrams: 30,
    excessGrams: 5,
    availableGrams: 5,
  });

  // 8. Static regression guards: no silent 0g/40g fallback, error propagation & 4 modal callers complete
  const modalSrc = fs.readFileSync(path.join(process.cwd(), 'app/components/admin/PaymentRegistrationModal.tsx'), 'utf8');
  assert.ok(!modalSrc.includes('dispensedGrams: 0'), 'PaymentRegistrationModal no debe tener fallback silencioso dispensedGrams: 0');
  assert.ok(modalSrc.includes('limitDetailsError'), 'PaymentRegistrationModal debe mostrar error explícito si falla consulta mensual');
  assert.ok(modalSrc.includes('setLimitExceeded(null)') && modalSrc.includes('setShowRegularizeForm(false)'), 'Modal debe reiniciar estado al cerrar');

  const newPageSrc = fs.readFileSync(path.join(process.cwd(), 'app/(dashboard)/admin/orders/new/page.tsx'), 'utf8');
  assert.ok(newPageSrc.includes('preserved.code = err.code') && newPageSrc.includes('preserved.limitDetails = err.limitDetails'), 'new/page.tsx debe preservar code y limitDetails');
  assert.ok(newPageSrc.includes('orderId={pendingOrder?.id}') && newPageSrc.includes('socioId={selectedSocio?.id}'), 'new/page.tsx debe pasar orderId y socioId al modal');

  const adminPageSrc = fs.readFileSync(path.join(process.cwd(), 'app/(dashboard)/admin/page.tsx'), 'utf8');
  assert.ok(adminPageSrc.includes('socioId={paymentModalOrder.socioId}'), 'admin/page.tsx debe pasar socioId al modal');

  const prepPageSrc = fs.readFileSync(path.join(process.cwd(), 'app/(dashboard)/admin/preparacion/page.tsx'), 'utf8');
  assert.ok(prepPageSrc.includes('socioId={paymentModalOrder.socioId}') && prepPageSrc.includes('orderSummary={{'), 'preparacion/page.tsx debe pasar socioId y orderSummary al modal');

  const detailPageSrc = fs.readFileSync(path.join(process.cwd(), 'app/(dashboard)/admin/orders/[id]/page.tsx'), 'utf8');
  assert.ok(detailPageSrc.includes('socioId={order.socioId}'), 'orders/[id]/page.tsx debe pasar socioId al modal');

  console.log('✓ Unit & static regression tests: parseMonthlyLimitExceededMessage + modal callers (8/8 casos) OK');
}

async function runIntegrationTests() {
  const env = loadIntegrationEnv();
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  assert.ok(url && url.includes('uqwuhjxzazsexuvqxmfm'), 'ABORTAR: solo Integration uqwuhjxzazsexuvqxmfm está autorizado');
  assert.ok(!url.includes('wfzbkcdmlcrjyrtauccu'), 'ABORTAR: Producción prohibida');
  assert.ok(serviceKey && anonKey, 'Falta SUPABASE_SERVICE_ROLE_KEY o NEXT_PUBLIC_SUPABASE_ANON_KEY de Integration');

  const sb = createClient(url, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const syntheticTag = `est03_2_e2e_${Date.now()}`;
  const adminEmail = `adm_${syntheticTag}@example.invalid`;
  const adminPassword = `Tmp_${crypto.randomUUID()}!`;
  const { data: authCreated, error: authCreateErr } = await sb.auth.admin.createUser({
    email: adminEmail,
    password: adminPassword,
    email_confirm: true,
    app_metadata: { role: 'admin' },
  });
  assert.ifError(authCreateErr);
  const adminAuthId = authCreated.user!.id;

  const { data: existingAdminRows } = await sb
    .from('socios')
    .select('id')
    .eq('auth_user_id', adminAuthId);

  let adminSocioId: string;
  if (existingAdminRows && existingAdminRows.length > 0) {
    adminSocioId = existingAdminRows[0].id;
    const { error: updErr } = await sb
      .from('socios')
      .update({
        nombre: 'AdminSintético',
        apellido: 'EST032',
        status: 'active',
        rol: 'admin',
        bloqueado: false,
      })
      .eq('id', adminSocioId);
    assert.ifError(updErr);
  } else {
    adminSocioId = crypto.randomUUID();
    const { error: adminSocioErr } = await sb.from('socios').insert({
      id: adminSocioId,
      auth_user_id: adminAuthId,
      nombre: 'AdminSintético',
      apellido: 'EST032',
      dni: String(89000000 + Math.floor(Math.random() * 900000)),
      email: adminEmail,
      status: 'active',
      rol: 'admin',
      bloqueado: false,
      reprocann_estado: 'vigente',
      reprocann_fecha_alta: '2025-01-01',
      reprocann_fecha_vencimiento: '2027-12-31',
    });
    assert.ifError(adminSocioErr);
  }
  const adminSocio = { id: adminSocioId, auth_user_id: adminAuthId };

  const sbUser = createClient(url, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: signInData, error: signInErr } = await sbUser.auth.signInWithPassword({
    email: adminEmail,
    password: adminPassword,
  });
  assert.ifError(signInErr);
  assert.ok(signInData.session?.access_token && signInData.session?.refresh_token, 'Debe obtener sesión');
  await sbUser.auth.setSession({
    access_token: signInData.session.access_token,
    refresh_token: signInData.session.refresh_token,
  });

  // Find an active flor product in Integration (or use stock-safe synthetic product)
  const { data: florProd } = await sb
    .from('products')
    .select('id, nombre, tipo, peso_gramos, stock_disponible')
    .eq('tipo', 'flor')
    .gte('peso_gramos', 5)
    .gte('stock_disponible', 20)
    .limit(1)
    .maybeSingle();

  const createdSocioIds: string[] = [adminSocioId];
  const createdOrderIds: string[] = [];
  let createdProductId: string | null = null;

  try {
    let prodId = florProd?.id;
    let prodName = florProd?.nombre || 'Sintética Flor 5G';
    let prodWeight = Number(florProd?.peso_gramos || 5);

    if (!prodId) {
      const { data: newProd, error: prodErr } = await sb
        .from('products')
        .insert({
          nombre: `Sintética Flor 5G ${syntheticTag}`,
          tipo: 'flor',
          categoria: 'Híbrida',
          descripcion: 'Producto sintético INC-EST-03.2',
          peso_gramos: 5,
          stock_disponible: 100,
          activo: true,
        })
        .select('id, nombre, peso_gramos')
        .single();
      assert.ifError(prodErr);
      prodId = newProd.id;
      prodName = newProd.nombre;
      prodWeight = Number(newProd.peso_gramos);
      createdProductId = prodId;
    }

    // Create synthetic socio (general 40g)
    const socioId = crypto.randomUUID();
    const { error: sErr } = await sb.from('socios').insert({
      id: socioId,
      nombre: 'Sintético',
      apellido: `EST032_${syntheticTag}`,
      dni: String(90000000 + Math.floor(Math.random() * 9000000)),
      email: `${syntheticTag}@example.invalid`,
      status: 'active',
      rol: 'socio',
      bloqueado: false,
      reprocann_estado: 'vigente',
      reprocann_fecha_alta: '2025-01-01',
      reprocann_fecha_vencimiento: '2027-12-31',
      limite_mensual_modo: 'general',
      limite_mensual_gramos: null,
    });
    assert.ifError(sErr);
    createdSocioIds.push(socioId);

    // Helper to insert order
    const qtyFor35 = Math.floor(35 / prodWeight);
    const grams35 = qtyFor35 * prodWeight;
    const qtyFor10 = Math.floor((40 - grams35) / prodWeight) + 1;
    const grams10 = qtyFor10 * prodWeight;

    // 1) Normal delivery within 40g limit (grams35 <= 35g)
    const order1Id = crypto.randomUUID();
    createdOrderIds.push(order1Id);
    const { error: o1Err } = await sbUser.from('pedidos').insert({
      id: order1Id,
      socio_id: socioId,
      estado: 'pendiente',
      tipo_pedido: 'retiro_sede',
      origen: 'admin',
      created_by_user_id: adminAuthId,
      total: 10000 * grams35,
      items: [{ productoId: prodId, productoNombre: prodName, cantidad: qtyFor35, peso_gramos: prodWeight }],
    });
    assert.ifError(o1Err);

    const { error: c1Err } = await sbUser.rpc('confirm_order_payment_command', {
      p_command_id: crypto.randomUUID(),
      p_order_id: order1Id,
      p_target_status: 'retirado',
      p_payments: [{ monto: 10000 * grams35, medio_de_pago: 'efectivo', concepto: 'Test E2E 1' }],
      p_actor_id: adminSocio.auth_user_id || adminSocio.id,
    });
    assert.ifError(c1Err);

    // 2) Second order that pushes total > 40g is blocked at creation by MEJ-LIM-04
    const order2BlockedId = crypto.randomUUID();
    const { error: o2BlockErr } = await sbUser.from('pedidos').insert({
      id: order2BlockedId,
      socio_id: socioId,
      estado: 'pendiente',
      tipo_pedido: 'retiro_sede',
      origen: 'admin',
      created_by_user_id: adminAuthId,
      total: 10000 * grams10,
      items: [{ productoId: prodId, productoNombre: prodName, cantidad: qtyFor10, peso_gramos: prodWeight }],
    });
    assert.ok(o2BlockErr && /MONTHLY_LIMIT_EXCEEDED/i.test(o2BlockErr.message), `Esperaba MONTHLY_LIMIT_EXCEEDED en INSERT, obtuvo: ${o2BlockErr?.message}`);
    const parsed2Create = parseMonthlyLimitExceededMessage(o2BlockErr!.message);
    assert.ok(parsed2Create, `parseMonthlyLimitExceededMessage no pudo parsear en INSERT: ${o2BlockErr!.message}`);
    assert.equal(parsed2Create!.effectiveLimitGrams, 40);
    assert.equal(parsed2Create!.dispensedGrams, grams35);
    assert.equal(parsed2Create!.orderFlowerGrams, grams10);
    assert.equal(parsed2Create!.projectedDispensedGrams, grams35 + grams10);
    assert.equal(parsed2Create!.excessGrams, grams35 + grams10 - 40);
    assert.equal(parsed2Create!.availableGrams, 40 - grams35);
    console.log(`✓ Integration Test 2a: MEJ-LIM-04 bloquea INSERT >40g (${grams35}g + ${grams10}g > 40) OK`);

    // 2b) Pre-existing pending order when limit is later lowered -> confirm_order_payment_command blocks with MONTHLY_LIMIT_EXCEEDED
    const tempHighLimit = grams35 + grams10 + prodWeight;
    await sb.from('socios').update({ limite_mensual_modo: 'individual', limite_mensual_gramos: tempHighLimit }).eq('id', socioId);
    const order2Id = crypto.randomUUID();
    createdOrderIds.push(order2Id);
    const { error: o2Err } = await sbUser.from('pedidos').insert({
      id: order2Id,
      socio_id: socioId,
      estado: 'pendiente',
      tipo_pedido: 'retiro_sede',
      origen: 'admin',
      created_by_user_id: adminAuthId,
      total: 10000 * grams10,
      items: [{ productoId: prodId, productoNombre: prodName, cantidad: qtyFor10, peso_gramos: prodWeight }],
    });
    assert.ifError(o2Err);

    await sb.from('socios').update({ limite_mensual_modo: 'general', limite_mensual_gramos: null }).eq('id', socioId);

    const { error: c2Err } = await sbUser.rpc('confirm_order_payment_command', {
      p_command_id: crypto.randomUUID(),
      p_order_id: order2Id,
      p_target_status: 'retirado',
      p_payments: [{ monto: 10000 * grams10, medio_de_pago: 'transferencia_galicia', concepto: 'Test E2E 2' }],
      p_actor_id: adminSocio.auth_user_id || adminSocio.id,
    });
    assert.ok(c2Err && /MONTHLY_LIMIT_EXCEEDED/i.test(c2Err.message), `Esperaba MONTHLY_LIMIT_EXCEEDED, obtuvo: ${c2Err?.message}`);

    const parsed2 = parseMonthlyLimitExceededMessage(c2Err!.message);
    assert.ok(parsed2, `parseMonthlyLimitExceededMessage no pudo parsear: ${c2Err!.message}`);
    assert.equal(parsed2!.effectiveLimitGrams, 40);
    assert.equal(parsed2!.dispensedGrams, grams35);
    assert.equal(parsed2!.orderFlowerGrams, grams10);
    assert.equal(parsed2!.projectedDispensedGrams, grams35 + grams10);
    assert.equal(parsed2!.excessGrams, grams35 + grams10 - 40);
    assert.equal(parsed2!.availableGrams, 40 - grams35);
    console.log(`✓ Integration Test 2b: MONTHLY_LIMIT_EXCEEDED en entrega (${grams35}g + ${grams10}g > 40) parseado exactamente OK`);

    // 3) Regularize order2Id from pendiente -> retirado with payment + idempotency retry
    const regCmdId = crypto.randomUUID();
await new Promise((r) => setTimeout(r, 1000));
    const regTs = new Date(Date.now() - 200).toISOString();
    const { error: regErr } = await sb.rpc('admin_regularize_physical_delivery', {
      p_order_id: order2Id,
      p_target_status: 'retirado',
      p_physical_delivered_at: regTs,
      p_reason: 'Prueba E2E regularización retiro_sede INC-EST-03.2',
      p_evidence_ref: 'E2E-REG-001',
      p_confirm_occurred: true,
      p_authorizing_admin_id: adminSocio.id,
      p_technical_executor: 'scripts/test_inc_est03_2_unit_and_integration.ts',
      p_command_id: regCmdId,
      p_payments: [{ monto: 10000 * grams10, medio_de_pago: 'efectivo', concepto: 'Aporte regularización E2E' }],
      p_duplicate_reviewed: true,
    });
    assert.ifError(regErr);

    // Retry with same command_id -> idempotent (no duplicate pagos)
    const { error: regRetryErr } = await sb.rpc('admin_regularize_physical_delivery', {
      p_order_id: order2Id,
      p_target_status: 'retirado',
      p_physical_delivered_at: regTs,
      p_reason: 'Prueba E2E regularización retiro_sede INC-EST-03.2',
      p_evidence_ref: 'E2E-REG-001',
      p_confirm_occurred: true,
      p_authorizing_admin_id: adminSocio.id,
      p_technical_executor: 'scripts/test_inc_est03_2_unit_and_integration.ts',
      p_command_id: regCmdId,
      p_payments: [{ monto: 10000 * grams10, medio_de_pago: 'efectivo', concepto: 'Aporte regularización E2E' }],
      p_duplicate_reviewed: true,
    });
    assert.ifError(regRetryErr);

    const { data: pagos2 } = await sb.from('pagos').select('id').eq('pedido_id', order2Id);
    assert.equal((pagos2 || []).length, 1, 'No debe duplicar pagos al reintentar regularización');
    console.log('✓ Integration Test 3: Regularización pendiente -> retirado con aporte e idempotencia OK');

    // 4) Already exceeded (grams35 + grams10 = 45g > 40g) with pre-existing pending order3Id
    await sb.from('socios').update({ limite_mensual_modo: 'individual', limite_mensual_gramos: grams35 + grams10 + prodWeight }).eq('id', socioId);
    const order3Id = crypto.randomUUID();
    createdOrderIds.push(order3Id);
    const { error: o3Err } = await sbUser.from('pedidos').insert({
      id: order3Id,
      socio_id: socioId,
      estado: 'pendiente',
      tipo_pedido: 'retiro_sede',
      origen: 'admin',
      created_by_user_id: adminAuthId,
      total: 10000 * prodWeight,
      items: [{ productoId: prodId, productoNombre: prodName, cantidad: 1, peso_gramos: prodWeight }],
    });
    assert.ifError(o3Err);
    await sb.from('socios').update({ limite_mensual_modo: 'general', limite_mensual_gramos: null }).eq('id', socioId);

    const { error: c3Err } = await sbUser.rpc('confirm_order_payment_command', {
      p_command_id: crypto.randomUUID(),
      p_order_id: order3Id,
      p_target_status: 'retirado',
      p_payments: [],
      p_actor_id: adminSocio.auth_user_id || adminSocio.id,
    });
    assert.ok(c3Err && /MONTHLY_LIMIT_EXCEEDED/i.test(c3Err.message));
    const parsed3 = parseMonthlyLimitExceededMessage(c3Err!.message);
    assert.ok(parsed3);
    assert.equal(parsed3!.availableGrams, 0, 'Saldo disponible debe ser 0 cuando ya excedió');
    assert.equal(parsed3!.excessGrams, grams35 + grams10 + prodWeight - 40);
    console.log('✓ Integration Test 4: Consumo ya excedido (availableGrams = 0) y regularización delivery pendiente -> entregado OK');

    // Regularize order3Id without payments (pendiente)
    await new Promise((r) => setTimeout(r, 1000));
    const { error: reg3Err } = await sb.rpc('admin_regularize_physical_delivery', {
      p_order_id: order3Id,
      p_target_status: 'retirado',
      p_physical_delivered_at: new Date(Date.now() - 200).toISOString(),
      p_reason: 'Prueba E2E regularización sin aporte INC-EST-03.2',
      p_evidence_ref: 'E2E-REG-002',
      p_confirm_occurred: true,
      p_authorizing_admin_id: adminSocio.id,
      p_technical_executor: 'scripts/test_inc_est03_2_unit_and_integration.ts',
      p_command_id: crypto.randomUUID(),
      p_payments: [],
      p_duplicate_reviewed: true,
    });
    assert.ifError(reg3Err);

    // 5) Individual limit 20g socio
    const socio20Id = crypto.randomUUID();
    createdSocioIds.push(socio20Id);
    const { error: s20Err } = await sb.from('socios').insert({
      id: socio20Id,
      nombre: 'Sintético20g',
      apellido: `EST032_${syntheticTag}`,
      dni: String(91000000 + Math.floor(Math.random() * 8000000)),
      email: `${syntheticTag}_20g@example.invalid`,
      status: 'active',
      rol: 'socio',
      bloqueado: false,
      reprocann_estado: 'vigente',
      reprocann_fecha_alta: '2025-01-01',
      reprocann_fecha_vencimiento: '2027-12-31',
      limite_mensual_modo: 'individual',
      limite_mensual_gramos: 20,
    });
    assert.ifError(s20Err);

    const qty15 = Math.max(1, Math.floor(15 / prodWeight));
    const grams15 = qty15 * prodWeight;
    const qtyForOver20 = Math.floor((20 - grams15) / prodWeight) + 1;
    const gramsOver20 = qtyForOver20 * prodWeight;
    const o20a = crypto.randomUUID();
    const o20b = crypto.randomUUID();
    createdOrderIds.push(o20a, o20b);

    const { error: o20aErr } = await sbUser.from('pedidos').insert({
      id: o20a,
      socio_id: socio20Id,
      estado: 'pendiente',
      tipo_pedido: 'retiro_sede',
      origen: 'admin',
      created_by_user_id: adminAuthId,
      total: 10000 * grams15,
      items: [{ productoId: prodId, productoNombre: prodName, cantidad: qty15, peso_gramos: prodWeight }],
    });
    assert.ifError(o20aErr);

    const { error: c20aErr } = await sbUser.rpc('confirm_order_payment_command', {
      p_command_id: crypto.randomUUID(),
      p_order_id: o20a,
      p_target_status: 'retirado',
      p_payments: [],
      p_actor_id: adminSocio.auth_user_id || adminSocio.id,
    });
    assert.ifError(c20aErr);

    // Block at INSERT under 20g limit
    const { error: o20bBlockErr } = await sbUser.from('pedidos').insert({
      id: o20b,
      socio_id: socio20Id,
      estado: 'pendiente',
      tipo_pedido: 'retiro_sede',
      origen: 'admin',
      created_by_user_id: adminAuthId,
      total: 10000 * gramsOver20,
      items: [{ productoId: prodId, productoNombre: prodName, cantidad: qtyForOver20, peso_gramos: prodWeight }],
    });
    assert.ok(o20bBlockErr && /MONTHLY_LIMIT_EXCEEDED/i.test(o20bBlockErr.message), `Esperaba MONTHLY_LIMIT_EXCEEDED en INSERT 20g, obtuvo: ${o20bBlockErr?.message}`);
    const parsed20Create = parseMonthlyLimitExceededMessage(o20bBlockErr!.message);
    assert.ok(parsed20Create);
    assert.equal(parsed20Create!.effectiveLimitGrams, 20);
    assert.equal(parsed20Create!.dispensedGrams, grams15);
    assert.equal(parsed20Create!.orderFlowerGrams, gramsOver20);

    // Also verify delivery block when pending order pre-existed
    await sb.from('socios').update({ limite_mensual_gramos: grams15 + gramsOver20 }).eq('id', socio20Id);
    const { error: o20bErr } = await sbUser.from('pedidos').insert({
      id: o20b,
      socio_id: socio20Id,
      estado: 'pendiente',
      tipo_pedido: 'retiro_sede',
      origen: 'admin',
      created_by_user_id: adminAuthId,
      total: 10000 * gramsOver20,
      items: [{ productoId: prodId, productoNombre: prodName, cantidad: qtyForOver20, peso_gramos: prodWeight }],
    });
    assert.ifError(o20bErr);
    await sb.from('socios').update({ limite_mensual_gramos: 20 }).eq('id', socio20Id);

    const { error: c20bErr } = await sbUser.rpc('confirm_order_payment_command', {
      p_command_id: crypto.randomUUID(),
      p_order_id: o20b,
      p_target_status: 'retirado',
      p_payments: [],
      p_actor_id: adminSocio.auth_user_id || adminSocio.id,
    });
    assert.ok(c20bErr && /MONTHLY_LIMIT_EXCEEDED/i.test(c20bErr.message));
    const parsed20 = parseMonthlyLimitExceededMessage(c20bErr!.message);
    assert.ok(parsed20);
    assert.equal(parsed20!.effectiveLimitGrams, 20);
    assert.equal(parsed20!.dispensedGrams, grams15);
    assert.equal(parsed20!.orderFlowerGrams, gramsOver20);
    console.log(`✓ Integration Test 5: Límite individual 20g (${grams15}g + ${gramsOver20}g > 20) OK`);
  } finally {
    // Cleanup synthetic records from Integration
    if (createdOrderIds.length > 0) {
      await sb.from('pagos').delete().in('pedido_id', createdOrderIds);
      await sb.from('pedidos').delete().in('id', createdOrderIds);
    }
    if (createdSocioIds.length > 0) {
      await sb.from('socios').delete().in('id', createdSocioIds);
    }
    if (createdProductId) {
      await sb.from('products').delete().eq('id', createdProductId);
    }
    await sb.auth.admin.deleteUser(adminAuthId);
  }
}

async function main() {
  runUnitTests();
  await runIntegrationTests();
  console.log('=== INC-EST-03.2 UNIT + INTEGRATION SUITE: ALL PASS ===');
}

main().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
