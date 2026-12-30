import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { resolveInviteSession } from '../services/inviteSession';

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

async function runUnitTests() {
  // 1. Verificar soporte de token_hash + type=recovery en resolveInviteSession sin depender de PKCE
  let capturedOtp: any = null;
  const fakeClientOtp: any = {
    auth: {
      verifyOtp: async (params: any) => {
        capturedOtp = params;
        return { data: { session: { access_token: 'a1', user: { id: 'u1' } } }, error: null };
      },
    },
  };
  const s1 = await resolveInviteSession(
    fakeClientOtp,
    'https://app.aciacam.org/reset-password?token_hash=hash_123&type=recovery'
  );
  assert.equal(s1.access_token, 'a1');
  assert.deepEqual(capturedOtp, { token_hash: 'hash_123', type: 'recovery' });

  // 2. Verificar soporte de implicit hash (#access_token=...&refresh_token=...)
  let capturedSetSession: any = null;
  const fakeClientHash: any = {
    auth: {
      setSession: async (params: any) => {
        capturedSetSession = params;
        return { data: { session: { access_token: 'a2', user: { id: 'u2' } } }, error: null };
      },
    },
  };
  const s2 = await resolveInviteSession(
    fakeClientHash,
    'https://app.aciacam.org/reset-password#access_token=at_x&refresh_token=rt_y&type=recovery'
  );
  assert.equal(s2.access_token, 'a2');
  assert.deepEqual(capturedSetSession, { access_token: 'at_x', refresh_token: 'rt_y' });

  // 3. Verificar que forgot-password use flowType: 'implicit'
  const forgotSrc = fs.readFileSync(path.resolve(__dirname, '../app/(auth)/forgot-password/page.tsx'), 'utf8');
  assert.match(forgotSrc, /flowType:\s*'implicit'/);

  console.log('✓ Unit tests recuperación cross-browser (token_hash, implicit hash y forgot-password) OK');
}

async function runIntegrationTests() {
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !serviceKey || !anonKey) {
    console.log('ℹ Saltando pruebas Integration (faltan credenciales)');
    return;
  }
  assert.ok(!url.includes('wfzbkcdmlcrjyrtauccu'), 'PROHIBIDO ejecutar contra Producción');

  const sb = createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } });
  const tag = `recov_${Date.now()}`;
  const createdSocioIds: string[] = [];
  const createdAuthIds: string[] = [];

  try {
    // Admin & Socio sintéticos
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
        dni: String(83000000 + Math.floor(Math.random() * 6000000)), email: adminEmail,
        status: 'active', rol: 'admin', bloqueado: false,
      });
    }

    const socioEmail = `soc_${tag}@example.invalid`;
    const socioPass = `Soc_${crypto.randomUUID().slice(0, 8)}!`;
    const { data: sAuth } = await sb.auth.admin.createUser({
      email: socioEmail, password: socioPass, email_confirm: true, app_metadata: { role: 'socio' },
    });
    createdAuthIds.push(sAuth.user!.id);
    const { data: exSoc } = await sb.from('socios').select('id').eq('auth_user_id', sAuth.user!.id);
    const socioId = exSoc?.[0]?.id || crypto.randomUUID();
    createdSocioIds.push(socioId);
    if (exSoc && exSoc.length > 0) {
      await sb.from('socios').update({ rol: 'socio', status: 'active', bloqueado: false, email: socioEmail }).eq('id', socioId);
    } else {
      await sb.from('socios').insert({
        id: socioId, auth_user_id: sAuth.user!.id, nombre: 'Soc', apellido: tag,
        dni: String(84000000 + Math.floor(Math.random() * 5000000)), email: socioEmail,
        status: 'active', rol: 'socio', bloqueado: false,
      });
    }

    const sbAdm = createClient(url, anonKey, { auth: { autoRefreshToken: false, persistSession: false } });
    const { data: admSign } = await sbAdm.auth.signInWithPassword({ email: adminEmail, password: adminPass });
    const admToken = admSign.session!.access_token;

    const sbSoc = createClient(url, anonKey, { auth: { autoRefreshToken: false, persistSession: false } });
    const { data: socSign } = await sbSoc.auth.signInWithPassword({ email: socioEmail, password: socioPass });
    const socToken = socSign.session!.access_token;

    // 1. Socio no puede generar enlace de recuperación (403)
    const rSoc = await fetch(`${BASE_URL}/api/admin/socios/${socioId}/recovery`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${socToken}` },
    });
    assert.equal(rSoc.status, 403);

    // 2. Admin genera enlace de recuperación cross-browser con token_hash
    const rAdm = await fetch(`${BASE_URL}/api/admin/socios/${socioId}/recovery`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admToken}` },
    });
    assert.equal(rAdm.status, 200);
    const jAdm = await rAdm.json();
    assert.equal(jAdm.success, true);
    assert.ok(jAdm.recoveryUrl && jAdm.recoveryUrl.includes('token_hash=') && jAdm.recoveryUrl.includes('type=recovery'));

    // 3. Un cliente totalmente nuevo (sin cookies ni PKCE) resuelve la sesión desde recoveryUrl
    const freshClient = createClient(url, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const session = await resolveInviteSession(freshClient, jAdm.recoveryUrl);
    assert.equal(session.user.id, sAuth.user!.id);
    console.log('✓ Integration Test: /api/admin/socios/[id]/recovery + resolveInviteSession cross-browser OK');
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
  await runUnitTests();
  await runIntegrationTests();
  console.log('=== PASSWORD RECOVERY CROSS-BROWSER SUITE: ALL PASS ===');
}

main().catch((e) => {
  console.error('FAILED:', e);
  process.exit(1);
});
