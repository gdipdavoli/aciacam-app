import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
    suggestDocTypeFromFilename,
    validateAttachedDocsClassification,
} from '../helpers/docClassificationHelpers';

const ROOT = process.cwd();

// 1. Sugerencia por nombre de archivo: nunca fuerza 'reprocann' por defecto
assert.equal(suggestDocTypeFromFilename('documentCarla_villareal.pdf'), 'sin_clasificar');
assert.equal(suggestDocTypeFromFilename('archivo_1.pdf'), 'sin_clasificar');
assert.equal(suggestDocTypeFromFilename('ddjj_Carla_Villareal.jpeg'), 'declaracion_jurada');
assert.equal(suggestDocTypeFromFilename('certificado_reprocann_Carla_Villareal.pdf'), 'reprocann');
assert.equal(suggestDocTypeFromFilename('consentimiento_firmado.pdf'), 'consentimiento');
assert.equal(suggestDocTypeFromFilename('constancia_tramite.pdf'), 'constancia_tramite');
assert.equal(suggestDocTypeFromFilename('dni_frente.jpg'), 'dni');
console.log('✓ DOC-1: suggestDocTypeFromFilename no asigna reprocann por defecto y reconoce ddjj/consentimiento/dni');

// 2. Prevención de sobrescritura y sin_clasificar en alta de socios
const threeGeneric = [
    { id: '1', tipo: suggestDocTypeFromFilename('doc1.pdf'), file: { name: 'doc1.pdf' } },
    { id: '2', tipo: suggestDocTypeFromFilename('doc2.pdf'), file: { name: 'doc2.pdf' } },
    { id: '3', tipo: suggestDocTypeFromFilename('doc3.pdf'), file: { name: 'doc3.pdf' } },
];
const genericRes = validateAttachedDocsClassification(threeGeneric);
assert.equal(genericRes.ok, false);
assert.equal(genericRes.unclassifiedNames.length, 3);

const duplicateTypeRes = validateAttachedDocsClassification([
    { id: '1', tipo: 'reprocann', file: { name: 'cert.pdf' } },
    { id: '2', tipo: 'reprocann', file: { name: 'ddjj.jpeg' } },
    { id: '3', tipo: 'consentimiento', file: { name: 'cons.pdf' } },
]);
assert.equal(duplicateTypeRes.ok, false);
assert.equal(duplicateTypeRes.duplicateTypes.length, 1);
assert.equal(duplicateTypeRes.duplicateTypes[0].tipo, 'reprocann');

const fixedRes = validateAttachedDocsClassification([
    { id: '1', tipo: 'reprocann', file: { name: 'cert.pdf' } },
    { id: '2', tipo: 'declaracion_jurada', file: { name: 'ddjj.jpeg' } },
    { id: '3', tipo: 'consentimiento', file: { name: 'cons.pdf' } },
]);
assert.equal(fixedRes.ok, true);
console.log('✓ DOC-2: validateAttachedDocsClassification bloquea sin_clasificar y duplicados, permite tipos únicos');

// 3. Verificación de contrato en rutas y servicios (sin updated_at en documentos_socio, whitelist servidor, concurrencia 409, rollback y storageOnly)
const docsRoute = fs.readFileSync(path.join(ROOT, 'app/api/socios/[id]/documents/route.ts'), 'utf8');
const uploadRoute = fs.readFileSync(path.join(ROOT, 'app/api/docs/upload/route.ts'), 'utf8');
const docService = fs.readFileSync(path.join(ROOT, 'services/documentacionService.ts'), 'utf8');
const socioPage = fs.readFileSync(path.join(ROOT, 'app/(dashboard)/admin/socios/[id]/page.tsx'), 'utf8');

