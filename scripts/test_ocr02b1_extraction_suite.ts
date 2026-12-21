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
    console.log('=== OCR-02B.1 SUITE (DIAGNÓSTICO MULTIPÁGINA, DOMICILIO Y MÉDICO) ===');

    await test('OCR-02B.1-01: Diagnóstico completo en una página', () => {
        const p1 = [
            'REPROCANN - CREDENCIAL',
            'Paciente: Perez, Juan',
            'DNI: 30.111.222',
            'Diagnóstico: Dolor neuropático crónico refractario a tratamiento convencional',
            'Médico tratante: Dr. Alberto Ruiz',
        ].join('\n');
        const ext = extractDataFromDocumentText([p1], 'reprocann_1p.pdf', 1);
        assert.equal(ext.diagnostico, 'Dolor neuropático crónico refractario a tratamiento convencional');
        assert.deepEqual(ext.fieldTraceability?.diagnosticoPrincipal?.pages, [1]);
    });

    await test('OCR-02B.1-02: Diagnóstico dividido entre dos páginas con encabezado/pie de página', () => {
        const p1 = [
            'REPROCANN - CREDENCIAL DE AUTORIZACIÓN',
            'Paciente: Gomez, Lucia',
            'DNI: 38.456.789',
            'Diagnóstico: Dolor neuropático crónico secundario a',
            'Página 1 de 2',
        ].join('\n');
        const p2 = [
            'REPROCANN - Ministerio de Salud de la Nación',
            'Página 2 de 2',
            'lesión medular traumática dorsal con espasticidad severa',
            'Antecedentes: Sin alergias conocidas',
        ].join('\n');
        const ext = extractDataFromDocumentText([p1, p2], 'reprocann_2p.pdf', 2);
        assert.equal(
            ext.diagnostico,
            'Dolor neuropático crónico secundario a lesión medular traumática dorsal con espasticidad severa'
        );
        assert.deepEqual(ext.fieldTraceability?.diagnosticoPrincipal?.pages, [1, 2]);
        assert.equal(ext.fieldTraceability?.diagnosticoPrincipal?.page, 1);
    });

    await test('OCR-02B.1-03: Diagnóstico de varias líneas en una misma página', () => {
        const p1 = [
            'CONSENTIMIENTO INFORMADO BILATERAL',
            'Nombre y Apellido: Lucia Gomez',
            'DNI: 38.456.789',
            'Indicación clínica:',
            'Epilepsia focal farmacorresistente',
            'con crisis parciales complejas',
            'de evolución prolongada',
            'Tratamiento: Aceite de cannabis medicinal',
        ].join('\n');
        const ext = extractDataFromDocumentText([p1], 'consentimiento_multilinea.pdf', 1);
        assert.equal(
            ext.diagnostico,
            'Epilepsia focal farmacorresistente con crisis parciales complejas de evolución prolongada'
        );
    });

    await test('OCR-02B.1-04: Domicilio presente solamente en REPROCANN', () => {
        const rep = extractDataFromDocumentText([
            'REPROCANN - CREDENCIAL',
            'Paciente: Gomez, Lucia',
            'DNI: 38.456.789',
            'Domicilio: Av. Illia 450',
            'Localidad: San Luis',
        ].join('\n'), 'reprocann.pdf', 1);
        const cons = extractDataFromDocumentText([
            'CONSENTIMIENTO INFORMADO BILATERAL',
            'Nombre y Apellido: Lucia Gomez',
            'DNI: 38.456.789',
        ].join('\n'), 'consentimiento.pdf', 1);

        const res = consolidateDocumentExtractions([
            { filename: 'reprocann.pdf', extraction: rep },
            { filename: 'consentimiento.pdf', extraction: cons },
        ]);
        assert.equal(res.consolidated.direccion, 'Av. Illia 450');
        assert.equal(res.consolidated.localidad, 'San Luis');
        assert.equal(res.conflicts.filter(c => c.field === 'direccion').length, 0);
    });

    await test('OCR-02B.1-05: Domicilio presente solamente en Consentimiento Bilateral', () => {
        const rep = extractDataFromDocumentText([
            'REPROCANN - CREDENCIAL',
            'Paciente: Gomez, Lucia',
            'DNI: 38.456.789',
        ].join('\n'), 'reprocann.pdf', 1);
        const cons = extractDataFromDocumentText([
            'CONSENTIMIENTO INFORMADO BILATERAL',
            'Nombre y Apellido: Lucia Gomez',
            'DNI: 38.456.789',
            'Domicilio real: Rivadavia 1230 Piso 2',
            'Localidad: Villa Mercedes',
        ].join('\n'), 'consentimiento.pdf', 1);

        const res = consolidateDocumentExtractions([
            { filename: 'reprocann.pdf', extraction: rep },
            { filename: 'consentimiento.pdf', extraction: cons },
        ]);
        assert.equal(res.consolidated.direccion, 'Rivadavia 1230 Piso 2');
        assert.equal(res.consolidated.localidad, 'Villa Mercedes');
    });

    await test('OCR-02B.1-06: Domicilio coincidente en ambos documentos no genera conflicto', () => {
        const rep = extractDataFromDocumentText([
            'REPROCANN - CREDENCIAL',
            'Paciente: Gomez, Lucia',
            'DNI: 38.456.789',
            'Domicilio: San Martín 820',
        ].join('\n'), 'reprocann.pdf', 1);
        const cons = extractDataFromDocumentText([
            'CONSENTIMIENTO INFORMADO BILATERAL',
            'Nombre y Apellido: Lucia Gomez',
            'DNI: 38.456.789',
            'Dirección: San Martin 820',
        ].join('\n'), 'consentimiento.pdf', 1);

        const res = consolidateDocumentExtractions([
            { filename: 'reprocann.pdf', extraction: rep },
            { filename: 'consentimiento.pdf', extraction: cons },
        ]);
        assert.equal(res.consolidated.direccion, 'San Martín 820');
        assert.equal(res.conflicts.filter(c => c.field === 'direccion').length, 0);
    });

    await test('OCR-02B.1-07: Domicilios contradictorios generan conflicto y no sobrescriben dato validado por operador', () => {
        const rep = extractDataFromDocumentText([
            'REPROCANN - CREDENCIAL',
            'Paciente: Gomez, Lucia',
            'DNI: 38.456.789',
            'Domicilio: Belgrano 100',
        ].join('\n'), 'reprocann.pdf', 1);
        const cons = extractDataFromDocumentText([
            'CONSENTIMIENTO INFORMADO BILATERAL',
            'Nombre y Apellido: Lucia Gomez',
            'DNI: 38.456.789',
            'Domicilio: Mitre 950',
        ].join('\n'), 'consentimiento.pdf', 1);

        const res = consolidateDocumentExtractions([
            { filename: 'reprocann.pdf', extraction: rep },
            { filename: 'consentimiento.pdf', extraction: cons },
        ]);
        const conflict = res.conflicts.find(c => c.field === 'direccion');
        assert.ok(conflict);
        assert.equal(conflict.valueA, 'Belgrano 100');
        assert.equal(conflict.valueB, 'Mitre 950');

        const applied = applyProposalToSocioForm(
            { nombre: 'Lucia', apellido: 'Gomez', dni: '38456789', direccion: 'Domicilio Validado 555' },
            res.consolidated,
            { overwriteExisting: false, todayStr: '2026-12-21' }
        );
        assert.equal(applied.formData.direccion, 'Domicilio Validado 555');
    });

    await test('OCR-02B.1-08: Nombre del médico con diferentes etiquetas y matrícula complementaria', () => {
        const labels = [
            ['Médico tratante: Dr. Carlos Alberto Vega\nMatrícula Nacional: MN 45678', 'Dr. Carlos Alberto Vega'],
            ['Profesional médico tratante: Dra. Mariana Torres\nMN 145678', 'Dra. Mariana Torres'],
            ['Profesional interviniente: Dra. Sofía del Valle\nMP 9876', 'Dra. Sofía del Valle'],
            ['Médico responsable: Dr. Juan Manuel Paz\nMatrícula Provincial: MP 2233', 'Dr. Juan Manuel Paz'],
            ['Nombre y apellido del profesional: Dra. Laura Gómez\nMN 33445', 'Dra. Laura Gómez'],
        ];
        for (const [snippet, expected] of labels) {
            const ext = extractDataFromDocumentText(
                [`CONSENTIMIENTO INFORMADO BILATERAL\nNombre y Apellido: Ana Prueba\nDNI: 30.111.222\n${snippet}`],
                'doc.pdf',
                1
            );
            assert.equal(ext.medico?.nombre, expected);
            assert.ok(ext.medico?.matricula);
        }
    });

    await test('OCR-02B.1-09: Médico mencionado en prosa introductoria y correctamente identificado en otro apartado', () => {
        const text = [
            'CONSENTIMIENTO INFORMADO BILATERAL',
            'El paciente acuerda con el profesional médico interviniente las pautas del tratamiento.',
            'También se deja constancia del médico responsable según normativa.',
            'Nombre y Apellido: Ana Prueba',
            'DNI: 30.111.222',
            'Profesional interviniente: Dra. Elena Morales',
            'Matrícula Nacional: MN 77889',
        ].join('\n');
        const ext = extractDataFromDocumentText([text], 'consentimiento.pdf', 1);
        assert.equal(ext.medico?.nombre, 'Dra. Elena Morales');
        assert.equal(ext.medico?.matricula, 'MN 77889');
    });

    await test('OCR-02B.1-10: Campos ausentes permanecen vacíos sin inferencia', () => {
        const ext = extractDataFromDocumentText([
            'CONSENTIMIENTO INFORMADO BILATERAL',
            'Entre el paciente y el profesional médico actuante se firma el presente.',
            'Nombre y Apellido: Ana Prueba',
            'DNI: 30.111.222',
        ].join('\n'), 'minimo.pdf', 1);
        assert.equal(ext.domicilio, undefined);
        assert.equal(ext.localidad, undefined);
        assert.equal(ext.medico?.nombre, undefined);
        assert.equal(ext.diagnostico, undefined);
        assert.equal(ext.fechaEmision, undefined);
        assert.equal(ext.fechaVencimiento, undefined);
        assert.equal(ext.tipoAutorizacion, undefined);
    });

    console.log(`=== OCR-02B.1 SUITE COMPLETE: ${passed}/10 PASS ===`);
}

run().catch((err) => {
    console.error('OCR-02B.1 Suite failed:', err);
    process.exit(1);
});
