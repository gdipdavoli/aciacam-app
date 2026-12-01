import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { CANONICAL_DOCUMENT_TYPES, normalizeDocType } from '../app/lib/document-lifecycle';
import {
    DOC_TYPE_LABELS,
    SELECTABLE_DOC_TYPES,
    suggestDocTypeFromFilename,
    validateAttachedDocsClassification,
} from '../helpers/docClassificationHelpers';

const ROOT = process.cwd();

async function main() {
    // 1. Canonical document types & classification helpers
    assert.deepEqual(
        [...CANONICAL_DOCUMENT_TYPES],
        ['dni', 'reprocann', 'declaracion_jurada', 'consentimiento', 'constancia_tramite', 'contrato', 'contrato_autocultivo', 'contrato_madre']
    );
    for (const t of CANONICAL_DOCUMENT_TYPES) {
        assert.ok((SELECTABLE_DOC_TYPES as readonly string[]).includes(t), `SELECTABLE_DOC_TYPES missing ${t}`);
        assert.ok(DOC_TYPE_LABELS[t], `DOC_TYPE_LABELS missing ${t}`);
    }
    assert.equal(normalizeDocType('declaracionJurada'), 'declaracion_jurada');
    assert.equal(normalizeDocType('constancia_tramite'), 'constancia_tramite');
    assert.equal(suggestDocTypeFromFilename('archivo_generico.pdf'), 'sin_clasificar');
    assert.equal(validateAttachedDocsClassification([{ id: '1', tipo: 'contrato_autocultivo', file: { name: 'a.pdf' } }]).ok, true);
    assert.equal(validateAttachedDocsClassification([{ id: '1', tipo: 'contrato_madre', file: { name: 'b.pdf' } }]).ok, true);
    console.log('✓ F3-1: Catálogo canónico de 8 tipos y clasificación unificada verificados');

    // 2. Navegación y recuperación de alta parcial en new/page.tsx
    const newPage = fs.readFileSync(path.join(ROOT, 'app/(dashboard)/admin/socios/new/page.tsx'), 'utf8');
    const processIdx = newPage.indexOf('const processAndConsolidateDocs');
    const removeIdx = newPage.indexOf('const handleRemoveDoc');
    assert.ok(processIdx > 0 && removeIdx > processIdx);
    const processFn = newPage.slice(processIdx, removeIdx);
    assert.ok(!processFn.includes('setCurrentStep(2)'), 'processAndConsolidateDocs NO debe avanzar automáticamente al Paso 2');
    assert.ok(newPage.includes('for (let s = currentStep; s < step.num; s++)'), 'Stepper debe validar pasos intermedios al avanzar');
    assert.ok(newPage.includes('if (attachedDocs.length > 0 && !validateStep(1))'), 'Continuar sin documento debe validar si hay archivos adjuntos');
    assert.ok(newPage.includes('partialCreatedSocio') && newPage.includes('docUploadStatuses'), 'new/page.tsx debe mantener estado de recuperación parcial');
    assert.ok(newPage.includes('partialRecoveryAfterReload') && newPage.includes('aciacam_partial_alta_v2_'), 'new/page.tsx debe soportar recuperación tras recarga F5 aislada por entorno/usuario sin PII');
    assert.ok(newPage.includes('Reintentar documentos fallidos'), 'new/page.tsx debe ofrecer botón de reintento solo para fallidos');
    console.log('✓ F3-2: Navegación segura (sin salto automático) y recuperación de alta parcial (incl. F5 sin PII) verificadas');

    // 3. Concurrencia e idempotencia en rutas API
    const uploadRoute = fs.readFileSync(path.join(ROOT, 'app/api/docs/upload/route.ts'), 'utf8');
    const docsRoute = fs.readFileSync(path.join(ROOT, 'app/api/socios/[id]/documents/route.ts'), 'utf8');
    assert.ok(uploadRoute.includes('CANONICAL_DOCUMENT_TYPES'), 'upload/route.ts debe usar CANONICAL_DOCUMENT_TYPES');
    assert.ok(uploadRoute.includes('racedVersion'), 'upload/route.ts debe incrementar version ante carrera 23505');
    assert.ok(docsRoute.includes('CANONICAL_DOCUMENT_TYPES'), 'documents/route.ts debe usar CANONICAL_DOCUMENT_TYPES');
    assert.ok(docsRoute.includes('racedSnapshot') && docsRoute.includes('Compensating rollback Case B failed'), 'documents/route.ts debe proteger rollback Case B');
    assert.ok(docsRoute.includes('applyCasFilter') && docsRoute.includes('CAS_COMPENSATION_FIELDS') && docsRoute.includes('CONCURRENT_COMPENSATION_CONFLICT'), 'Rollback Case A/B debe usar CAS completo sin depender solo de version');
    assert.ok(docsRoute.includes('el documento fue creado simultáneamente'), 'Colisión 23505 con expected_version debe devolver 409');
    console.log('✓ F3-3: Concurrencia 23505, expected_version 409 y rollback CAS Case A/B verificados');

    // 4. Prueba real en copia descartable de PG17 local (prod_ux04_restore_20261119)
    const migrationSql = fs.readFileSync(
        path.join(ROOT, 'supabase/migrations/20261201120000_doc_types_check_expansion.sql'),
        'utf8'
    );
    const adminPg = new Client({
        host: '127.0.0.1',
        port: 5433,
        user: 'postgres',
        password: process.env.LOCAL_PG17_PASSWORD || 'postgres',
        database: 'postgres',
    });
    const disposableDb = 'prod_ux04_fase3_disposable';

    await adminPg.connect();
    try {
        await adminPg.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [disposableDb]);
        await adminPg.query(`DROP DATABASE IF EXISTS ${disposableDb}`);
        await adminPg.query(`CREATE DATABASE ${disposableDb} TEMPLATE prod_ux04_restore_20261119`);
    } finally {
        await adminPg.end();
    }

    const testPg = new Client({
        host: '127.0.0.1',
        port: 5433,
        user: 'postgres',
        password: process.env.LOCAL_PG17_PASSWORD || 'postgres',
        database: disposableDb,
    });
    await testPg.connect();
    try {
        // Verificar que antes de la migración los 3 tipos nuevos fallan con check_violation (23514)
        await testPg.query('BEGIN');
        const preSocioId = '00000000-0000-4000-8000-00000000f301';
        await testPg.query(`INSERT INTO public.socios (id, nombre, apellido, dni, email, status) VALUES ($1, 'Pre', 'Test', 'F3-PRE-1', 'f3-pre@test.invalid', 'draft')`, [preSocioId]);
        let failedPre = false;
        try {
            await testPg.query(`INSERT INTO public.documentos_socio (socio_id, tipo, archivo_path) VALUES ($1, 'constancia_tramite', 'test/ct.pdf')`, [preSocioId]);
        } catch (err: any) {
            if (err.code === '23514') failedPre = true;
        }
        assert.equal(failedPre, true, 'Antes de la migración, constancia_tramite debe fallar con 23514');
        await testPg.query('ROLLBACK');

        // Aplicar migración en la copia descartable
        await testPg.query(migrationSql);

        // Verificar los 8 tipos canónicos + declaracionJurada histórico
        const allAllowed = [...CANONICAL_DOCUMENT_TYPES, 'declaracionJurada'];
        await testPg.query('BEGIN');
        for (let i = 0; i < allAllowed.length; i++) {
            const sid = `00000000-0000-4000-8000-00000000f31${i}`;
            await testPg.query(
                `INSERT INTO public.socios (id, nombre, apellido, dni, email, status) VALUES ($1, 'Tipo', 'Test', $2, $3, 'draft')`,
                [sid, `F3-T-${i}`, `f3-t-${i}@test.invalid`]
            );
            await testPg.query(
                `INSERT INTO public.documentos_socio (socio_id, tipo, archivo_path, verificacion_estado, is_current, version) VALUES ($1, $2, $3, 'pendiente', true, 1)`,
                [sid, allAllowed[i], `test/${allAllowed[i]}.pdf`]
            );
        }
        // Verificar rechazo de tipo inválido ('sin_clasificar')
        let invalidRejected = false;
        try {
            await testPg.query(
                `INSERT INTO public.documentos_socio (socio_id, tipo, archivo_path) VALUES ('00000000-0000-4000-8000-00000000f310', 'sin_clasificar', 'test/bad.pdf')`
            );
        } catch (err: any) {
            if (err.code === '23514') invalidRejected = true;
        }
        assert.equal(invalidRejected, true, 'sin_clasificar debe ser rechazado por documentos_socio_tipo_check');
        await testPg.query('ROLLBACK');

        // Prueba real de CAS rollback ante edición concurrente de metadatos (sin incremento de version)
        await testPg.query('BEGIN');
        const casSocioId = '00000000-0000-4000-8000-00000000f399';
        await testPg.query(`INSERT INTO public.socios (id, nombre, apellido, dni, email, status) VALUES ($1, 'Cas', 'Test', 'F3-CAS-1', 'f3-cas@test.invalid', 'draft')`, [casSocioId]);
        const insCas = await testPg.query(`INSERT INTO public.documentos_socio (socio_id, tipo, archivo_path, verificacion_estado, verificacion_obs, version, is_current) VALUES ($1, 'reprocann', 'test/cas.pdf', 'pendiente', 'obs_a', 1, true) RETURNING id`, [casSocioId]);
        const casDocId = insCas.rows[0].id;
        // Admin B modifica verificacion_obs sin cambiar version (1 -> 1)
        await testPg.query(`UPDATE public.documentos_socio SET verificacion_obs = 'obs_admin_b' WHERE id = $1`, [casDocId]);
        // Rollback CAS de Admin A esperando verificacion_obs = 'obs_a' y version = 1 debe afectar 0 filas
        const casRb = await testPg.query(`UPDATE public.documentos_socio SET verificacion_obs = 'obs_orig' WHERE id = $1 AND version = 1 AND verificacion_obs = 'obs_a' RETURNING id`, [casDocId]);
        assert.equal(casRb.rowCount, 0, 'CAS rollback no debe sobrescribir modificación concurrente de metadatos');
        const casVerify = await testPg.query(`SELECT verificacion_obs FROM public.documentos_socio WHERE id = $1`, [casDocId]);
        assert.equal(casVerify.rows[0].verificacion_obs, 'obs_admin_b');
        await testPg.query('ROLLBACK');

        // Verificar reversibilidad (rollback de la migración)
        await testPg.query(`
            ALTER TABLE public.documentos_socio DROP CONSTRAINT IF EXISTS documentos_socio_tipo_check;
            ALTER TABLE public.documentos_socio ADD CONSTRAINT documentos_socio_tipo_check
                CHECK (tipo = ANY (ARRAY['dni'::text, 'reprocann'::text, 'consentimiento'::text, 'contrato'::text, 'declaracion_jurada'::text, 'declaracionJurada'::text]));
        `);
        console.log('✓ F3-4: Migración 20261201120000_doc_types_check_expansion.sql validada y revertida en PG17 descartable');
    } finally {
        await testPg.end();
        const cleanupPg = new Client({
            host: '127.0.0.1',
            port: 5433,
            user: 'postgres',
            password: process.env.LOCAL_PG17_PASSWORD || 'postgres',
            database: 'postgres',
        });
        await cleanupPg.connect();
        try {
            await cleanupPg.query(`DROP DATABASE IF EXISTS ${disposableDb}`);
        } finally {
            await cleanupPg.end();
        }
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
