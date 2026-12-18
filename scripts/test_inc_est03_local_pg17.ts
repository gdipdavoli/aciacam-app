import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Client } from 'pg';
import { computeAnnualComparisonStats } from '../app/lib/stats-dispensation';

const PG_BIN = 'C:/Users/gdipd/.gemini/antigravity-ide/scratch/pgsql/pgsql/bin';
const PORT = 55437;
const DATA_DIR = path.join('C:\\Users\\gdipd\\Documents\\Proyectos\\aciacam-inc-est03-regularizacion', '.pg17_est03_tmp');

async function main() {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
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
      CREATE TABLE public.global_configs (key text PRIMARY KEY, value jsonb, updated_at timestamptz DEFAULT now());
      CREATE TABLE public.products (id uuid PRIMARY KEY, nombre text, tipo text, peso_gramos numeric, stock_disponible integer, last_audit_note text, last_audit_order_id uuid);
      CREATE TABLE public.socios (id uuid PRIMARY KEY, auth_user_id uuid, nombre text, rol text, status text, bloqueado boolean DEFAULT false, reprocann_estado text DEFAULT 'vigente', reprocann_fecha_alta date DEFAULT '2025-01-01', reprocann_fecha_vencimiento date DEFAULT '2027-12-31', limite_mensual_actualizado_at timestamptz);
      CREATE TABLE public.documentos_socio (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), socio_id uuid REFERENCES public.socios(id), tipo text, fecha_emision date, fecha_vencimiento date, verificacion_estado text DEFAULT 'aprobado', is_current boolean DEFAULT true);
      CREATE TABLE public.pedidos (
        id uuid PRIMARY KEY, socio_id uuid REFERENCES public.socios(id), estado text NOT NULL, archivado boolean DEFAULT false,
        items jsonb NOT NULL, total numeric DEFAULT 0, fecha_entrega_efectiva timestamptz, created_at timestamptz DEFAULT now(),
        created_by_user_id uuid, origen text DEFAULT 'socio', tipo_pedido text DEFAULT 'retiro_sede', direccion_entrega text, localidad text, motivo_admin text,
        fecha_retiro_preferida date, franja_horaria text, slot_id uuid, entrega_estimada text, ubicacion_gps jsonb, idempotency_key text, idempotency_payload_hash text
      );
      CREATE TABLE public.pagos (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), pedido_id uuid, socio_id uuid, monto numeric, medio_de_pago text, concepto text, referencia text, created_by uuid);
      CREATE TABLE public.audit_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, actor_socio_id uuid, action text, entity_type text, entity_id text, details jsonb, created_at timestamptz DEFAULT now());
      CREATE TABLE public.dispensation_exceptions (id uuid PRIMARY KEY, socio_id uuid NOT NULL, consumed_at timestamptz, expires_at timestamptz NOT NULL);
      CREATE OR REPLACE FUNCTION public.order_stock_quantities(p_items jsonb) RETURNS TABLE(product_id uuid, quantity bigint) LANGUAGE sql IMMUTABLE AS $$
        SELECT (v->>'productoId')::uuid, sum((v->>'cantidad')::bigint)::bigint FROM jsonb_array_elements(p_items) AS v GROUP BY 1;
      $$;
      CREATE OR REPLACE FUNCTION public.assert_order_actor(p_uid uuid, p_allow_admin boolean) RETURNS void LANGUAGE plpgsql AS $$ BEGIN END; $$;
      CREATE OR REPLACE FUNCTION public.assert_order_business(p_s uuid, p_i jsonb, p_t text, p_d text, p_l text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN END; $$;
      INSERT INTO public.global_configs(key, value) VALUES
        ('limite_gramos_max', '40'::jsonb),
        ('limite_transitorio_activo', 'false'::jsonb),
        ('limite_transitorio_gramos', 'null'::jsonb),
        ('limite_transitorio_inicio', 'null'::jsonb),
        ('limite_transitorio_fin', 'null'::jsonb);
    `);

    const m1 = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/20261216120000_mej03_atomic_monthly_limit_guard.sql'), 'utf8');
    const m2 = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/20261217120000_mej03_rev01_05_hardening.sql'), 'utf8');
    const m3 = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/20261217200000_inc_est02_admin_rectification.sql'), 'utf8');
    const m4 = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/20261217220000_mej06_individual_limits.sql'), 'utf8');
    const m5 = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/20261217233000_inc_est03_physical_delivery_regularization.sql'), 'utf8');
    const m6 = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/20261218110000_inc_est03_1_state_machine_regularization.sql'), 'utf8');
    await pg.query(m1);
    await pg.query(m2);
    await pg.query(m3);
    await pg.query(m4);
    await pg.query(m5);
    await pg.query(m6);
    await pg.query(`DROP TRIGGER IF EXISTS tr_a_order_state_machine ON public.pedidos; CREATE TRIGGER tr_a_order_state_machine BEFORE UPDATE ON public.pedidos FOR EACH ROW EXECUTE FUNCTION app_private.enforce_order_state_machine();`);
    await pg.query(`DROP TRIGGER IF EXISTS tr_check_and_adjust_stock_on_update ON public.pedidos; CREATE TRIGGER tr_check_and_adjust_stock_on_update BEFORE UPDATE ON public.pedidos FOR EACH ROW EXECUTE FUNCTION app_private.tr_check_and_adjust_stock_on_update();`);

    const uAdmin = '00000000-0000-4000-8000-000000000001';
    const sAdmin = '00000000-0000-4000-8000-000000000101';
    const sTarget = '00000000-0000-4000-8000-000000000102';
    const sBlocked = '00000000-0000-4000-8000-000000000103';
    const pFlor10 = '00000000-0000-4000-8000-000000000201';
    const pFlor5 = '00000000-0000-4000-8000-000000000202';

    await pg.query(`INSERT INTO public.socios (id, auth_user_id, nombre, rol, status, limite_mensual_modo) VALUES ($1, $2, 'Admin', 'admin', 'active', 'general'), ($3, gen_random_uuid(), 'Socio 40g', 'socio', 'active', 'general')`, [sAdmin, uAdmin, sTarget]);
    await pg.query(`INSERT INTO public.socios (id, auth_user_id, nombre, rol, status, bloqueado, reprocann_estado, reprocann_fecha_vencimiento, limite_mensual_modo) VALUES ($1, gen_random_uuid(), 'Socio Incidencia', 'socio', 'active', true, 'vigente', '2025-01-01', 'general')`, [sBlocked]);
    await pg.query(`INSERT INTO public.products VALUES ($1, 'Bruce Banner 10G', 'flor', 10, 90), ($2, 'Blue Dream 5G', 'flor', 5, 95)`, [pFlor10, pFlor5]);

    // 1. Normal delivery within limit (40g)
    const o1 = '00000000-0000-4000-8000-000000000301';
    const o2 = '00000000-0000-4000-8000-000000000302';
    const o3 = '00000000-0000-4000-8000-000000000303';
    await pg.query(`INSERT INTO public.pedidos (id, socio_id, estado, items, total, created_at) VALUES ($1, $4, 'pendiente', $5::jsonb, 400000, now() - interval '2 days'), ($2, $4, 'pendiente', $6::jsonb, 50000, now() - interval '2 days'), ($3, $4, 'pendiente', $6::jsonb, 50000, now() - interval '2 days')`, [
      o1, o2, o3, sTarget,
      JSON.stringify([{ productoId: pFlor10, cantidad: 4, peso_gramos: 10 }]),
      JSON.stringify([{ productoId: pFlor5, cantidad: 1, peso_gramos: 5 }]),
    ]);
    await pg.query(`INSERT INTO public.pagos (id, pedido_id, socio_id, monto, medio_de_pago, concepto) VALUES ('00000000-0000-4000-8000-00000000b001', $1, $2, 20000, 'efectivo', 'Aporte parcial previo')`, [o2, sTarget]);

    // 0. Normal state machine rejects direct pendiente -> retirado without regularization nonce (and uses clean UTF-8)
    let errDirectSm = '';
    try { await pg.query(`UPDATE public.pedidos SET estado = 'retirado' WHERE id = $1`, [o1]); } catch (e: any) { errDirectSm = e.message; }
    assert.ok(errDirectSm.includes('INVALID_STATE_TRANSITION'));
    assert.ok(errDirectSm.includes('Transición no permitida'), `Expected clean UTF-8 message, got: ${errDirectSm}`);
    assert.ok(!errDirectSm.includes('Ã'), `Unexpected mojibake in message: ${errDirectSm}`);
    console.log('✓ Test 0: Máquina de estados ordinaria intacta (rechaza pendiente -> retirado con UTF-8 limpio) OK');

    // 1. Normal delivery within limit (40g) via valid state machine transitions
    await pg.query(`UPDATE public.pedidos SET estado = 'confirmado' WHERE id = $1`, [o1]);
    await pg.query(`UPDATE public.pedidos SET estado = 'retirado' WHERE id = $1`, [o1]);
    console.log('✓ Test 1: Entrega normal dentro del límite (40g) OK');

    // 2. Reject new normal delivery exceeding limit (40 + 5 = 45 > 40) on a separate confirmed order, keeping o2 in 'pendiente'
    const oLimitTest = '00000000-0000-4000-8000-000000000399';
    await pg.query(`INSERT INTO public.pedidos (id, socio_id, estado, items, total) VALUES ($1, $2, 'confirmado', $3::jsonb, 50000)`, [oLimitTest, sTarget, JSON.stringify([{ productoId: pFlor5, cantidad: 1, peso_gramos: 5 }])]);
    let errLim = '';
    try { await pg.query(`UPDATE public.pedidos SET estado = 'retirado' WHERE id = $1`, [oLimitTest]); } catch (e: any) { errLim = e.message; }
    assert.ok(errLim.includes('MONTHLY_LIMIT_EXCEEDED'));
    await pg.query(`DELETE FROM public.pedidos WHERE id = $1`, [oLimitTest]);
    console.log('✓ Test 2: Rechazo de nueva entrega por encima del límite OK');

    // 6. Security: anon / authenticated revoked on admin_regularize_physical_delivery
    const privs = await pg.query(`
      SELECT
        has_function_privilege('anon', 'public.admin_regularize_physical_delivery(uuid, text, timestamptz, text, text, boolean, uuid, text, uuid, jsonb, boolean)', 'EXECUTE') AS anon_e,
        has_function_privilege('authenticated', 'public.admin_regularize_physical_delivery(uuid, text, timestamptz, text, text, boolean, uuid, text, uuid, jsonb, boolean)', 'EXECUTE') AS auth_e,
        has_function_privilege('anon', 'public.admin_get_order_physical_regularization(uuid)', 'EXECUTE') AS anon_read,
        has_function_privilege('authenticated', 'public.admin_get_order_physical_regularization(uuid)', 'EXECUTE') AS auth_read
    `);
    assert.equal(privs.rows[0].anon_e, false);
    assert.equal(privs.rows[0].auth_e, false);
    assert.equal(privs.rows[0].anon_read, false);
    assert.equal(privs.rows[0].auth_read, false);
    console.log('✓ Test 6: Permisos revocados para anon/authenticated OK');

    // 4, 5. Reject missing evidence, missing confirmation, future date, and date BEFORE order created_at
    await pg.query(`SELECT set_config('request.jwt.claims', jsonb_build_object('role', 'service_role')::text, false)`);
    const validPastIso = new Date(Date.now() - 3600_000).toISOString();
    const beforeCreatedIso = new Date(Date.now() - 5 * 86400_000).toISOString();
    const futureIso = new Date(Date.now() + 3600_000).toISOString();

    let eNoConf = '', eNoEvid = '', eFuture = '', eBeforeCreated = '', eFakeAdmin = '', eBadPay = '';
    try { await pg.query(`SELECT public.admin_regularize_physical_delivery($1, 'retirado', $2, 'Motivo valido', 'Cuaderno p.10', false, $3, 'pg17-runner')`, [o2, validPastIso, sAdmin]); } catch (e: any) { eNoConf = e.message; }
    try { await pg.query(`SELECT public.admin_regularize_physical_delivery($1, 'retirado', $2, 'Motivo valido', '', true, $3, 'pg17-runner')`, [o2, validPastIso, sAdmin]); } catch (e: any) { eNoEvid = e.message; }
    try { await pg.query(`SELECT public.admin_regularize_physical_delivery($1, 'retirado', $2, 'Motivo valido', 'Cuaderno p.10', true, $3, 'pg17-runner')`, [o2, futureIso, sAdmin]); } catch (e: any) { eFuture = e.message; }
    try { await pg.query(`SELECT public.admin_regularize_physical_delivery($1, 'retirado', $2, 'Motivo valido', 'Cuaderno p.10', true, $3, 'pg17-runner')`, [o2, beforeCreatedIso, sAdmin]); } catch (e: any) { eBeforeCreated = e.message; }
    try { await pg.query(`SELECT public.admin_regularize_physical_delivery($1, 'retirado', $2, 'Motivo valido', 'Cuaderno p.10', true, $3, 'pg17-runner')`, [o2, validPastIso, sTarget]); } catch (e: any) { eFakeAdmin = e.message; }
    try { await pg.query(`SELECT public.admin_regularize_physical_delivery($1, 'retirado', $2, 'Motivo valido', 'Cuaderno p.10', true, $3, 'pg17-runner', gen_random_uuid(), '[{"monto": -10}]'::jsonb)`, [o2, validPastIso, sAdmin]); } catch (e: any) { eBadPay = e.message; }
    assert.ok(eNoConf.includes('CONFIRMATION_REQUIRED'));
    assert.ok(eNoEvid.includes('INVALID_EVIDENCE'));
    assert.ok(eFuture.includes('INVALID_PHYSICAL_DATE'));
    assert.ok(eBeforeCreated.includes('INVALID_PHYSICAL_DATE_BEFORE_ORDER_CREATED'));
    assert.ok(eFakeAdmin.includes('UNAUTHORIZED_REGULARIZATION_ADMIN'));
    assert.ok(eBadPay.includes('INVALID_PAYMENT_AMOUNT'));
    const o2StillPend = await pg.query(`SELECT estado FROM public.pedidos WHERE id = $1`, [o2]);
    assert.equal(o2StillPend.rows[0].estado, 'pendiente');
    console.log('✓ Tests 1, 4, 5, 7, 8, 13: Rechazos (sin confirmación/evidencia, fecha futura, anterior a creación, suplantación y rollback ante fallo de aporte) OK');

    // 3, 8, 9, 10, 13. Regularize o2 (5g) WITH atomic remaining payment (30000) on top of prior 20000 -> total 50000
    const cmdId = '00000000-0000-4000-8000-00000000c001';
    const rReg = await pg.query(
      `SELECT public.admin_regularize_physical_delivery($1::uuid, 'retirado', $2::timestamptz, 'Entrega en sede no cerrada en sistema', 'Cuaderno fisico p.12', true, $3::uuid, 'pg17-runner', $4::uuid, '[{"monto": 30000, "medio_de_pago": "efectivo"}]'::jsonb) AS res`,
      [o2, validPastIso, sAdmin, cmdId]
    );
    assert.equal(rReg.rows[0].res.regularized, true);
    assert.equal(Number(rReg.rows[0].res.resulting_dispensed_grams), 45);
    assert.equal(Number(rReg.rows[0].res.excess_grams), 5);
    assert.equal(Number(rReg.rows[0].res.previous_pagos_count), 1);
    assert.equal(Number(rReg.rows[0].res.new_payments_count), 1);
    assert.equal(Number(rReg.rows[0].res.pagos_count), 2);
    assert.equal(Number(rReg.rows[0].res.pagos_sum), 50000);
    assert.equal(Number(rReg.rows[0].res.financial_difference), 0);

    const stockAfter = await pg.query(`SELECT stock_disponible FROM public.products WHERE id = $1`, [pFlor5]);
    assert.equal(Number(stockAfter.rows[0].stock_disponible), 95);
    const socioAfter = await pg.query(`SELECT limite_mensual_modo, limite_mensual_gramos FROM public.socios WHERE id = $1`, [sTarget]);
    assert.equal(socioAfter.rows[0].limite_mensual_modo, 'general');

    const rIdem = await pg.query(
      `SELECT public.admin_regularize_physical_delivery($1::uuid, 'retirado', $2::timestamptz, 'Entrega en sede no cerrada en sistema', 'Cuaderno fisico p.12', true, $3::uuid, 'pg17-runner', $4::uuid, '[{"monto": 30000}]'::jsonb) AS res`,
      [o2, validPastIso, sAdmin, cmdId]
    );
    assert.equal(rIdem.rows[0].res.idempotent, true);
    const pagosCountAfterIdem = await pg.query(`SELECT count(*)::int AS c FROM public.pagos WHERE pedido_id = $1`, [o2]);
    assert.equal(pagosCountAfterIdem.rows[0].c, 2);
    let eDup = '';
    try {
      await pg.query(
        `SELECT public.admin_regularize_physical_delivery($1::uuid, 'retirado', $2::timestamptz, 'Otro intento', 'Cuaderno p.12', true, $3::uuid, 'pg17-runner', gen_random_uuid())`,
        [o2, validPastIso, sAdmin]
      );
    } catch (e: any) { eDup = e.message; }
    assert.ok(eDup.includes('ORDER_ALREADY_REGULARIZED_OR_FINALIZED'));
    console.log('✓ Tests 3, 5, 14: Regularización atómica con aporte parcial previo, idempotencia sin duplicación y límite intacto OK');

    // Verify o3 (identical items to o2) blocks without p_duplicate_reviewed=true, then succeeds with p_duplicate_reviewed=true under concurrency
    let errDupRev = '';
    try { await pg.query(`SELECT public.admin_regularize_physical_delivery($1::uuid, 'retirado', $2::timestamptz, 'Sin revisar dup', 'Cuaderno p.13', true, $3::uuid, 'pg17-runner', gen_random_uuid(), '[]'::jsonb, false)`, [o3, validPastIso, sAdmin]); } catch (e: any) { errDupRev = e.message; }
    assert.ok(errDupRev.includes('DUPLICATE_REVIEW_REQUIRED'));

    const c1 = mkClient(); const c2 = mkClient();
    await Promise.all([c1.connect(), c2.connect()]);
    try {
      await c1.query(`SELECT set_config('request.jwt.claims', jsonb_build_object('role', 'service_role')::text, false)`);
      await c2.query(`SELECT set_config('request.jwt.claims', jsonb_build_object('role', 'service_role')::text, false)`);
      const resC = await Promise.allSettled([
        c1.query(`SELECT public.admin_regularize_physical_delivery($1::uuid, 'retirado', $2::timestamptz, 'Conc 1', 'Cuaderno p.13', true, $3::uuid, 'pg17-c1', gen_random_uuid(), '[]'::jsonb, true) AS res`, [o3, validPastIso, sAdmin]),
        c2.query(`SELECT public.admin_regularize_physical_delivery($1::uuid, 'retirado', $2::timestamptz, 'Conc 2', 'Cuaderno p.13', true, $3::uuid, 'pg17-c2', gen_random_uuid(), '[]'::jsonb, true) AS res`, [o3, validPastIso, sAdmin]),
      ]);
      assert.equal(resC.filter(r => r.status === 'fulfilled').length, 1);
      assert.equal(resC.filter(r => r.status === 'rejected').length, 1);
      const okRes = (resC.find(r => r.status === 'fulfilled') as any).value.rows[0].res;
      assert.ok(Array.isArray(okRes.duplicate_warnings) && okRes.duplicate_warnings.length >= 1, 'Debe advertir posible duplicado con o2');
    } finally {
      await Promise.all([c1.end(), c2.end()]);
    }
    console.log('✓ Tests 6, 9: Concurrencia serializada y advertencia de posible duplicación OK');

    const oInc = '00000000-0000-4000-8000-000000000304';
    await pg.query(`UPDATE public.socios SET limite_mensual_actualizado_at = now() WHERE id = $1`, [sBlocked]);
    await pg.query(`INSERT INTO public.pedidos (id, socio_id, estado, items, total, created_at) VALUES ($1, $2, 'pendiente', $3::jsonb, 50000, now() - interval '2 days')`, [oInc, sBlocked, JSON.stringify([{ productoId: pFlor5, cantidad: 1, peso_gramos: 5 }])]);
    const rInc = await pg.query(`SELECT public.admin_regularize_physical_delivery($1::uuid, 'retirado', $2::timestamptz, 'Hecho fisico a revisar', 'Acta #99', true, $3::uuid, 'pg17-runner', gen_random_uuid()) AS res`, [oInc, validPastIso, sAdmin]);
    assert.ok(rInc.rows[0].res.compliance_issues.includes('socio_bloqueado_actualmente'));
    assert.ok(rInc.rows[0].res.compliance_issues.includes('reprocann_vencido_en_fecha_entrega'));
    assert.equal(rInc.rows[0].res.historical_limit_status, 'unaccredited_limit_modified_after_delivery');
    const incAudit = await pg.query(`SELECT details FROM public.audit_logs WHERE action = 'REGULARIZATION_COMPLIANCE_INCIDENT' AND entity_id = $1`, [oInc]);
    assert.equal(incAudit.rows.length, 1);
    assert.equal(incAudit.rows[0].details.authorized_dispensation, false);

    const sHistOk = '00000000-0000-4000-8000-000000000104';
    await pg.query(`INSERT INTO public.socios (id, auth_user_id, nombre, rol, status, bloqueado, reprocann_estado, reprocann_fecha_vencimiento, limite_mensual_modo) VALUES ($1, gen_random_uuid(), 'Socio Hist', 'socio', 'active', false, 'vencido', '2025-12-01', 'general')`, [sHistOk]);
    await pg.query(`INSERT INTO public.documentos_socio (socio_id, tipo, fecha_emision, fecha_vencimiento, verificacion_estado, is_current) VALUES ($1, 'reprocann', '2024-01-01', (now() - interval '1 day')::date, 'aprobado', true)`, [sHistOk]);
    const oHist = '00000000-0000-4000-8000-000000000305';
    const tenDaysAgo = new Date(Date.now() - 10 * 86400_000).toISOString();
    await pg.query(`INSERT INTO public.pedidos (id, socio_id, estado, items, total, created_at) VALUES ($1, $2, 'pendiente', $3::jsonb, 50000, now() - interval '12 days')`, [oHist, sHistOk, JSON.stringify([{ productoId: pFlor5, cantidad: 1, peso_gramos: 5 }])]);
    const rHist = await pg.query(`SELECT public.admin_regularize_physical_delivery($1::uuid, 'retirado', $2::timestamptz, 'Vigente al entregar', 'Acta #100', true, $3::uuid, 'pg17-runner', gen_random_uuid()) AS res`, [oHist, tenDaysAgo, sAdmin]);
    assert.equal(rHist.rows[0].res.regulatory_status, 'historical_verified_valid');
    console.log('✓ Tests 10, 11, 12: Verificación regulatoria histórica, límite modificado post-entrega e incidencia separada OK');

    const rRect = await pg.query(`SELECT public.admin_rectify_order_item_weight($1::uuid, $2::uuid, 5::numeric, 10::numeric, 'INC-EST-02 post EST-03'::text, $3::uuid, 'pg17-runner'::text, 'INC-EST-02'::text) AS res`, [o2, pFlor5, sAdmin]);
    assert.equal(rRect.rows[0].res.rectified, true);

    const { rows: allOrders } = await pg.query(`SELECT * FROM public.pedidos WHERE socio_id = $1`, [sTarget]);
    const tsStats = computeAnnualComparisonStats({
      pedidos: allOrders,
      productos: [{ id: pFlor10, tipo: 'flor', peso_gramos: 10, nombre: 'Bruce Banner 10G' }, { id: pFlor5, tipo: 'flor', peso_gramos: 5, nombre: 'Blue Dream 5G' }],
      pagos: [],
      selectedYear: new Date(validPastIso).getFullYear(),
      metric: 'gramos',
    });
    assert.equal(tsStats.quality.regularizedCount, 2);
    assert.equal(tsStats.quality.regularizedFlowerGrams, 15); // o2 rectified 10g + o3 5g
    assert.equal(tsStats.totalSelected, 55); // 40g + 10g + 5g
    console.log('✓ Tests 15, 16: Compatibilidad INC-EST-02 y estadísticas históricas OK');

    // 17. INC-EST-03.1: Regularization across all compatible non-terminal states (pendiente delivery -> entregado, en_preparacion, listo_para_retiro, en_camino), mismatch tipo_pedido, cancelled, and individual limit (20g)
    const sInd = '00000000-0000-4000-8000-000000000105';
    await pg.query(`INSERT INTO public.socios (id, auth_user_id, nombre, rol, status, bloqueado, reprocann_estado, limite_mensual_modo, limite_mensual_gramos) VALUES ($1, gen_random_uuid(), 'Socio 20g', 'socio', 'active', false, 'vigente', 'individual', 20)`, [sInd]);
    const oDelivPend = '00000000-0000-4000-8000-000000000310';
    const oPrep = '00000000-0000-4000-8000-000000000311';
    const oListo = '00000000-0000-4000-8000-000000000312';
    const oCamino = '00000000-0000-4000-8000-000000000313';
    const oCanc = '00000000-0000-4000-8000-000000000314';
    const items5g = JSON.stringify([{ productoId: pFlor5, cantidad: 1, peso_gramos: 5 }]);
    const items10g = JSON.stringify([{ productoId: pFlor10, cantidad: 2, peso_gramos: 10 }]);
    await pg.query(`
      INSERT INTO public.pedidos (id, socio_id, estado, tipo_pedido, items, total, created_at) VALUES
        ($1, $6, 'pendiente', 'delivery', $7::jsonb, 200000, now() - interval '3 days'),
        ($2, $6, 'en_preparacion', 'retiro_sede', $8::jsonb, 50000, now() - interval '3 days'),
        ($3, $6, 'listo_para_retiro', 'retiro_sede', $8::jsonb, 50000, now() - interval '3 days'),
        ($4, $6, 'en_camino', 'delivery', $8::jsonb, 50000, now() - interval '3 days'),
        ($5, $6, 'cancelado', 'delivery', $8::jsonb, 50000, now() - interval '3 days')
    `, [oDelivPend, oPrep, oListo, oCamino, oCanc, sInd, items10g, items5g]);

    let errMismatch = '';
    try {
      await pg.query(`SELECT public.admin_regularize_physical_delivery($1::uuid, 'retirado', $2::timestamptz, 'Mismatch tipo', 'Acta #200', true, $3::uuid, 'pg17-runner', gen_random_uuid(), '[]'::jsonb, true)`, [oDelivPend, validPastIso, sAdmin]);
    } catch (e: any) { errMismatch = e.message; }
    assert.ok(errMismatch.includes('INVALID_ORDER_TYPE_FOR_STATUS'));

    let errCanc = '';
    try {
      await pg.query(`SELECT public.admin_regularize_physical_delivery($1::uuid, 'entregado', $2::timestamptz, 'Cancelado', 'Acta #201', true, $3::uuid, 'pg17-runner', gen_random_uuid(), '[]'::jsonb, true)`, [oCanc, validPastIso, sAdmin]);
    } catch (e: any) { errCanc = e.message; }
    assert.ok(errCanc.includes('ORDER_CANCELLED_FORBIDDEN'));

    const rDelivPend = await pg.query(`SELECT public.admin_regularize_physical_delivery($1::uuid, 'entregado', $2::timestamptz, 'Delivery pendiente', 'Acta #202', true, $3::uuid, 'pg17-runner', gen_random_uuid(), '[]'::jsonb, true) AS res`, [oDelivPend, validPastIso, sAdmin]);
    assert.equal(rDelivPend.rows[0].res.regularized, true);
    assert.equal((await pg.query(`SELECT estado FROM public.pedidos WHERE id = $1`, [oDelivPend])).rows[0].estado, 'entregado');
    assert.equal(Number(rDelivPend.rows[0].res.effective_limit), 20);

    const rPrep = await pg.query(`SELECT public.admin_regularize_physical_delivery($1::uuid, 'retirado', $2::timestamptz, 'En preparacion', 'Acta #203', true, $3::uuid, 'pg17-runner', gen_random_uuid(), '[]'::jsonb, true) AS res`, [oPrep, validPastIso, sAdmin]);
    assert.equal(rPrep.rows[0].res.regularized, true);
    assert.equal((await pg.query(`SELECT estado FROM public.pedidos WHERE id = $1`, [oPrep])).rows[0].estado, 'retirado');
    assert.equal(Number(rPrep.rows[0].res.excess_grams), 5);

    const rListo = await pg.query(`SELECT public.admin_regularize_physical_delivery($1::uuid, 'retirado', $2::timestamptz, 'Listo retiro', 'Acta #204', true, $3::uuid, 'pg17-runner', gen_random_uuid(), '[]'::jsonb, true) AS res`, [oListo, validPastIso, sAdmin]);
    assert.equal(rListo.rows[0].res.regularized, true);
    assert.equal((await pg.query(`SELECT estado FROM public.pedidos WHERE id = $1`, [oListo])).rows[0].estado, 'retirado');

    const rCamino = await pg.query(`SELECT public.admin_regularize_physical_delivery($1::uuid, 'entregado', $2::timestamptz, 'En camino', 'Acta #205', true, $3::uuid, 'pg17-runner', gen_random_uuid(), '[]'::jsonb, true) AS res`, [oCamino, validPastIso, sAdmin]);
    assert.equal(rCamino.rows[0].res.regularized, true);
    assert.equal((await pg.query(`SELECT estado FROM public.pedidos WHERE id = $1`, [oCamino])).rows[0].estado, 'entregado');

    const indAfter = await pg.query(`SELECT limite_mensual_modo, limite_mensual_gramos FROM public.socios WHERE id = $1`, [sInd]);
    assert.equal(indAfter.rows[0].limite_mensual_modo, 'individual');
    assert.equal(Number(indAfter.rows[0].limite_mensual_gramos), 20);
    console.log('✓ Test 17: INC-EST-03.1 regularización desde pendiente/en_preparacion/listo_para_retiro/en_camino, rechazo tipo/cancelado y límite individual 20g OK');

    const nonces = await pg.query(`SELECT count(*)::int AS c FROM app_private.regularization_nonces`);
    assert.equal(nonces.rows[0].c, 0);
    console.log('=== INC-EST-03 LOCAL PG17 SUITE: ALL PASS ===');
  } finally {
    await pg.end().catch(() => {});
    try { execFileSync(path.join(PG_BIN, 'pg_ctl.exe'), ['-D', DATA_DIR, 'stop', '-m', 'immediate'], { stdio: 'ignore' }); } catch {}
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }
}

main().catch(e => { console.error(e); process.exit(1); });
