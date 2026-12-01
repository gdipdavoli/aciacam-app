import assert from 'node:assert/strict';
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

// 3. Verificación de contrato en rutas y servicios (sin updated_at en documentos_socio, con rollback y storageOnly)
const docsRoute = fs.readFileSync(path.join(ROOT, 'app/api/socios/[id]/documents/route.ts'), 'utf8');
const uploadRoute = fs.readFileSync(path.join(ROOT, 'app/api/docs/upload/route.ts'), 'utf8');
const docService = fs.readFileSync(path.join(ROOT, 'services/documentacionService.ts'), 'utf8');
const socioPage = fs.readFileSync(path.join(ROOT, 'app/(dashboard)/admin/socios/[id]/page.tsx'), 'utf8');

// Ninguna referencia a updated_at en GET o escrituras sobre documentos_socio
assert.ok(!docsRoute.includes('created_at, updated_at'), 'GET documentos_socio no debe seleccionar updated_at');
const docServiceFallback = docService.slice(docService.indexOf('Fallback for Node scripts'));
assert.ok(!docServiceFallback.includes('updated_at'), 'Fallback de documentacionService no debe usar updated_at');
assert.ok(!uploadRoute.includes('updated_at'), 'upload/route.ts no debe usar updated_at en documentos_socio');
assert.ok(uploadRoute.includes('storageOnly'), 'upload/route.ts debe soportar storageOnly');
assert.ok(uploadRoute.includes("docType === 'sin_clasificar'"), 'upload/route.ts debe rechazar sin_clasificar');
assert.ok(uploadRoute.includes('.remove([path])'), 'upload/route.ts debe limpiar Storage ante error de BD');
assert.ok(docsRoute.includes("insErr?.code === '23505'"), 'documents/route.ts debe manejar concurrencia 23505');
assert.ok(docsRoute.includes('previousSnapshot'), 'documents/route.ts debe preservar previousSnapshot para rollback');
assert.ok(socioPage.includes('storageOnly: true'), '[id]/page.tsx debe usar storageOnly: true antes de upsertDocumentoSocio');
assert.ok(socioPage.includes('finally {\r\n            setUploading(false);') || socioPage.includes('finally {\n            setUploading(false);'), '[id]/page.tsx debe liberar setUploading(false) en finally');
console.log('✓ DOC-3: Contratos de API, rollback compensatorio, limpieza Storage y liberación de Guardando verificados');

console.log('=== HOTFIX DOCS BLOQUE 1 SUITE: 3/3 PASS ===');
