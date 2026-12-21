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
    console.log('=== OCR-03 SUITE (DIAGNÓSTICOS MÚLTIPLES Y BLOQUES REPROCANN SINTÉTICOS) ===');

    await test('OCR-03.1: Diagnóstico único y breve', () => {
        const ext = extractDataFromDocumentText([
            'CONSENTIMIENTO INFORMADO\nNombre y Apellido: Ana Prueba\nDNI: 30.111.222\nDiagnóstico: Migraña crónica',
        ], 'breve.pdf', 1);
        assert.equal(ext.diagnostico, 'Migraña crónica');
    });

    await test('OCR-03.2: Diagnóstico único extenso (>900 chars) se conserva completo y se consolida', () => {
        const longText = [
            'Paciente con cuadro de dolor lumbar crónico axial e irradiado de más de cinco años de evolución',
            'secundario a discopatía degenerativa multinivel con protrusión discal L4-L5 y L5-S1, acompañado',
            'de contractura paravertebral persistente y parestesias intermitentes en miembro inferior izquierdo.',
            'Refiere escasa tolerancia gástrica a antiinflamatorios no esteroideos y respuesta parcial a kinesiología,',
            'con limitación funcional para actividades laborales de esfuerzo moderado y alteración secundaria del sueño.',
            'Indica necesidad de abordaje terapéutico complementario con seguimiento médico periódico y control clínico.',
        ].join(' ');
        assert.ok(longText.length > 500);
        const ext = extractDataFromDocumentText([
            `CONSENTIMIENTO INFORMADO\nNombre y Apellido: Ana Prueba\nDNI: 30.111.222\n•Diagnósticos:\n${longText}\nSíntomas: Dolor nocturno.\nTratamiento indicado: Aceite CBD.`,
        ], 'extenso.pdf', 1);
        assert.equal(ext.diagnostico, longText);
        const cons = consolidateDocumentExtractions([{ filename: 'extenso.pdf', extraction: ext }]);
        assert.equal(cons.consolidated.diagnosticoPrincipal, longText);
    });

    await test('OCR-03.3: Dos diagnósticos con viñetas conservan ambas descripciones y viñetas', () => {
        const page = [
            'CONSENTIMIENTO INFORMADO',
            'Nombre y Apellido: Juan Sintético',
            'DNI: 32.222.333',
            '•Diagnósticos:',
            '• Dolor neuropático crónico lumbar con compromiso radicular y limitación funcional progresiva.',
            '• Trastorno de ansiedad generalizada e insomnio secundario de conciliación y mantenimiento.',
            'Síntomas: Estrés persistente.',
            'Tratamiento indicado: Cannabis medicinal.',
        ].join('\n');
        const ext = extractDataFromDocumentText([page], 'dos_vinetas.pdf', 1);
        assert.ok(ext.diagnostico?.includes('• Dolor neuropático crónico lumbar'));
        assert.ok(ext.diagnostico?.includes('• Trastorno de ansiedad generalizada'));
        assert.ok(ext.diagnostico?.includes('\n'));
        assert.equal(/S[ií]ntomas:/i.test(ext.diagnostico || ''), false);
        assert.equal(/Tratamiento indicado:/i.test(ext.diagnostico || ''), false);

        const cons = consolidateDocumentExtractions([{ filename: 'dos_vinetas.pdf', extraction: ext }]);
        assert.equal(cons.consolidated.diagnosticoPrincipal, ext.diagnostico);
        const applied = applyProposalToSocioForm({ nombre: '', apellido: '', dni: '' }, cons.consolidated, { todayStr: '2026-12-21' });
        assert.equal(applied.formData.diagnosticoPrincipal, ext.diagnostico);
    });

    await test('OCR-03.4: Diagnóstico dividido entre páginas reconstruye el texto completo y registra páginas', () => {
        const p1 = 'CONSENTIMIENTO INFORMADO\nNombre y Apellido: Juan Sintético\nDNI: 32.222.333\n•Diagnósticos:\n• Dolor neuropático crónico secundario a lesión';
        const p2 = 'medular dorsal con espasticidad severa en miembros inferiores.\nSíntomas: Espasmos nocturnos.';
        const ext = extractDataFromDocumentText([p1, p2], 'dividido.pdf', 2);
        assert.equal(ext.diagnostico, '• Dolor neuropático crónico secundario a lesión medular dorsal con espasticidad severa en miembros inferiores.');
        assert.deepEqual(ext.fieldTraceability?.diagnosticoPrincipal?.pages, [1, 2]);
    });

    await test('OCR-03.5: Dos diagnósticos, uno de ellos dividido entre páginas', () => {
        const p1 = [
            'CONSENTIMIENTO INFORMADO',
            'Nombre y Apellido: Juan Sintético',
            'DNI: 32.222.333',
            '•Diagnósticos:',
            '• Fibromialgia primaria con dolor musculoesquelético difuso y fatiga crónica.',
            '• Trastorno del sueño crónico con insomnio de',
        ].join('\n');
        const p2 = [
            'conciliación y despertares frecuentes asociados a dolor persistente.',
            '•',
            'Síntomas: Fatiga diurna.',
            'Tratamiento indicado: Aceite sublingual.',
        ].join('\n');
        const ext = extractDataFromDocumentText([p1, p2], 'dos_dividido.pdf', 2);
        assert.ok(ext.diagnostico?.includes('• Fibromialgia primaria'));
        assert.ok(ext.diagnostico?.includes('• Trastorno del sueño crónico con insomnio de conciliación y despertares frecuentes asociados a dolor persistente.'));
        assert.equal(ext.diagnostico?.endsWith('•'), false);
        assert.deepEqual(ext.fieldTraceability?.diagnosticoPrincipal?.pages, [1, 2]);
    });

    await test('OCR-03.6: Diagnóstico seguido por Síntomas, Tratamiento indicado y cláusula legal 2.2 no los incorpora', () => {
        const p1 = [
            'CONSENTIMIENTO INFORMADO',
            'Nombre y Apellido: Juan Sintético',
            'DNI: 32.222.333',
            'Resumen de historia clínica: Paciente adulto con antecedentes laborales de esfuerzo.',
            '•Diagnósticos:',
            '• Lumbalgia crónica mecánica post esfuerzo laboral con buena tolerancia a terapia física.',
            'Síntomas: Dolor localizado.',
            'Tratamiento indicado: Fitopreparado.',
            '2.2. Diagnóstico: EL PROFESIONAL declara haber informado al paciente.',
        ].join('\n');
        const ext = extractDataFromDocumentText([p1], 'con_clausula.pdf', 1);
        assert.equal(ext.diagnostico, '• Lumbalgia crónica mecánica post esfuerzo laboral con buena tolerancia a terapia física.');
        assert.equal(/S[ií]ntomas:|Tratamiento indicado:|EL PROFESIONAL|2\.2\./i.test(ext.diagnostico || ''), false);
    });

    await test('OCR-03.7: Diagnóstico ausente permanece undefined', () => {
        const ext = extractDataFromDocumentText([
            'CONSENTIMIENTO INFORMADO BILATERAL\nNombre y Apellido: Juan Sintético\nDNI: 32.222.333\nFirma del paciente.',
        ], 'sin_diag.pdf', 1);
        assert.equal(ext.diagnostico, undefined);
    });

    await test('OCR-03.8: Documento con encabezados y pies intercalados entre páginas', () => {
        const p1 = [
            'CONSENTIMIENTO INFORMADO',
            'Nombre y Apellido: Juan Sintético',
            'DNI: 32.222.333',
            '•Diagnósticos:',
            '• Artrosis severa de rodilla derecha con limitación',
            'Página 1 de 3',
        ].join('\n');
        const p2 = [
            'REPROCANN - Ministerio de Salud',
            'Página 2 de 3',
            'funcional para la marcha prolongada.',
            '• Síndrome de túnel carpiano bilateral.',
            'Síntomas: Parestesias.',
        ].join('\n');
        const ext = extractDataFromDocumentText([p1, p2], 'headers_footers.pdf', 2);
        assert.ok(ext.diagnostico?.includes('• Artrosis severa de rodilla derecha con limitación funcional para la marcha prolongada.'));
        assert.ok(ext.diagnostico?.includes('• Síndrome de túnel carpiano bilateral.'));
        assert.equal(/Página \d|Ministerio de Salud/i.test(ext.diagnostico || ''), false);
    });

    console.log(`=== OCR-03 SUITE COMPLETE: ${passed}/8 PASS ===`);
}

run().catch((err) => {
    console.error('OCR-03 Suite failed:', err);
    process.exit(1);
});
