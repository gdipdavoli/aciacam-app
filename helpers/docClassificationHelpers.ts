export const DOC_TYPE_LABELS: Record<string, string> = {
    sin_clasificar: 'Sin clasificar (elegir tipo)',
    reprocann: 'Certificado REPROCANN',
    declaracion_jurada: 'Declaración Jurada',
    consentimiento: 'Consentimiento Informado',
    constancia_tramite: 'Constancia de Trámite',
    contrato: 'Contrato',
    contrato_autocultivo: 'Contrato de Autocultivo',
    contrato_madre: 'Contrato Madre',
    dni: 'DNI / Identidad',
};

export const SELECTABLE_DOC_TYPES = [
    'sin_clasificar',
    'reprocann',
    'declaracion_jurada',
    'consentimiento',
    'constancia_tramite',
    'contrato',
    'contrato_autocultivo',
    'contrato_madre',
    'dni',
] as const;

/**
 * Sugiere un tipo documental únicamente por coincidencia explícita del nombre de archivo.
 * Cuando no puede determinarse con certeza, devuelve 'sin_clasificar' (nunca fuerza 'reprocann').
 */
export function suggestDocTypeFromFilename(filename: string): string {
    const fnLower = (filename || '').toLowerCase();
    if (fnLower.includes('consentimiento')) return 'consentimiento';
    if (fnLower.includes('ddjj') || fnLower.includes('declaracion') || fnLower.includes('jurada')) {
        return 'declaracion_jurada';
    }
    if (fnLower.includes('reprocann')) return 'reprocann';
    if (fnLower.includes('tramite') || fnLower.includes('constancia')) return 'constancia_tramite';
    if (fnLower.includes('contrato')) return 'contrato';
    if (fnLower.includes('dni')) return 'dni';
    return 'sin_clasificar';
}

export interface AttachedDocClassificationInput {
    id: string;
    tipo: string;
    file: { name: string };
}

/**
 * Valida que ningún archivo quede sin clasificar y que no haya dos archivos con el mismo tipo documental
 * para evitar sobrescrituras silenciosas sobre documentos_socio_unique_socio_tipo.
 */
export function validateAttachedDocsClassification(docs: AttachedDocClassificationInput[]): {
    ok: boolean;
    error?: string;
    unclassifiedNames: string[];
    duplicateTypes: Array<{ tipo: string; label: string; files: string[] }>;
} {
    const unclassifiedNames: string[] = [];
    const byType = new Map<string, string[]>();

    for (const d of docs) {
        const t = (d.tipo || '').trim();
        if (!t || t === 'sin_clasificar' || t === 'desconocido') {
            unclassifiedNames.push(d.file.name);
            continue;
        }
        const list = byType.get(t) || [];
        list.push(d.file.name);
        byType.set(t, list);
    }

    const duplicateTypes: Array<{ tipo: string; label: string; files: string[] }> = [];
    for (const [tipo, files] of byType.entries()) {
        if (files.length > 1) {
            duplicateTypes.push({
                tipo,
                label: DOC_TYPE_LABELS[tipo] || tipo,
                files,
            });
        }
    }

    if (unclassifiedNames.length > 0) {
        return {
            ok: false,
            error: `Hay ${unclassifiedNames.length} archivo(s) sin clasificar (${unclassifiedNames.join(', ')}). Seleccioná el tipo documental de cada uno antes de continuar.`,
            unclassifiedNames,
            duplicateTypes,
        };
    }

    if (duplicateTypes.length > 0) {
        const first = duplicateTypes[0];
        return {
            ok: false,
            error: `Hay múltiples archivos asignados como "${first.label}" (${first.files.join(', ')}). Corregí la clasificación o quitá el duplicado para evitar sobrescrituras.`,
            unclassifiedNames,
            duplicateTypes,
        };
    }

    return { ok: true, unclassifiedNames: [], duplicateTypes: [] };
}
