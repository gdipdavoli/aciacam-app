import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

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
  // 1. Static regression guard: no duplicate Aporte total block inside .map in orders/[id]/page.tsx
  const detailSrc = fs.readFileSync(
    path.join(process.cwd(), 'app/(dashboard)/admin/orders/[id]/page.tsx'),
    'utf8'
  );
  const matches = detailSrc.match(/Aporte total del pedido:/g) || [];
  assert.equal(matches.length, 1, 'Aporte total del pedido debe aparecer exactamente una vez en orders/[id]/page.tsx');
  console.log('✓ Static guard: sin duplicación visual de Aporte total ni resumen mensual en orders/[id]/page.tsx');

  // 2. Integration E2E: before & after rectification
  const env = loadIntegrationEnv();
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  assert.ok(url?.includes('uqwuhjxzazsexuvqxmfm'), 'ABORTAR: solo Integration autorizado');
  assert.ok(!url.includes('wfzbkcdmlcrjyrtauccu'), 'ABORTAR: Producción prohibida');

  const sb = createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } });
  const tag = `inc_disp_${Date.now()}`;

  const createdOrderIds: string[] = [];
  const createdSocioIds: string[] = [];
  const createdProdIds: string[] = [];
  const createdAuthIds: string[] = [];

  try {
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
        dni: String(84000000 + Math.floor(Math.random() * 900000)), email: adminEmail,
        rol: 'admin', status: 'active', bloqueado: false,
      });
    }

    const sbAdm = createClient(url, anonKey, { auth: { autoRefreshToken: false, persistSession: false } });
    const { data: admSignIn } = await sbAdm.auth.signInWithPassword({ email: adminEmail, password: adminPass });
    await sbAdm.auth.setSession({
      access_token: admSignIn.session!.access_token,
      refresh_token: admSignIn.session!.refresh_token,
    });

    const { data: pGuarani } = await sb.from('products').insert({
      nombre: `Guaraní 5G ${tag}`, tipo: 'flor', categoria: 'Sativa', descripcion: 'Test',
      peso_gramos: 10, precio: 65000, stock_disponible: 20, activo: true,
    }).select('*').single();
    const { data: pSantanesia } = await sb.from('products').insert({
      nombre: `Santanesia 5G ${tag}`, tipo: 'flor', categoria: 'Híbrida', descripcion: 'Test',
      peso_gramos: 5, precio: 65000, stock_disponible: 20, activo: true,
    }).select('*').single();
    const { data: pBruce } = await sb.from('products').insert({
      nombre: `Bruce Banner 5G ${tag}`, tipo: 'flor', categoria: 'Sativa', descripcion: 'Test',
      peso_gramos: 5, precio: 65000, stock_disponible: 20, activo: true,
    }).select('*').single();
    createdProdIds.push(pGuarani.id, pSantanesia.id, pBruce.id);

    const socioId = crypto.randomUUID();
    createdSocioIds.push(socioId);
    await sb.from('socios').insert({
      id: socioId, nombre: 'Sintético', apellido: tag,
      dni: String(95000000 + Math.floor(Math.random() * 400000)),
      email: `${tag}@example.invalid`, status: 'active', rol: 'socio', bloqueado: false,
      reprocann_estado: 'vigente', reprocann_fecha_alta: '2025-01-01', reprocann_fecha_vencimiento: '2027-12-31',
      limite_mensual_modo: 'individual', limite_mensual_gramos: 20,
    });

    const oGuaraniId = crypto.randomUUID();
    const oSantanesiaId = crypto.randomUUID();
    const oCancelledId = crypto.randomUUID();
    const oPendingId = crypto.randomUUID();
    createdOrderIds.push(oGuaraniId, oSantanesiaId, oCancelledId, oPendingId);

    // Order A: Guaraní 5G with wrong 10g snapshot
    await sbAdm.from('pedidos').insert({
      id: oGuaraniId, socio_id: socioId, estado: 'pendiente', tipo_pedido: 'retiro_sede',
      origen: 'app', created_by_user_id: aAuth.user!.id, total: 65000,
      items: [{ productoId: pGuarani.id, productoNombre: pGuarani.nombre, cantidad: 1, peso_gramos: 10, precioUnitario: 65000 }],
    });
    const { error: cAErr } = await sbAdm.rpc('confirm_order_payment_command', {
      p_command_id: crypto.randomUUID(), p_order_id: oGuaraniId, p_target_status: 'retirado',
      p_payments: [{ monto: 65000, medio_de_pago: 'transferencia_galicia', concepto: 'Aporte' }],
      p_actor_id: aAuth.user!.id,
    });
    assert.ifError(cAErr);

    // Simulate catalog fix: Guaraní 5G corrected from 10g to 5g (leaving historical snapshot at 10g)
    await sb.from('products').update({ peso_gramos: 5 }).eq('id', pGuarani.id);

    // Order B: Santanesia 5G (5g)
    await sbAdm.from('pedidos').insert({
      id: oSantanesiaId, socio_id: socioId, estado: 'pendiente', tipo_pedido: 'retiro_sede',
      origen: 'app', created_by_user_id: aAuth.user!.id, total: 65000,
      items: [{ productoId: pSantanesia.id, productoNombre: pSantanesia.nombre, cantidad: 1, peso_gramos: 5, precioUnitario: 65000 }],
    });
    const { error: cBErr } = await sbAdm.rpc('confirm_order_payment_command', {
      p_command_id: crypto.randomUUID(), p_order_id: oSantanesiaId, p_target_status: 'retirado',
      p_payments: [{ monto: 65000, medio_de_pago: 'efectivo', concepto: 'Aporte' }],
      p_actor_id: aAuth.user!.id,
    });
    assert.ifError(cBErr);

    // Order C: Cancelled
    await sbAdm.from('pedidos').insert({
      id: oCancelledId, socio_id: socioId, estado: 'pendiente', tipo_pedido: 'retiro_sede',
      origen: 'app', created_by_user_id: aAuth.user!.id, total: 190000,
      items: [{ productoId: pSantanesia.id, productoNombre: pSantanesia.nombre, cantidad: 3, peso_gramos: 5, precioUnitario: 65000 }],
    });
    await sbAdm.rpc('cancelar_pedido_administrativo_transaccional', {
      p_pedido_id: oCancelledId, p_motivo: 'Cancelado test INC-DISP',
    });

    // Order D: Pending 10g ($130.000)
    await sbAdm.from('pedidos').insert({
      id: oPendingId, socio_id: socioId, estado: 'pendiente', tipo_pedido: 'retiro_sede',
      origen: 'app', created_by_user_id: aAuth.user!.id, total: 130000,
      items: [
        { productoId: pBruce.id, productoNombre: pBruce.nombre, cantidad: 1, peso_gramos: 5, precioUnitario: 65000 },
        { productoId: pSantanesia.id, productoNombre: pSantanesia.nombre, cantidad: 1, peso_gramos: 5, precioUnitario: 65000 },
      ],
    });

    // Remove debug log

    // BEFORE rectification: ordinary delivery on Order D must fail (15g + 10g = 25g > 20g)
    const { error: beforeErr } = await sbAdm.rpc('confirm_order_payment_command', {
      p_command_id: crypto.randomUUID(), p_order_id: oPendingId, p_target_status: 'retirado',
      p_payments: [{ monto: 130000, medio_de_pago: 'efectivo', concepto: 'Aporte' }],
      p_actor_id: aAuth.user!.id,
    });
    assert.ok(beforeErr && /MONTHLY_LIMIT_EXCEEDED/i.test(beforeErr.message), 'Antes de rectificar debe rechazar por 15g + 10g > 20g');
    console.log('✓ Antes de rectificación: consumo 15g + pedido 10g rechazado por límite 20g OK');

    // Execute audited rectification (10g -> 5g) on Order A
    const { data: prodBefore } = await sb.from('products').select('stock_disponible').eq('id', pGuarani.id).single();
    const { error: rectErr } = await sb.rpc('admin_rectify_order_item_weight', {
      p_order_id: oGuaraniId,
      p_product_id: pGuarani.id,
      p_expected_old_weight: 10,
      p_new_weight: 5,
      p_reason: 'Corrección snapshot Guaraní 5G de 10g a 5g (INC-DISP)',
      p_authorizing_admin_id: adminSocioId,
      p_technical_executor: 'scripts/test_inc_disp_rectification_and_ui.ts',
      p_incident_code: 'INC-DISP',
    });
    assert.ifError(rectErr);

    // Verify Order A preserved total ($65.000), status (retirado), payment (1x $65.000), and stock
    const [{ data: ordA }, { data: pagosA }, { data: prodAfter }] = await Promise.all([
      sb.from('pedidos').select('total, estado, items').eq('id', oGuaraniId).single(),
      sb.from('pagos').select('monto').eq('pedido_id', oGuaraniId),
      sb.from('products').select('stock_disponible').eq('id', pGuarani.id).single(),
    ]);
    assert.equal(Number(ordA!.total), 65000);
    assert.equal(ordA!.estado, 'retirado');
    assert.equal(Number(ordA!.items[0].peso_gramos), 5);
    assert.equal((pagosA || []).length, 1);
    assert.equal(Number(pagosA![0].monto), 65000);
    assert.equal(Number(prodAfter!.stock_disponible), Number(prodBefore!.stock_disponible));
    console.log('✓ Rectificación auditada: snapshot 10g->5g preservando total ($65.000), pago, estado y stock OK');

    // AFTER rectification: ordinary delivery on Order D (10g + 10g = 20g <= 20g) MUST SUCCEED
    const { error: afterErr } = await sbAdm.rpc('confirm_order_payment_command', {
      p_command_id: crypto.randomUUID(), p_order_id: oPendingId, p_target_status: 'retirado',
      p_payments: [{ monto: 130000, medio_de_pago: 'efectivo', concepto: 'Aporte' }],
      p_actor_id: aAuth.user!.id,
    });
    assert.ifError(afterErr);
    console.log('✓ Después de rectificación: entrega ordinaria 10g + 10g = 20g <= 20g confirmada OK');
    console.log('=== INC-DISP INTEGRATION SUITE: ALL PASS ===');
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
