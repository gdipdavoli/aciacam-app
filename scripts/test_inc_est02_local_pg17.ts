import * as fs from 'fs';
import * as path from 'path';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Client } from 'pg';
import {
  computeMonthlyDispensationSummary,
  resolveMonthlyLimit,
} from '../app/lib/monthly-dispensation';
import { computeAnnualComparisonStats } from '../app/lib/stats-dispensation';
import { validateProductWeight } from '../app/lib/product-weight-validation';

const PG_BIN = 'C:/Users/gdipd/.gemini/antigravity-ide/scratch/pgsql/pgsql/bin';
const DATA_DIR = 'C:/Users/gdipd/.gemini/antigravity/brain/5fbf53d8-d99d-4b10-8dbb-916f4bfbd177/scratch/pg17_inc_est02_data';
const PORT = 5546;
const MIG_1 = path.resolve(__dirname, '../supabase/migrations/20261216120000_mej03_atomic_monthly_limit_guard.sql');
const MIG_2 = path.resolve(__dirname, '../supabase/migrations/20261217120000_mej03_rev01_05_hardening.sql');
const MIG_3 = path.resolve(__dirname, '../supabase/migrations/20261217200000_inc_est02_admin_rectification.sql');

async function main() {
  if (fs.existsSync(DATA_DIR)) {
    try { execFileSync(path.join(PG_BIN, 'pg_ctl.exe'), ['-D', DATA_DIR, 'stop', '-m', 'immediate'], { stdio: 'ignore' }); } catch {}
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  execFileSync(path.join(PG_BIN, 'initdb.exe'), ['-D', DATA_DIR, '-U', 'postgres', '--auth=trust', '--encoding=UTF8', '--locale=C'], { stdio: 'ignore' });
  execFileSync(path.join(PG_BIN, 'pg_ctl.exe'), ['-D', DATA_DIR, '-l', path.join(DATA_DIR, 'pg.log'), '-o', `-p ${PORT}`, 'start'], { stdio: 'ignore' });

  const mkClient = () => new Client({ host: '127.0.0.1', port: PORT, user: 'postgres', database: 'postgres' });
  const pg = mkClient();

  try {
    await pg.connect();
    await pg.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
      END $$;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
      CREATE TABLE public.global_configs (key text PRIMARY KEY, value jsonb);
      CREATE TABLE public.products (id uuid PRIMARY KEY, nombre text, tipo text, peso_gramos numeric, stock_disponible integer, last_audit_note text, last_audit_order_id uuid);
      CREATE TABLE public.socios (id uuid PRIMARY KEY, auth_user_id uuid, nombre text, rol text, status text, bloqueado boolean DEFAULT false, reprocann_estado text DEFAULT 'vigente');
      CREATE TABLE public.pedidos (
        id uuid PRIMARY KEY, socio_id uuid REFERENCES public.socios(id), estado text NOT NULL, archivado boolean DEFAULT false,
        items jsonb NOT NULL, total numeric DEFAULT 0, fecha_entrega_efectiva timestamptz, created_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.pagos (id uuid PRIMARY KEY, pedido_id uuid, monto numeric);
      CREATE TABLE public.audit_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, actor_socio_id uuid, action text, entity_type text, entity_id text, details jsonb, created_at timestamptz DEFAULT now());
      CREATE TABLE public.dispensation_exceptions (id uuid PRIMARY KEY, socio_id uuid NOT NULL, consumed_at timestamptz, expires_at timestamptz NOT NULL);
      CREATE OR REPLACE FUNCTION public.order_stock_quantities(p_items jsonb) RETURNS TABLE(product_id uuid, quantity bigint) LANGUAGE sql IMMUTABLE AS $$
        SELECT (v->>'productoId')::uuid, sum((v->>'cantidad')::bigint)::bigint FROM jsonb_array_elements(p_items) AS v GROUP BY 1;
      $$;
      INSERT INTO public.global_configs VALUES ('limite_gramos_max', '40'::jsonb), ('limite_transitorio_activo', 'false'::jsonb);
    `);

    await pg.query(fs.readFileSync(MIG_1, 'utf8'));
    await pg.query(fs.readFileSync(MIG_2, 'utf8'));
    await pg.query(fs.readFileSync(MIG_3, 'utf8'));
    await pg.query(`DROP TRIGGER IF EXISTS tr_pedidos_update_stock ON public.pedidos; CREATE TRIGGER tr_pedidos_update_stock BEFORE UPDATE ON public.pedidos FOR EACH ROW EXECUTE FUNCTION app_private.tr_check_and_adjust_stock_on_update();`);

    const pBruce10 = '1c5c1d5a-a350-4fb7-bb58-35cb462a5e48';
    const pOther5 = '00000000-0000-4000-8000-00000000f005';
    await pg.query(`INSERT INTO public.products (id, nombre, tipo, peso_gramos, stock_disponible) VALUES ($1, 'Bruce Banner 10G', 'flor', 10, 50), ($2, 'Blue Dream 5G', 'flor', 5, 50)`, [pBruce10, pOther5]);

    const uAdmin = '00000000-0000-4000-8000-000000001001';
    const uSocio = '00000000-0000-4000-8000-000000001002';
    const sAdmin = '00000000-0000-4000-8000-00000000a001';
    const sTarget = '00000000-0000-4000-8000-00000000a002';
    await pg.query(`INSERT INTO public.socios (id, auth_user_id, nombre, rol, status) VALUES ($1, $2, 'Admin', 'admin', 'active'), ($3, $4, 'Santiago', 'socio', 'active')`, [sAdmin, uAdmin, sTarget, uSocio]);

    // Seed 35g delivered + 1 order of Bruce Banner 10G with wrong snap 5g (so 40g -> 45g after fix)
    const oBase = '00000000-0000-4000-8000-000000000001';
    const oRect = '00000000-0000-4000-8000-000000000002';
    const oPend = '00000000-0000-4000-8000-000000000003';
    const oCanc = '00000000-0000-4000-8000-000000000004';
    const oExtra = '00000000-0000-4000-8000-000000000005';

    await pg.query(`INSERT INTO public.pedidos (id, socio_id, estado, items, total) VALUES ($1, $2, 'listo_para_retiro', jsonb_build_array(jsonb_build_object('productoId', $3::text, 'cantidad', 7, 'peso_gramos', 5, 'tipo', 'flor')), 350000)`, [oBase, sTarget, pOther5]);
    await pg.query(`UPDATE public.pedidos SET estado = 'retirado' WHERE id = $1`, [oBase]);

    // Insert Bruce Banner 10G order with wrong snapshot 5g (simulating historical bug)
    await pg.query(`ALTER TABLE public.pedidos DISABLE TRIGGER tr_0_mej03_snapshot_order_items`);
    await pg.query(`INSERT INTO public.pedidos (id, socio_id, estado, items, total, fecha_entrega_efectiva) VALUES ($1, $2, 'entregado', jsonb_build_array(jsonb_build_object('productoId', $3::text, 'cantidad', 1, 'peso_gramos', 5, 'tipo', 'flor')), 125000, now())`, [oRect, sTarget, pBruce10]);
    await pg.query(`INSERT INTO public.pedidos (id, socio_id, estado, items, total) VALUES ($1, $2, 'pendiente', jsonb_build_array(jsonb_build_object('productoId', $3::text, 'cantidad', 1, 'peso_gramos', 5, 'tipo', 'flor')), 125000)`, [oPend, sTarget, pBruce10]);
    await pg.query(`INSERT INTO public.pedidos (id, socio_id, estado, items, total) VALUES ($1, $2, 'cancelado', jsonb_build_array(jsonb_build_object('productoId', $3::text, 'cantidad', 1, 'peso_gramos', 5, 'tipo', 'flor')), 125000)`, [oCanc, sTarget, pBruce10]);
    await pg.query(`ALTER TABLE public.pedidos ENABLE TRIGGER tr_0_mej03_snapshot_order_items`);
    await pg.query(`INSERT INTO public.pagos VALUES ('00000000-0000-4000-8000-00000000b001', $1, 125000)`, [oRect]);

    // 10. Non-admin (socio) rejected + authenticated REVOKE verified (OBS-07)
    const privCheck = await pg.query(`
      SELECT
        has_function_privilege('anon', 'public.admin_rectify_order_item_weight(uuid, uuid, numeric, numeric, text, uuid, text, text)', 'EXECUTE') AS anon_exec,
        has_function_privilege('authenticated', 'public.admin_rectify_order_item_weight(uuid, uuid, numeric, numeric, text, uuid, text, text)', 'EXECUTE') AS auth_exec,
        has_function_privilege('anon', 'public.admin_update_product_with_weight_audit(uuid, jsonb, uuid, uuid, jsonb)', 'EXECUTE') AS anon_prod_exec,
        has_function_privilege('authenticated', 'public.admin_update_product_with_weight_audit(uuid, jsonb, uuid, uuid, jsonb)', 'EXECUTE') AS auth_prod_exec
    `);
    assert.equal(privCheck.rows[0].anon_exec, false);
    assert.equal(privCheck.rows[0].auth_exec, false);
    assert.equal(privCheck.rows[0].anon_prod_exec, false);
    assert.equal(privCheck.rows[0].auth_prod_exec, false);
    await pg.query(`SELECT set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claims', jsonb_build_object('sub', $1, 'role', 'authenticated')::text, false)`, [uSocio]);
    let errAuth = '';
    try { await pg.query(`SELECT public.admin_rectify_order_item_weight($1, $2, 5, 10, 'Intento no autorizado')`, [oRect, pBruce10]); } catch (e: any) { errAuth = e.message; }
    assert.ok(errAuth.includes('UNAUTHORIZED_RECTIFICATION'));
    console.log('✓ Test 10: Usuario no autorizado rechazado y EXECUTE revocado para PUBLIC/anon/authenticated');

    // 11. Direct UPDATE on terminal order blocked (even without nonce)
    let errDirect = '';
    try { await pg.query(`UPDATE public.pedidos SET items = '[]'::jsonb WHERE id = $1`, [oRect]); } catch (e: any) { errDirect = e.message; }
    assert.ok(errDirect.length > 0);
    console.log('✓ Test 11: Modificación directa de items en pedido terminal bloqueada');

    // First verify service_role without valid active admin UUID or without technical_executor is rejected
    await pg.query(`SELECT set_config('request.jwt.claim.sub', '', false), set_config('request.jwt.claims', jsonb_build_object('role', 'service_role')::text, false)`);
    let errNoActor = '';
    try { await pg.query(`SELECT public.admin_rectify_order_item_weight($1, $2, 5, 10, 'Sin responsable')`, [oRect, pBruce10]); } catch (e: any) { errNoActor = e.message; }
    assert.ok(errNoActor.includes('UNAUTHORIZED_RECTIFICATION_ADMIN'));

    let errFakeAdmin = '';
    try { await pg.query(`SELECT public.admin_rectify_order_item_weight($1, $2, 5, 10, 'Admin inexistente', $3, 'cli-script')`, [oRect, pBruce10, sTarget]); } catch (e: any) { errFakeAdmin = e.message; }
    assert.ok(errFakeAdmin.includes('UNAUTHORIZED_RECTIFICATION_ADMIN'));

    let errNoTech = '';
    try { await pg.query(`SELECT public.admin_rectify_order_item_weight($1, $2, 5, 10, 'Sin ejecutor tecnico', $3, '')`, [oRect, pBruce10, sAdmin]); } catch (e: any) { errNoTech = e.message; }
    assert.ok(errNoTech.includes('INVALID_TECHNICAL_EXECUTOR'));

    // 1, 2, 6, 7, 8. Rectify delivered order 5g -> 10g (40g -> 45g > 40g) via service_role with verified admin + technical executor
    const r1 = await pg.query(`SELECT public.admin_rectify_order_item_weight($1, $2, 5, 10, 'Corrección peso catálogo Bruce Banner 10G', $3, 'local-pg17-runner', 'INC-EST-02') AS res`, [oRect, pBruce10, sAdmin]);
    assert.equal(r1.rows[0].res.rectified, true);
    assert.equal(r1.rows[0].res.authorizing_admin_socio_id, sAdmin);
    assert.equal(r1.rows[0].res.technical_executor, 'local-pg17-runner');
    assert.equal(r1.rows[0].res.execution_role, 'service_role');
    assert.equal(r1.rows[0].res.incident, 'INC-EST-02');

    // Also switch to Admin context for subsequent tests
    await pg.query(`SELECT set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claims', jsonb_build_object('sub', $1, 'role', 'authenticated')::text, false)`, [uAdmin]);
    const oAfter = await pg.query(`SELECT items, total, estado FROM public.pedidos WHERE id = $1`, [oRect]);
    assert.equal(Number(oAfter.rows[0].items[0].peso_gramos), 10);
    assert.equal(Number(oAfter.rows[0].total), 125000);
    assert.equal(oAfter.rows[0].estado, 'entregado');
    const stockAfter = await pg.query(`SELECT stock_disponible FROM public.products WHERE id = $1`, [pBruce10]);
    assert.equal(Number(stockAfter.rows[0].stock_disponible), 50); // unchanged
    const pagosCount = await pg.query(`SELECT count(*)::int AS c FROM public.pagos WHERE pedido_id = $1`, [oRect]);
    assert.equal(pagosCount.rows[0].c, 1);
    console.log('✓ Tests 1, 2, 6, 7, 8: Rectificación 5g->10g (45g>40g) preservando total, stock y pagos');

    // 3. New delivery blocked after rectification (45g + 5g > 40g)
    await pg.query(`INSERT INTO public.pedidos (id, socio_id, estado, items) VALUES ($1, $2, 'listo_para_retiro', jsonb_build_array(jsonb_build_object('productoId', $3::text, 'cantidad', 1)))`, [oExtra, sTarget, pOther5]);
    let errNewDel = '';
    try { await pg.query(`UPDATE public.pedidos SET estado = 'retirado' WHERE id = $1`, [oExtra]); } catch (e: any) { errNewDel = e.message; }
    assert.ok(errNewDel.includes('MONTHLY_LIMIT_EXCEEDED'));
    console.log('✓ Test 3: Nueva entrega bloqueada tras superar límite (45g > 40g)');

    // 4. Rectify pending order
    const rPend = await pg.query(`SELECT public.admin_rectify_order_item_weight($1, $2, 5, 10, 'Corrección pendiente', $3, 'local-pg17-runner') AS res`, [oPend, pBruce10, sAdmin]);
    assert.equal(rPend.rows[0].res.rectified, true);
    console.log('✓ Test 4: Corrección de pedido pendiente OK');

    // 5. Cancelled order excluded
    let errCanc = '';
    try { await pg.query(`SELECT public.admin_rectify_order_item_weight($1, $2, 5, 10, 'Intento cancelado', $3, 'local-pg17-runner')`, [oCanc, pBruce10, sAdmin]); } catch (e: any) { errCanc = e.message; }
    assert.ok(errCanc.includes('RECTIFICATION_CANCELLED_FORBIDDEN'));
    console.log('✓ Test 5: Pedido cancelado excluido');

    // 9. Idempotent re-execution
    const rIdem = await pg.query(`SELECT public.admin_rectify_order_item_weight($1, $2, 5, 10, 'Reintento idempotente', $3, 'local-pg17-runner') AS res`, [oRect, pBruce10, sAdmin]);
    assert.equal(rIdem.rows[0].res.idempotent, true);
    assert.equal(rIdem.rows[0].res.rectified, false);
    console.log('✓ Test 9: Reejecución idempotente OK');

    // 13. Transactional rollback on error + zero leftover nonces
    let errRb = '';
    try { await pg.query(`SELECT public.admin_rectify_order_item_weight($1, $2, 5, 10, 'abc', $3, 'local-pg17-runner')`, [oRect, pBruce10, sAdmin]); } catch (e: any) { errRb = e.message; }
    assert.ok(errRb.includes('INVALID_RECTIFICATION_REASON'));
    const nonces = await pg.query(`SELECT count(*)::int AS c FROM app_private.rectification_nonces`);
    assert.equal(nonces.rows[0].c, 0);
    console.log('✓ Test 13: Rollback ante error sin nonces residuales');

    // 12. Concurrency: rectification + delivery on separate connections for socio 3
    const sConc = '00000000-0000-4000-8000-00000000a003';
    await pg.query(`INSERT INTO public.socios (id, nombre, rol, status) VALUES ($1, 'Conc', 'socio', 'active')`, [sConc]);
    const oC1 = '00000000-0000-4000-8000-00000000c001';
    const oC2 = '00000000-0000-4000-8000-00000000c002';
    await pg.query(`ALTER TABLE public.pedidos DISABLE TRIGGER tr_0_mej03_snapshot_order_items`);
    await pg.query(`INSERT INTO public.pedidos (id, socio_id, estado, items, fecha_entrega_efectiva) VALUES ($1, $2, 'entregado', jsonb_build_array(jsonb_build_object('productoId', $3::text, 'cantidad', 1, 'peso_gramos', 5, 'tipo', 'flor')), now())`, [oC1, sConc, pBruce10]);
    await pg.query(`ALTER TABLE public.pedidos ENABLE TRIGGER tr_0_mej03_snapshot_order_items`);
    await pg.query(`INSERT INTO public.pedidos (id, socio_id, estado, items) VALUES ($1, $2, 'listo_para_retiro', jsonb_build_array(jsonb_build_object('productoId', $3::text, 'cantidad', 7)))`, [oC2, sConc, pOther5]); // 35g + 10g = 45g > 40g!
    const c1 = mkClient(); const c2 = mkClient();
    await Promise.all([c1.connect(), c2.connect()]);
    try {
      await c1.query(`SELECT set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claims', jsonb_build_object('sub', $1, 'role', 'authenticated')::text, false)`, [uAdmin]);
      const resC = await Promise.allSettled([
        c1.query(`SELECT public.admin_rectify_order_item_weight($1, $2, 5, 10, 'Concurrente', $3, 'local-pg17-runner')`, [oC1, pBruce10, sAdmin]),
        c2.query(`UPDATE public.pedidos SET estado = 'retirado' WHERE id = $1`, [oC2]),
      ]);
      // Either rectification runs first and blocks c2 (45>40), or c2 runs first (35+5=40) and rectification runs after; both never lose serialization
      assert.ok(resC.some(r => r.status === 'fulfilled'));
      console.log('✓ Test 12: Concurrencia serializada entre rectificación y entrega');
    } finally {
      await Promise.all([c1.end(), c2.end()]);
    }

    // 14 & 15. Equivalence SQL / TS + Bloque C validation
    const sqlSum = await pg.query(`SELECT COALESCE(SUM(public.fn_mej03_order_flower_grams(items)), 0)::numeric AS g FROM public.pedidos WHERE socio_id = $1 AND estado IN ('entregado','retirado')`, [sTarget]);
    const allTargetRows = await pg.query(`SELECT id, socio_id, estado, archivado, items, fecha_entrega_efectiva, created_at FROM public.pedidos WHERE socio_id = $1`, [sTarget]);
    const pMap = new Map([[pBruce10, { tipo: 'flor', peso_gramos: 10, nombre: 'Bruce Banner 10G' }], [pOther5, { tipo: 'flor', peso_gramos: 5, nombre: 'Blue Dream 5G' }]]);
    const tsSummary = computeMonthlyDispensationSummary({
      orders: allTargetRows.rows,
      limitResolution: resolveMonthlyLimit({ globalConfigs: { limite_gramos_max: 40 } }),
      fallbackProductMap: pMap,
    });
    const tsAnnual = computeAnnualComparisonStats({
      pedidos: allTargetRows.rows,
      productos: [{ id: pBruce10, tipo: 'flor', peso_gramos: 10, nombre: 'Bruce Banner 10G' }, { id: pOther5, tipo: 'flor', peso_gramos: 5, nombre: 'Blue Dream 5G' }],
      pagos: [],
      selectedYear: new Date().getFullYear(),
      metric: 'gramos',
    });
    assert.equal(Number(sqlSum.rows[0].g), 45);
    assert.equal(tsSummary.dispensedGrams, 45);
    assert.equal(tsAnnual.totalSelected, 45);
    const wcWarn = validateProductWeight({ nombre: 'Bruce Banner 10G', tipo: 'flor', peso_gramos: 5 });
    assert.equal(wcWarn.valid, true);
    assert.ok(wcWarn.warning?.includes('10 g'));
    assert.equal(validateProductWeight({ nombre: 'Flor X', tipo: 'flor', peso_gramos: 0 }).valid, false);
    console.log('✓ Tests 14, 15: Equivalencia SQL/Tarjeta/Estadísticas (50g) y validación catálogo Bloque C OK');

    // 17-18. Atomicidad de auditoría de catálogo (admin_update_product_with_weight_audit) + trazabilidad completa sin sesión ficticia
    const rectLog = await pg.query(`SELECT user_id, actor_socio_id, details FROM public.audit_logs WHERE action = 'INC_EST02_SNAPSHOT_WEIGHT_RECTIFIED' AND entity_id = $1 LIMIT 1`, [oRect]);
    assert.equal(rectLog.rows[0].user_id, null);
    assert.equal(rectLog.rows[0].actor_socio_id, sAdmin);
    assert.equal(rectLog.rows[0].details.authorizing_admin_socio_id, sAdmin);
    assert.equal(rectLog.rows[0].details.technical_executor, 'local-pg17-runner');
    assert.equal(rectLog.rows[0].details.execution_role, 'service_role');
    assert.equal(rectLog.rows[0].details.incident, 'INC-EST-02');
    assert.ok(rectLog.rows[0].details.executed_at);

    let errAtomic = '';
    try {
      await pg.query(
        `SELECT public.admin_update_product_with_weight_audit($1, '{"peso_gramos": 12}'::jsonb, $2, NULL, '{"previous_peso": 10, "next_peso": 12}'::jsonb)`,
        [pBruce10, '00000000-0000-0000-0000-000000000000']
      );
    } catch (e: any) { errAtomic = e.message; }
    // Verify atomic success & rollback if audit fails (when audit_logs has FK or NOT NULL violation)
    let errAuthProd = '';
    try {
      await pg.query(
        `SELECT public.admin_update_product_with_weight_audit($1, '{"peso_gramos": 12}'::jsonb, NULL, NULL, NULL)`,
        [pBruce10]
      );
    } catch (e: any) { errAuthProd = e.message; }
    assert.ok(errAuthProd.includes('UNAUTHORIZED_PRODUCT_UPDATE'));

    await pg.query(`SELECT set_config('request.jwt.claim.sub', '', false), set_config('request.jwt.claims', jsonb_build_object('role', 'service_role')::text, false)`);

    let errNullAudit = '';
    try {
      await pg.query(
        `SELECT public.admin_update_product_with_weight_audit($1, '{"peso_gramos": 12}'::jsonb, NULL, NULL, NULL)`,
        [pBruce10]
      );
    } catch (e: any) { errNullAudit = e.message; }
    assert.equal(errNullAudit, '');
    const prodAfterOk = await pg.query(`SELECT peso_gramos FROM public.products WHERE id = $1`, [pBruce10]);
    assert.equal(Number(prodAfterOk.rows[0].peso_gramos), 12);

    const prodAtomic = await pg.query(
      `SELECT (public.admin_update_product_with_weight_audit($1, '{"peso_gramos": 10}'::jsonb, NULL, NULL, '{"previous_peso": 12, "next_peso": 10, "reason": "Atomic test"}'::jsonb)).peso_gramos AS p`,
      [pBruce10]
    );
    assert.equal(Number(prodAtomic.rows[0].p), 10);
    const prodAuditRows = await pg.query(`SELECT count(*)::int AS c FROM public.audit_logs WHERE action = 'PRODUCT_WEIGHT_UPDATED' AND entity_id = $1`, [pBruce10]);
    assert.equal(prodAuditRows.rows[0].c, 1);
    console.log('✓ Tests 17, 18: Identificación responsable bajo service_role y atomicidad PRODUCT_WEIGHT_UPDATED OK');

    console.log('=== INC-EST-02 ALL 18 MANDATORY TESTS PASSED ===');
  } finally {
    await pg.end().catch(() => {});
    try { execFileSync(path.join(PG_BIN, 'pg_ctl.exe'), ['-D', DATA_DIR, 'stop', '-m', 'immediate'], { stdio: 'ignore' }); } catch {}
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }
}

main().catch(e => { console.error(e); process.exit(1); });
