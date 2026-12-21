import assert from 'node:assert/strict';
import {
    applyProposalToSocioForm,
    consolidateDocumentExtractions,
    extractDataFromDocumentText,
} from '../app/lib/ocr-contract';

let passed = 0;
function test(name: string, fn: () => void | Promise<void>) {
    return Promise.resolve(fn()).then(() => {
        passed++;
        console.log(`✓ ${name}`);
    });
}

async function run() {
    console.log('=== OCR-02 REGRESSION SUITE (FORMATOS DOCUMENTALES SINTÉTICOS) ===');

    await test('OCR-02.1: Certificado REPROCANN con mención legal de consentimiento/DDJJ se clasifica como reprocann y extrae emisión, vencimiento, médico y trazabilidad', () => {
        const text = [
            'REPROCANN - CREDENCIAL DE AUTORIZACIÓN',
            'Ministerio de Salud — Programa de Cannabis Medicinal',
            'Paciente: GOMEZ, LUCIA VALENTINA',
            'DNI: 38.456.789',
            'N° de Trámite: TR-2026-88412',
            'Fecha de Nacimiento: 14/05/1994',
            'Fecha de Emisión: 10/06/2026',
            'Válido Hasta: 10/06/2027',
            'Tipo de Autorización: Vinculado a ONG (ACIACAM)',
            'Profesional Médico: Dra. Mariana Torres',
            'Matrícula Nacional: MN 145678',
            'Diagnóstico: Dolor neuropático crónico',
            'Sujeto a consentimiento informado bilateral y declaración jurada Ley 27.350.',
        ].join('\n');

        const ext = extractDataFromDocumentText([text], 'documento_generico.pdf', 1);
        assert.equal(ext.documentType, 'reprocann');
        assert.equal(ext.isLegible, true);
        assert.equal(ext.titular?.nombre, 'LUCIA VALENTINA');
        assert.equal(ext.titular?.apellido, 'GOMEZ');
        assert.equal(ext.dni, '38456789');
        assert.equal(ext.fechaNacimiento, '1994-05-14');
        assert.equal(ext.numeroTramite, 'TR-2026-88412');
        assert.equal(ext.fechaEmision, '2026-06-10');
        assert.equal(ext.fechaVencimiento, '2027-06-10');
        assert.equal(ext.tipoAutorizacion, 'ong');
        assert.equal(ext.medico?.nombre, 'Dra. Mariana Torres');
        assert.equal(ext.medico?.matricula, 'MN 145678');
        assert.equal(ext.diagnostico, 'Dolor neuropático crónico');
        assert.equal(ext.fieldTraceability?.fechaEmision?.page, 1);
        assert.equal(ext.fieldTraceability?.fechaVencimiento?.page, 1);
        assert.ok(ext.fieldTraceability?.fechaEmision?.evidenceSnippet);
    });

    await test('OCR-02.2: PDF de imagen sin texto devuelve desconocido y no infiere tipoAutorizacion ni usa el nombre de archivo como prueba', () => {
        const ext = extractDataFromDocumentText([''], 'reprocann_imagen_sintetico.pdf', 1);
        assert.equal(ext.documentType, 'desconocido');
        assert.equal(ext.isLegible, false);
        assert.equal(ext.requiresVisualOcr, true);
        assert.equal(ext.tipoAutorizacion, undefined);
        assert.equal(ext.dni, undefined);
        assert.equal(ext.fechaEmision, undefined);
        assert.equal(ext.fechaVencimiento, undefined);
    });

    await test('OCR-02.3: Consentimiento informado real con prosa médica previa extrae Profesional Médico Tratante y no asigna vencimiento aunque mencione REPROCANN', () => {
        const text = [
            'CONSENTIMIENTO INFORMADO BILATERAL — USO MEDICINAL DE CANNABIS',
            'Entre la paciente y el profesional médico',
            'interviniente se deja constancia para el trámite ante REPROCANN.',
            'Nombre y Apellido: Lucia Valentina Gomez',
            'DNI: 38.456.789',
            'Fecha de Nacimiento: 14/05/1994',
            'Profesional Médico Tratante: Dra. Mariana Torres',
            'Matrícula Nacional: MN 145678',
            'Diagnóstico: Dolor neuropático crónico',
        ].join('\n');

        const ext = extractDataFromDocumentText([text], 'adjunto_1.pdf', 1);
        assert.equal(ext.documentType, 'consentimiento');
        assert.equal(ext.medico?.nombre, 'Dra. Mariana Torres');
        assert.equal(ext.medico?.matricula, 'MN 145678');
        assert.equal(ext.fechaEmision, undefined);
        assert.equal(ext.fechaVencimiento, undefined);
        assert.equal(ext.tipoAutorizacion, undefined);
    });

    await test('OCR-02.4: Nombres y apellidos compuestos y etiquetas separadas (DNI)', () => {
        const dniText = [
            'REPÚBLICA ARGENTINA - REGISTRO NACIONAL DE LAS PERSONAS (RENAPER)',
            'DOCUMENTO NACIONAL DE IDENTIDAD',
            'Apellido: de los Santos',
            'Nombre: María del Carmen',
            'Fecha de nacimiento: 03/11/1988',
            'DNI: 33.222.111',
            'Fecha de vencimiento: 03/11/2035',
        ].join('\n');
        const extDni = extractDataFromDocumentText([dniText], 'frente.pdf', 1);
        assert.equal(extDni.documentType, 'dni');
        assert.equal(extDni.titular?.apellido, 'de los Santos');
        assert.equal(extDni.titular?.nombre, 'María del Carmen');
        assert.equal(extDni.dni, '33222111');
        assert.equal(extDni.fechaVencimiento, undefined);

        const repText = [
            'REPROCANN - CREDENCIAL',
            'Nombre y Apellido: Juan Manuel de la Fuente',
            'DNI: 30.555.444',
            'Inicio de vigencia: 01/03/2026',
            'Vigencia hasta: 01/03/2027',
        ].join('\n');
        const extRep = extractDataFromDocumentText([repText], 'doc.pdf', 1);
        assert.equal(extRep.documentType, 'reprocann');
        assert.equal(extRep.titular?.nombre, 'Juan Manuel');
        assert.equal(extRep.titular?.apellido, 'de la Fuente');
        assert.equal(extRep.fechaEmision, '2026-03-01');
        assert.equal(extRep.fechaVencimiento, '2027-03-01');
        assert.equal(extRep.tipoAutorizacion, undefined);
    });

    await test('OCR-02.5: Fechas ambiguas (solicitud/firma) no se confunden con emisión REPROCANN; trámite pendiente y conflicto en encabezado', () => {
        const repSolic = [
            'REPROCANN - CREDENCIAL',
            'Paciente: Perez, Ana',
            'DNI: 31.000.111',
            'Solicitado el: 01/01/2026',
            'Fecha de firma: 02/01/2026',
        ].join('\n');
        const extSolic = extractDataFromDocumentText([repSolic], 'doc.pdf', 1);
        assert.equal(extSolic.fechaEmision, undefined);
        assert.equal(extSolic.fechaVencimiento, undefined);

        const constancia = extractDataFromDocumentText(
            ['CONSTANCIA DE TRÁMITE EN CURSO - REPROCANN\nPaciente: Perez, Ana\nDNI: 31.000.111\nN° de Trámite: TR-2026-1001'],
            'tramite.pdf',
            1
        );
        assert.equal(constancia.documentType, 'constancia_tramite');
        assert.equal(constancia.numeroTramite, 'TR-2026-1001');

        const conflict = extractDataFromDocumentText(
            ['REPROCANN CREDENCIAL\nCONSENTIMIENTO INFORMADO BILATERAL\nDNI: 31.000.111'],
            'mixto.pdf',
            1
        );
        assert.equal(conflict.documentType, 'desconocido');
        assert.ok(conflict.warnings.some(w => w.includes('Conflicto de clasificación')));
    });

    await test('OCR-02.6: Dos identidades distintas bloquean sobrescritura y valores ausentes no pisan campos confirmados', () => {
        const currentForm = {
            nombre: 'Ana',
            apellido: 'Confirmada',
            dni: '30111222',
            fechaNacimiento: '1990-01-01',
            numeroTramite: 'TR-111',
            fechaAlta: '2026-01-01',
            fechaVencimiento: '2027-01-01',
            medicoNombre: 'Dr. Fijo',
            medicoMatricula: 'MN 1111',
            diagnosticoPrincipal: 'Diagnóstico previo',
        };

        const otherDoc = extractDataFromDocumentText(
            ['REPROCANN CREDENCIAL\nPaciente: Gomez, Lucia\nDNI: 38.456.789\nN° de Trámite: TR-999'],
            'otro.pdf',
            1
        );
        const consOther = consolidateDocumentExtractions([{ filename: 'otro.pdf', extraction: otherDoc }]);
        const blocked = applyProposalToSocioForm(currentForm, consOther.consolidated, {
            overwriteExisting: true,
            todayStr: '2026-12-21',
        });
        assert.equal(blocked.blocked, true);
        assert.equal(blocked.formData.dni, '30111222');
        assert.equal(blocked.formData.numeroTramite, 'TR-111');

        const sparseSame = extractDataFromDocumentText(
            ['REPROCANN CREDENCIAL\nPaciente: Confirmada, Ana\nDNI: 30.111.222'],
            'parcial.pdf',
            1
        );
        const consSame = consolidateDocumentExtractions([{ filename: 'parcial.pdf', extraction: sparseSame }]);
        const kept = applyProposalToSocioForm(currentForm, consSame.consolidated, {
            overwriteExisting: true,
            todayStr: '2026-12-21',
        });
        assert.equal(kept.blocked, false);
        assert.equal(kept.formData.fechaAlta, '2026-01-01');
        assert.equal(kept.formData.fechaVencimiento, '2027-01-01');
        assert.equal(kept.formData.medicoNombre, 'Dr. Fijo');
    });

    await test('OCR-02D.1: Certificado REPROCANN parcial sin fechas se clasifica como reprocann; evidencia insuficiente devuelve desconocido', () => {
        const partialRep = [
            'REPROCANN - CERTIFICADO MÉDICO',
            'Paciente: GOMEZ, LUCIA VALENTINA',
            'DNI: 38.456.789',
            'Médico tratante: Dra. Mariana Torres',
            'Diagnóstico: Dolor neuropático crónico',
        ].join('\n');
        const extPartial = extractDataFromDocumentText([partialRep], 'adjunto.pdf', 1);
        assert.equal(extPartial.documentType, 'reprocann');

        const insufficient = extractDataFromDocumentText(
            ['Nombre y Apellido: Juan Perez\nDNI: 30.111.222\nTexto genérico sin encabezado ni estructura.'],
            'reprocann_sin_evidencia.pdf',
            1
        );
        assert.equal(insufficient.documentType, 'desconocido');
    });

    await test('OCR-02D.2: Diagnóstico extenso (>300 chars) se conserva completo y >800 chars advierte acotamiento sin truncamiento silencioso', () => {
        const longDiag = 'Dolor neuropático crónico refractario secundario a lesión medular traumática dorsal con espasticidad severa, parestesias distales en miembros inferiores, alodinia mecánica persistente y trastornos del sueño asociados que no respondieron a esquemas farmacológicos convencionales de primera y segunda línea durante más de veinticuatro meses de seguimiento clínico continuo en consultorio especializado.';
        assert.ok(longDiag.length > 350 && longDiag.length < 800);
        const extLong = extractDataFromDocumentText([
            `REPROCANN - CREDENCIAL\nPaciente: Gomez, Lucia\nDNI: 38.456.789\nDiagnóstico: ${longDiag}`,
        ], 'extenso.pdf', 1);
        assert.equal(extLong.diagnostico, longDiag.replace(/\.$/, ''));

        const over800 = 'Dolor crónico neuropático persistente '.repeat(26).trim();
        assert.ok(over800.length > 800);
        const extOver = extractDataFromDocumentText([
            `REPROCANN - CREDENCIAL\nPaciente: Gomez, Lucia\nDNI: 38.456.789\nDiagnóstico: ${over800}`,
        ], 'muy_extenso.pdf', 1);
        assert.ok(extOver.diagnostico && extOver.diagnostico.length === 800);
        assert.ok(extOver.warnings.some(w => w.includes('Diagnóstico extenso')));
    });

    console.log(`=== OCR-02 SUITE COMPLETE: ${passed}/8 PASS ===`);
}

run().catch((err) => {
    console.error('OCR-02 Suite failed:', err);
    process.exit(1);
});
