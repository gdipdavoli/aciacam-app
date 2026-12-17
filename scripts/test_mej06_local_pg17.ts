import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Client } from 'pg';
import {
  computeMonthlyDispensationSummary,
  resolveMonthlyLimit,
} from '../app/lib/monthly-dispensation';

const PG_BIN = 'C:/Users/gdipd/.gemini/antigravity-ide/scratch/pgsql/pgsql/bin';
const PORT = 55436;
const DATA_DIR = path.join('C:\\Users\\gdipd\\Documents\\Proyectos\\aciacam-mej06-limites', '.pg17_mej06_tmp');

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
      INSERT INTO public.global_configs(key, value) VALUES
        ('limite_gramos_max', '40'::jsonb),
        ('limite_transitorio_activo', 'false'::jsonb),
        ('limite_transitorio_gramos', 'null'::jsonb),
        ('limite_transitorio_inicio', 'null'::jsonb),
        ('limite_transitorio_fin', 'null'::jsonb);
    `);

    // Seed an existing socio BEFORE MEJ-06 migration
    const uAdmin = '00000000-0000-4000-8000-000000000001';
    const sAdmin = '00000000-0000-4000-8000-000000000101';
    const sExist = '00000000-0000-4000-8000-000000000102';
    const pFlor10 = '00000000-0000-4000-8000-000000000201';
    const pFlor5 = '00000000-0000-4000-8000-000000000202';

    await pg.query(`INSERT INTO public.socios VALUES ($1, $2, 'Admin', 'admin', 'active')`, [sAdmin, uAdmin]);
    await pg.query(`INSERT INTO public.socios VALUES ($1, gen_random_uuid(), 'Socio Existente', 'socio', 'active')`, [sExist]);
    await pg.query(`INSERT INTO public.products VALUES ($1, 'Bruce Banner 10G', 'flor', 10, 100), ($2, 'Blue Dream 5G', 'flor', 5, 100)`, [pFlor10, pFlor5]);

    const m1 = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/20261216120000_mej03_atomic_monthly_limit_guard.sql'), 'utf8');
    const m2 = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/20261217120000_mej03_rev01_05_hardening.sql'), 'utf8');
    const m3 = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/20261217200000_inc_est02_admin_rectification.sql'), 'utf8');
    const m4 = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/20261217220000_mej06_individual_limits.sql'), 'utf8');
    await pg.query(m1);
    await pg.query(m2);
    await pg.query(m3);
    await pg.query(m4);
    await pg.query(`DROP TRIGGER IF EXISTS tr_check_and_adjust_stock_on_update ON public.pedidos; CREATE TRIGGER tr_check_and_adjust_stock_on_update BEFORE UPDATE ON public.pedidos FOR EACH ROW EXECUTE FUNCTION app_private.tr_check_and_adjust_stock_on_update();`);

    // 1. Existing socio keeps general limit (40g)
    const rExist = await pg.query(`SELECT limite_mensual_modo, limite_mensual_gramos FROM public.socios WHERE id = $1`, [sExist]);
    assert.equal(rExist.rows[0].limite_mensual_modo, 'general');
    assert.equal(rExist.rows[0].limite_mensual_gramos, null);
    console.log('✓ Test 1: Socio existente conserva modo general (40g)');

    // 2. New socio receives 20g automatically (including direct insert / invitation path)
    const sNew20 = '00000000-0000-4000-8000-000000000103';
    await pg.query(`INSERT INTO public.socios (id, auth_user_id, nombre, rol, status) VALUES ($1, gen_random_uuid(), 'Nuevo 20g', 'socio', 'active')`, [sNew20]);
    const rNew20 = await pg.query(`SELECT limite_mensual_modo, limite_mensual_gramos FROM public.socios WHERE id = $1`, [sNew20]);
    assert.equal(rNew20.rows[0].limite_mensual_modo, 'individual');
    assert.equal(Number(rNew20.rows[0].limite_mensual_gramos), 20);
    console.log('✓ Test 2: Socio nuevo recibe automáticamente 20g');

    // 3. Changing default new socio limit to 25g does not affect previous socios
    await pg.query(`UPDATE public.global_configs SET value = '25'::jsonb WHERE key = 'limite_gramos_nuevos_socios'`);
    const sNew25 = '00000000-0000-4000-8000-000000000104';
    await pg.query(`INSERT INTO public.socios (id, auth_user_id, nombre, rol, status) VALUES ($1, gen_random_uuid(), 'Nuevo 25g', 'socio', 'active')`, [sNew25]);
    const rCheck20 = await pg.query(`SELECT limite_mensual_gramos FROM public.socios WHERE id = $1`, [sNew20]);
    const rCheck25 = await pg.query(`SELECT limite_mensual_gramos FROM public.socios WHERE id = $1`, [sNew25]);
    assert.equal(Number(rCheck20.rows[0].limite_mensual_gramos), 20);
    assert.equal(Number(rCheck25.rows[0].limite_mensual_gramos), 25);
    console.log('✓ Test 3: Cambio de valor predeterminado no afecta socios anteriores');

    // 4. Explicit individual limit on creation (15g) and explicit general mode
    const sExp15 = '00000000-0000-4000-8000-000000000105';
    await pg.query(`INSERT INTO public.socios (id, auth_user_id, nombre, rol, status, limite_mensual_modo, limite_mensual_gramos, limite_mensual_motivo) VALUES ($1, gen_random_uuid(), 'Explicito 15g', 'socio', 'active', 'individual', 15, 'Alta especial')`, [sExp15]);
    const rExp15 = await pg.query(`SELECT limite_mensual_modo, limite_mensual_gramos FROM public.socios WHERE id = $1`, [sExp15]);
    assert.equal(rExp15.rows[0].limite_mensual_modo, 'individual');
    assert.equal(Number(rExp15.rows[0].limite_mensual_gramos), 15);
    console.log('✓ Test 4: Alta con límite individual explícito OK');

    // 7. Individual limit lower than general (15g < 40g) blocks 20g delivery
    const o15_1 = '00000000-0000-4000-8000-000000000301';
    const o15_2 = '00000000-0000-4000-8000-000000000302';
    await pg.query(`INSERT INTO public.pedidos (id, socio_id, estado, items, total) VALUES ($1, $3, 'pendiente', $4::jsonb, 125000), ($2, $3, 'pendiente', $4::jsonb, 125000)`, [o15_1, o15_2, sExp15, JSON.stringify([{ productoId: pFlor10, cantidad: 1, peso_gramos: 10 }])]);
    await pg.query(`UPDATE public.pedidos SET estado = 'retirado' WHERE id = $1`, [o15_1]);
    let errLow = '';
    try { await pg.query(`UPDATE public.pedidos SET estado = 'retirado' WHERE id = $1`, [o15_2]); } catch (e: any) { errLow = e.message; }
    assert.ok(errLow.includes('MONTHLY_LIMIT_EXCEEDED'));
    // Pending order NOT cancelled automatically
    const pendCheck = await pg.query(`SELECT estado FROM public.pedidos WHERE id = $1`, [o15_2]);
    assert.equal(pendCheck.rows[0].estado, 'pendiente');
    console.log('✓ Tests 7, 13: Límite inferior (15g) bloquea exceso sin cancelar pedido pendiente');

    // 8. Individual limit higher than general (60g > 40g) allows 50g
    const sHigh60 = '00000000-0000-4000-8000-000000000106';
    await pg.query(`INSERT INTO public.socios (id, auth_user_id, nombre, rol, status, limite_mensual_modo, limite_mensual_gramos, limite_mensual_motivo) VALUES ($1, gen_random_uuid(), 'Alto 60g', 'socio', 'active', 'individual', 60, 'Autorizado')`, [sHigh60]);
    const o60_1 = '00000000-0000-4000-8000-000000000303';
    await pg.query(`INSERT INTO public.pedidos (id, socio_id, estado, items, total) VALUES ($1, $2, 'pendiente', $3::jsonb, 500000)`, [o60_1, sHigh60, JSON.stringify([{ productoId: pFlor10, cantidad: 5, peso_gramos: 10 }])]);
    await pg.query(`UPDATE public.pedidos SET estado = 'retirado' WHERE id = $1`, [o60_1]);
    console.log('✓ Test 8: Límite individual superior al general (60g) habilita 50g');

    // 9. Transient cap acts as institutional ceiling (LEAST(60, 25) = 25g)
    await pg.query(`UPDATE public.global_configs SET value = 'true'::jsonb WHERE key = 'limite_transitorio_activo'`);
    await pg.query(`UPDATE public.global_configs SET value = '25'::jsonb WHERE key = 'limite_transitorio_gramos'`);
    const o60_2 = '00000000-0000-4000-8000-000000000304';
    await pg.query(`INSERT INTO public.pedidos (id, socio_id, estado, items, total) VALUES ($1, $2, 'pendiente', $3::jsonb, 125000)`, [o60_2, sHigh60, JSON.stringify([{ productoId: pFlor5, cantidad: 1, peso_gramos: 5 }])]);
    let errTrans = '';
    try { await pg.query(`UPDATE public.pedidos SET estado = 'retirado' WHERE id = $1`, [o60_2]); } catch (e: any) { errTrans = e.message; }
    assert.ok(errTrans.includes('MONTHLY_LIMIT_EXCEEDED'));
    // 10. Socio with consumption > new/transient limit shows 0g available in TS helper
    const tsOver = computeMonthlyDispensationSummary({
      orders: [{ id: o60_1, socio_id: sHigh60, estado: 'retirado', fecha_entrega_efectiva: new Date().toISOString(), items: [{ productoId: pFlor10, cantidad: 5, peso_gramos: 10 }] }],
      limitResolution: resolveMonthlyLimit({
        globalConfigs: { limite_gramos_max: 40, limite_transitorio_activo: true, limite_transitorio_gramos: 25 },
        limiteMensualModo: 'individual',
        individualLimitGrams: 60,
      }),
    });
    assert.equal(tsOver.limitGrams, 25);
    assert.equal(tsOver.dispensedGrams, 50);
    assert.equal(tsOver.remainingAfterDispensedGrams, 0);
    assert.equal(tsOver.availableAfterPendingGrams, 0);
    console.log('✓ Tests 9, 10: Techo transitorio (25g) y saldo 0g cuando consumo supera límite OK');

    // Reset transient limit for concurrency test
    await pg.query(`UPDATE public.global_configs SET value = 'false'::jsonb WHERE key = 'limite_transitorio_activo'`);

    // 12. Concurrent deliveries under individual limit (20g)
    const oC1 = '00000000-0000-4000-8000-000000000305';
    const oC2 = '00000000-0000-4000-8000-000000000306';
    await pg.query(`INSERT INTO public.pedidos (id, socio_id, estado, items, total) VALUES ($1, $3, 'pendiente', $4::jsonb, 100000), ($2, $3, 'pendiente', $4::jsonb, 100000)`, [oC1, oC2, sNew20, JSON.stringify([{ productoId: pFlor10, cantidad: 2, peso_gramos: 10 }])]);
    const c1 = mkClient(); const c2 = mkClient();
    await Promise.all([c1.connect(), c2.connect()]);
    try {
      const resC = await Promise.allSettled([
        c1.query(`UPDATE public.pedidos SET estado = 'retirado' WHERE id = $1`, [oC1]),
        c2.query(`UPDATE public.pedidos SET estado = 'retirado' WHERE id = $1`, [oC2]),
      ]);
      assert.equal(resC.filter(r => r.status === 'fulfilled').length, 1);
      assert.equal(resC.filter(r => r.status === 'rejected').length, 1);
    } finally {
      await Promise.all([c1.end(), c2.end()]);
    }
    console.log('✓ Test 12: Entregas concurrentes bajo límite individual (20g) serializadas OK');

    // 11. Month rollover in San Luis timezone (2026-12-31 23:30 -03 vs 2027-01-01 00:30 -03)
    const tsDec = computeMonthlyDispensationSummary({
      now: new Date('2027-01-01T03:30:00Z'), // 00:30 San Luis
      orders: [{ id: oC1, socio_id: sNew20, estado: 'retirado', fecha_entrega_efectiva: '2027-01-01T02:30:00Z', items: [{ productoId: pFlor10, cantidad: 2, peso_gramos: 10 }] }], // 23:30 Dec 31 San Luis
      limitResolution: resolveMonthlyLimit({ globalConfigs: { limite_gramos_max: 40 }, limiteMensualModo: 'individual', individualLimitGrams: 20 }),
    });
    assert.equal(tsDec.dispensedGrams, 0);
    assert.equal(tsDec.remainingAfterDispensedGrams, 20);
    console.log('✓ Test 11: Cambio de mes en zona horaria America/Argentina/San_Luis OK');

    // 15. INC-EST-02 regression: admin_rectify_order_item_weight still works after MEJ-06 migration!
    await pg.query(`SELECT set_config('request.jwt.claims', jsonb_build_object('role', 'service_role')::text, false)`);
    const rRect = await pg.query(`SELECT public.admin_rectify_order_item_weight($1::uuid, $2::uuid, 10::numeric, 12::numeric, 'Regresion INC-EST-02 post MEJ-06'::text, $3::uuid, 'pg17-mej06-runner'::text, 'INC-EST-02'::text) AS res`, [oC1, pFlor10, sAdmin]);
    assert.equal(rRect.rows[0].res.rectified, true);
    console.log('✓ Test 15: Regresión INC-EST-02 (rectificación auditada con nonce) OK post-MEJ-06');

    console.log('=== MEJ-06 LOCAL PG17 SUITE: ALL PASS ===');
  } finally {
    await pg.end().catch(() => {});
    try { execFileSync(path.join(PG_BIN, 'pg_ctl.exe'), ['-D', DATA_DIR, 'stop', '-m', 'immediate'], { stdio: 'ignore' }); } catch {}
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }
}

main().catch(e => { console.error(e); process.exit(1); });