assert.ok(!docsRoute.includes('created_at, updated_at'), 'GET documentos_socio no debe seleccionar updated_at');
const docServiceFallback = docService.slice(docService.indexOf('Fallback for Node scripts'));
assert.ok(!docServiceFallback.includes('updated_at'), 'Fallback de documentacionService no debe usar updated_at');
assert.ok(!uploadRoute.includes('updated_at'), 'upload/route.ts no debe usar updated_at en documentos_socio');
assert.ok(uploadRoute.includes('storageOnly'), 'upload/route.ts debe soportar storageOnly');
assert.ok(uploadRoute.includes('VALID_DOC_TYPES.includes(docType)'), 'upload/route.ts debe validar docType contra lista blanca en servidor');
assert.ok(uploadRoute.includes('.remove([path])'), 'upload/route.ts debe limpiar Storage ante error de BD');
assert.ok(docsRoute.includes("insErr?.code === '23505'"), 'documents/route.ts debe manejar concurrencia 23505');
assert.ok(docsRoute.includes('expected_version') && docsRoute.includes('status: 409'), 'documents/route.ts debe proteger contra actualizaciones concurrentes con 409');
assert.ok(docsRoute.includes('previousSnapshot'), 'documents/route.ts debe preservar previousSnapshot para rollback');
assert.ok(socioPage.includes('storageOnly: true'), '[id]/page.tsx debe usar storageOnly: true antes de upsertDocumentoSocio');
assert.ok(socioPage.includes('finally {\r\n            setUploading(false);') || socioPage.includes('finally {\n            setUploading(false);'), '[id]/page.tsx debe liberar setUploading(false) en finally');
console.log('✓ DOC-3: Contratos de API, whitelist servidor, bloqueo optimista 409, rollback y limpieza Storage verificados');

// 4. Prueba real en PG17 local (transacción con ROLLBACK sobre esquema real restaurado)
const sql = `
BEGIN;
DO $$
DECLARE
    v_has_updated_at boolean;
    v_socio_id uuid := gen_random_uuid();
    v_doc_id uuid;
    v_rows int;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'documentos_socio' AND column_name = 'updated_at'
    ) INTO v_has_updated_at;
    IF v_has_updated_at THEN
        RAISE EXCEPTION 'Expected documentos_socio NOT to have updated_at';
    END IF;

    INSERT INTO public.socios (id, nombre, apellido, dni, email, status)
    VALUES (v_socio_id, 'Test', 'Docs', 'E2E-' || substr(v_socio_id::text, 1, 8), 'test-docs-' || v_socio_id::text || '@aciacam-test.invalid', 'draft');

    -- Alta de 3 documentos distintos sin sobrescritura
    INSERT INTO public.documentos_socio (socio_id, tipo, archivo_path, verificacion_estado, is_current, version)
    VALUES
        (v_socio_id::text, 'reprocann', 'test/reprocann.pdf', 'pendiente', true, 1),
        (v_socio_id::text, 'declaracion_jurada', 'test/ddjj.jpeg', 'pendiente', true, 1),
        (v_socio_id::text, 'consentimiento', 'test/consentimiento.pdf', 'pendiente', true, 1);

    SELECT count(*) INTO v_rows FROM public.documentos_socio WHERE socio_id = v_socio_id::text;
    IF v_rows <> 3 THEN
        RAISE EXCEPTION 'Expected 3 docs, got %', v_rows;
    END IF;

    -- Restriccion unique (socio_id, tipo) debe rechazar duplicado
    BEGIN
        INSERT INTO public.documentos_socio (socio_id, tipo, archivo_path, verificacion_estado, is_current, version)
        VALUES (v_socio_id::text, 'reprocann', 'test/reprocann_dup.pdf', 'pendiente', true, 2);
        RAISE EXCEPTION 'Expected 23505 unique_violation';
    EXCEPTION WHEN unique_violation THEN
        NULL;
    END;

    -- Reemplazo con guardia optimista por version (1 -> 2)
    SELECT id INTO v_doc_id FROM public.documentos_socio WHERE socio_id = v_socio_id::text AND tipo = 'reprocann';
    UPDATE public.documentos_socio
    SET archivo_path = 'test/reprocann_v2.pdf', version = 2
    WHERE id = v_doc_id AND version = 1;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN
        RAISE EXCEPTION 'Expected 1 updated row on version=1';
    END IF;

    -- Segundo admin concurrente con version=1 obsoleta no pisa (0 filas -> 409)
    UPDATE public.documentos_socio
    SET archivo_path = 'test/reprocann_stale.pdf', version = 2
    WHERE id = v_doc_id AND version = 1;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN
        RAISE EXCEPTION 'Expected 0 updated rows on stale version=1';
    END IF;
END $$;
ROLLBACK;
`;
execSync('docker exec -i aciacam-pg17-restore-test psql -U postgres -d prod_ux04_restore_20261119 -v ON_ERROR_STOP=1', {
    input: sql,
    stdio: ['pipe', 'pipe', 'pipe'],
});
console.log('✓ DOC-4 (PG17 real): esquema sin updated_at, 3 docs sin sobrescritura, unique 23505 y guardia optimista por version verificados');

console.log('=== HOTFIX DOCS BLOQUE 1 SUITE: 4/4 PASS ===');
