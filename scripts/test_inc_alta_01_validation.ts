import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { getMissingRequiredSocioFields, isValidSocioEmail } from '../app/lib/socio-alta-validation';

function loadEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  const out: Record<string, string> = {};
  for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[k] = v;
  }
  return out;
}

const env = {
  ...loadEnvFile(path.resolve(__dirname, '../../aciacam-app/.env.integration.local')),
  ...loadEnvFile(path.resolve(__dirname, '../.env.local')),
};

const BASE_URL = process.env.TEST_BASE_URL || 'http://localhost:3003';

function runUnitTests() {
  // 1. Todos completos -> sin faltantes
  assert.deepEqual(
    getMissingRequiredSocioFields({
      nombre: 'Ana',
      apellido: 'Pérez',
      dni: '30111222',
      email: 'ana@example.invalid',
      telefono: '+54 9 266 4111222',
    }),
    []
  );

  // 2. Solo falta teléfono (caso exacto del incidente: nombre/apellido/dni/email presentes)
  assert.deepEqual(
    getMissingRequiredSocioFields({
      nombre: 'Ana',
      apellido: 'Pérez',
      dni: '30111222',
      email: 'ana@example.invalid',
      telefono: '   ',
    }),
    ['telefono']
  );

  // 3. Validación de email
  assert.equal(isValidSocioEmail('ana@example.invalid'), true);
  assert.equal(isValidSocioEmail('correo-invalido'), false);
  assert.equal(isValidSocioEmail(''), false);

  // 4. Simulación de OCR + corrección manual + navegación atrás/adelante
  const ocrState = {
    nombre: 'Juan',
    apellido: 'Gómez',
    dni: '33444555',
    email: '',
    telefono: '',
  };
  assert.deepEqual(getMissingRequiredSocioFields(ocrState), ['email', 'telefono']);
  const corrected = { ...ocrState, email: 'juan@example.invalid', telefono: '2664001122' };
  assert.deepEqual(getMissingRequiredSocioFields(corrected), []);

  // 5. Verificar estáticamente que Paso 5 y validateStep(3) usen el validador y muestren teléfono
  const newPageSrc = fs.readFileSync(path.resolve(__dirname, '../app/(dashboard)/admin/socios/new/page.tsx'), 'utf8');
  assert.match(newPageSrc, /getMissingRequiredSocioFields/);
  assert.match(newPageSrc, /formData\.telefono \|\| '-'/);

  console.log('✓ Unit tests INC-ALTA-01: validación única, OCR+corrección manual y Paso 5 OK');
}

async function runIntegrationTests() {
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !serviceKey || !anonKey) {
    console.log('ℹ Saltando pruebas Integration (faltan credenciales .env.integration.local)');
    return;
  }
  assert.ok(!url.includes('wfzbkcdmlcrjyrtauccu'), 'PROHIBIDO ejecutar contra Producción');

  const sb = createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } });
  const tag = `incalta01_${Date.now()}`;
  const createdSocioIds: string[] = [];
  const createdAuthIds: string[] = [];

  try {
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
        dni: String(81000000 + Math.floor(Math.random() * 8000000)), email: adminEmail,
        status: 'active', rol: 'admin', bloqueado: false,
      });
    }

    const sbAdm = createClient(url, anonKey, { auth: { autoRefreshToken: false, persistSession: false } });
    const { data: admSign } = await sbAdm.auth.signInWithPassword({ email: adminEmail, password: adminPass });
    const admToken = admSign.session!.access_token;

    // 1. Falta solo telefono -> 400 especificando exclusivamente "telefono"
    const rMissingTel = await fetch(`${BASE_URL}/api/admin/socios`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admToken}` },
      body: JSON.stringify({
        nombre: 'Sintético',
        apellido: tag,
        dni: String(72000000 + Math.floor(Math.random() * 7000000)),
        email: `soc_${tag}@example.invalid`,
        telefono: '   ',
        fecha_nacimiento: '1990-05-15',
      }),
    });
    assert.equal(rMissingTel.status, 400);
    const jMissingTel = await rMissingTel.json();
    assert.equal(jMissingTel.error, 'Campos requeridos faltantes: telefono');
    assert.deepEqual(jMissingTel.missingFields, ['telefono']);
    console.log('✓ Integration Test 1: Falta solo telefono -> error preciso sin falsos faltantes OK');

    // 2. Alta completa + reintento idempotente sin duplicar socio
    const dniOk = String(73000000 + Math.floor(Math.random() * 6000000));
    const emailOk = `soc_ok_${tag}@example.invalid`;
    const idempKey = crypto.randomUUID();
    const payloadOk = {
      nombre: 'María',
      apellido: `Prueba_${tag}`,
      dni: dniOk,
      email: emailOk,
      telefono: '+54 9 266 4123456',
      fecha_nacimiento: '1992-08-20',
      idempotency_key: idempKey,
      rol: 'socio',
      status: 'draft',
    };

    const rOk = await fetch(`${BASE_URL}/api/admin/socios`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admToken}`,
        'Idempotency-Key': idempKey,
      },
      body: JSON.stringify(payloadOk),
    });
    assert.equal(rOk.status, 201);
    const jOk = await rOk.json();
    assert.ok(jOk.id);
    assert.equal(jOk.telefono, '+54 9 266 4123456');
    createdSocioIds.push(jOk.id);

    const rReplay = await fetch(`${BASE_URL}/api/admin/socios`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admToken}`,
        'Idempotency-Key': idempKey,
      },
      body: JSON.stringify(payloadOk),
    });
    assert.equal(rReplay.status, 200);
    const jReplay = await rReplay.json();
    assert.equal(jReplay.id, jOk.id);
    assert.equal(jReplay._idempotent_replay, true);
    console.log('✓ Integration Test 2: Alta completa e idempotencia sin duplicación OK');
  } finally {
    if (createdSocioIds.length > 0) {
      await sb.from('socios').delete().in('id', createdSocioIds);
    }
    for (const uid of createdAuthIds) {
      await sb.auth.admin.deleteUser(uid);
    }
  }
}

async function main() {
  runUnitTests();
  await runIntegrationTests();
  console.log('=== INC-ALTA-01 VALIDATION SUITE: ALL PASS ===');
}

main().catch((e) => {
  console.error('FAILED:', e);
  process.exit(1);
});
