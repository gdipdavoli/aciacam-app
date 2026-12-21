/**
 * app/lib/ocr-contract.ts
 *
 * ACIACAM APP - Contrato Unificado de Extracción Documental (Sprint UX-03C)
 *
 * Centraliza las estructuras, validaciones y reglas para:
 * 1. Extracción de capa de texto digital (optimización local server-side).
 * 2. Adaptador a Agent Core / Gemini Vision (cuando esté habilitado).
 * 3. Cotejo de identidad (DNI documento vs socio) y auditoría de revisión humana.
 *
 * REGLA DE ORO: Ninguna extracción sustituye la validación humana obligatoria.
 * Los datos extraídos son asistencias que deben ser explícitamente confirmados.
 */

import { isValidCalendarDate } from '@/app/lib/date-format';
import * as zlib from 'zlib';
import { extractText } from 'unpdf';

export type ExtractionSource = 'agent_core_gemini' | 'local_text_layer' | 'manual';
export type FieldOrigin = 'ocr_visual' | 'pdf_text_layer' | 'previous_draft' | 'manual_input' | 'registered_record';
export type FieldReviewStatus = 'pending_review' | 'confirmed' | 'rejected' | 'not_detected';

export interface FieldTraceability {
    value: string | null;
    confidence: number;
    source?: ExtractionSource;
    origin?: FieldOrigin;
    sourceReference?: string;
    sourceDocument?: string;
    page?: number;
    pages?: number[];
    evidenceSnippet?: string;
    reviewStatus?: FieldReviewStatus;
    requiresReview?: boolean;
    warnings?: string[];
}

export type DetectedDocType = 
    | 'reprocann'
    | 'consentimiento'
    | 'constancia_tramite'
    | 'dni'
    | 'receta'
    | 'desconocido';

export interface UnifiedDocumentExtraction {
    documentType: DetectedDocType;
    numeroTramite?: string;
    titular?: {
        nombre?: string;
        apellido?: string;
    };
    dni?: string;
    fechaNacimiento?: string; // YYYY-MM-DD
    domicilio?: string;
    localidad?: string;
    fechaEmision?: string;    // YYYY-MM-DD
    fechaVencimiento?: string;// YYYY-MM-DD
    tipoAutorizacion?: 'autocultivo' | 'solidario' | 'ong' | string;
    medico?: {
        nombre?: string;
        matricula?: string;
    };
    diagnostico?: string;
    confidence: {
        overall: number; // 0.0 a 1.0
        fields: Record<string, number>;
    };
    isLegible: boolean;
    extractionSource: ExtractionSource;
    sourceDescription: string;
    warnings: string[];
    errors: string[];
    humanValidated: boolean;
    validatedBy?: string;
    validatedAt?: string;

    // UX-03C.1 y UX-03D: Diagnóstico granular, trazabilidad y soporte multi-documento
    totalPages?: number;
    requiresVisualOcr?: boolean;
    hasImageOnlyLayer?: boolean;
    detectedFieldsCount?: number;
    fieldTraceability?: Record<string, FieldTraceability>;
    canRetryGemini?: boolean;
    failureReason?: string;
}

export interface DocumentConflict {
    field: string;
    label: string;
    fileA: string;
    valueA: string;
    fileB: string;
    valueB: string;
}

export interface ConsolidatedDocumentResult {
    consolidated: Partial<{
        nombre: string;
        apellido: string;
        dni: string;
        fechaNacimiento: string;
        direccion: string;
        localidad: string;
        numeroTramite: string;
        fechaAlta: string;
        fechaVencimiento: string;
        tipoVinculacion: string;
        medicoNombre: string;
        medicoMatricula: string;
        diagnosticoPrincipal: string;
        fuenteExtraccion: string;
        camposExtraidos: string[];
    }>;
    conflicts: DocumentConflict[];
    fieldTraceability: Record<string, FieldTraceability>;
    documentSummaries: Array<{
        filename: string;
        docType: DetectedDocType;
        totalPages: number;
        requiresVisualOcr: boolean;
        isLegible: boolean;
        detectedFields: string[];
        warnings: string[];
        confidence: number;
        extraction: UnifiedDocumentExtraction;
    }>;
}

// Backward compatibility alias
export type OcrExtractedReprocann = {
    numeroTramite: string;
    titular: {
        nombre: string;
        apellido: string;
    };
    dni: string;
    fechaEmision: string;
    fechaVencimiento: string;
    tipoAutorizacion: string;
    medico?: {
        nombre?: string;
        matricula?: string;
    };
    confidence: {
        overall: number;
        numeroTramite?: number;
        fechas?: number;
        titular?: number;
    };
    humanValidated: boolean;
    validatedBy?: string;
    validatedAt?: string;
};

export interface OcrValidationResult {
    valid: boolean;
    errors: string[];
    warnings: string[];
    data?: UnifiedDocumentExtraction;
}

/**
 * Normaliza y valida una fecha extraída en formatos comunes argentinos (DD/MM/YYYY o YYYY-MM-DD)
 * retornando formato canónico YYYY-MM-DD o null si es inválida.
 */
export function normalizeCalendarDate(rawDate: string): string | null {
    if (!rawDate) return null;
    const clean = rawDate.trim();

    // Caso YYYY-MM-DD
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
        return isValidCalendarDate(clean) ? clean : null;
    }

    // Caso DD/MM/YYYY o DD-MM-YYYY
    const dmyMatch = clean.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
    if (dmyMatch) {
        const day = dmyMatch[1].padStart(2, '0');
        const month = dmyMatch[2].padStart(2, '0');
        const year = dmyMatch[3];
        const iso = `${year}-${month}-${day}`;
        return isValidCalendarDate(iso) ? iso : null;
    }

    return null;
}

/**
 * Normaliza un número de DNI removiendo puntos, espacios y caracteres no numéricos.
 */
export function normalizeDni(rawDni?: string | null): string {
    if (!rawDni) return '';
    return rawDni.replace(/\D/g, '').trim();
}

/**
 * Valida cotejo de identidad entre el DNI de un documento y el DNI de un socio.
 */
export function validateIdentityMatch(docDni?: string | null, partnerDni?: string | null): {
    match: boolean;
    normalizedDoc: string;
    normalizedPartner: string;
} {
    const docClean = normalizeDni(docDni);
    const partnerClean = normalizeDni(partnerDni);

    if (!docClean || !partnerClean) {
        return { match: false, normalizedDoc: docClean, normalizedPartner: partnerClean };
    }

    return {
        match: docClean === partnerClean,
        normalizedDoc: docClean,
        normalizedPartner: partnerClean
    };
}

export interface IdentityComparisonResult {
    status: 'match' | 'dni_mismatch' | 'name_mismatch' | 'insufficient_data';
    blocked: boolean;
    reason?: string;
    docDni?: string;
    targetDni?: string;
}

function normalizePersonName(nombre?: string | null, apellido?: string | null): string {
    return `${nombre || ''} ${apellido || ''}`
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Compara la identidad extraída de un documento contra un socio o borrador objetivo.
 * Bloquea aplicación automática ante discrepancia de DNI o discrepancia de nombre cuando no existe DNI.
 */
export function compareIdentityWithTarget(
    extracted: { dni?: string | null; nombre?: string | null; apellido?: string | null },
    target: { dni?: string | null; nombre?: string | null; apellido?: string | null }
): IdentityComparisonResult {
    const docDni = normalizeDni(extracted.dni);
    const targetDni = normalizeDni(target.dni);

    if (docDni && targetDni) {
        if (docDni !== targetDni) {
            return {
                status: 'dni_mismatch',
                blocked: true,
                reason: `Discrepancia crítica: el DNI detectado (${docDni}) no coincide con el registrado (${targetDni}).`,
                docDni,
                targetDni,
            };
        }
        return { status: 'match', blocked: false, docDni, targetDni };
    }

    const docName = normalizePersonName(extracted.nombre, extracted.apellido);
    const targetName = normalizePersonName(target.nombre, target.apellido);
    if (docName && targetName) {
        const docTokens = new Set(docName.split(' ').filter(t => t.length >= 2));
        const targetTokens = targetName.split(' ').filter(t => t.length >= 2);
        const shared = targetTokens.filter(t => docTokens.has(t));
        if (shared.length === 0) {
            return {
                status: 'name_mismatch',
                blocked: true,
                reason: 'El titular detectado en el documento no coincide con el titular actual (sin DNI para confirmar).',
                docDni: docDni || undefined,
                targetDni: targetDni || undefined,
            };
        }
        return { status: 'match', blocked: false, docDni: docDni || undefined, targetDni: targetDni || undefined };
    }

    return {
        status: 'insufficient_data',
        blocked: false,
        reason: 'Sin DNI ni nombre completo suficiente en el documento para cotejo automático; requiere revisión humana.',
        docDni: docDni || undefined,
        targetDni: targetDni || undefined,
    };
}

/**
 * Extrae la capa de texto de un Buffer PDF decodificando streams no comprimidos
 * y streams comprimidos con FlateDecode mediante zlib. (Método síncrono para fallback).
 */
export function extractTextFromPdfBuffer(buffer: Buffer): string {
    const raw = buffer.toString('binary');
    let fullText = '';

    // 1. Fragmentos directos de texto Tj / TJ no comprimidos
    const tjDirect = raw.match(/\(([^)]+)\)\s*Tj/g) || [];
    for (const m of tjDirect) {
        fullText += m.replace(/^\(/, '').replace(/\)\s*Tj$/, '') + ' ';
    }

    // 2. Extraer y descomprimir streams FlateDecode
    const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
    let match: RegExpExecArray | null;

    while ((match = streamRegex.exec(raw)) !== null) {
        const sIndex = match.index;
        const streamHeader = raw.substring(Math.max(0, sIndex - 200), sIndex);
        const isFlate = streamHeader.includes('/FlateDecode');

        const streamStart = sIndex + match[0].indexOf('\n') + 1;
        const streamEnd = sIndex + match[0].lastIndexOf('endstream') - 1;
        if (streamEnd <= streamStart) continue;

        const slice = buffer.subarray(streamStart, streamEnd);

        if (isFlate) {
            try {
                const decompressed = zlib.inflateSync(slice).toString('utf-8');
                const tjMatches = decompressed.match(/\(([^)]+)\)\s*Tj/g) || [];
                for (const tm of tjMatches) {
                    fullText += tm.replace(/^\(/, '').replace(/\)\s*Tj$/, '') + ' ';
                }
                const arrayMatches = decompressed.match(/\[(.*?)\]\s*TJ/g) || [];
                for (const arr of arrayMatches) {
                    const subTexts = arr.match(/\(([^)]+)\)/g) || [];
                    for (const st of subTexts) {
                        fullText += st.slice(1, -1) + ' ';
                    }
                }
            } catch {
                // Stream con formato alternativo o no zlib, continuar
            }
        }
    }

    // 3. Fallback de cadenas legibles en el buffer bruto
    const asciiText = buffer.toString('utf-8', 0, Math.min(buffer.length, 100000));
    fullText += ' ' + asciiText;

    return fullText.replace(/\s+/g, ' ').trim();
}

/**
 * Extrae texto digital de un PDF de forma asíncrona mediante unpdf (PDF.js oficial).
 * Soporta documentos multipágina, fuentes con ToUnicode CMaps y compresión estándar.
 */
function repairLatin1Encoding(raw: string): string {
    if (!raw || (!raw.includes('Ã') && !raw.includes('Â'))) return raw;
    try {
        const repaired = Buffer.from(raw, 'latin1').toString('utf8');
        return repaired.includes('\uFFFD') ? raw : repaired;
    } catch {
        return raw;
    }
}

export async function extractTextFromPdfBufferAsync(buffer: Buffer | Uint8Array): Promise<{
    text: string;
    pages: string[];
    totalPages: number;
    isLikelyImageOnly: boolean;
}> {
    try {
        let uint8: Uint8Array;
        if (Buffer.isBuffer(buffer)) {
            uint8 = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        } else if (buffer instanceof Uint8Array) {
            uint8 = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        } else {
            const buf = Buffer.from(buffer as any);
            uint8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        }
        const { text, totalPages } = await extractText(uint8, { mergePages: false });
        const rawPages: string[] = Array.isArray(text)
            ? text.map(p => repairLatin1Encoding(String(p || '')).trim())
            : [repairLatin1Encoding(String(text || '')).trim()];
        const mergedText = rawPages.join('\n').trim();
        const numPages = totalPages || rawPages.length || 1;

        // Si hay menos de 220 caracteres en total o menos de 75 caracteres promedio por página,
        // es un documento que depende primordialmente de imágenes rasterizadas (ej. escaneo sin OCR)
        const isLikelyImageOnly = mergedText.length < 220 || (numPages > 0 && mergedText.length / numPages < 75);

        return {
            text: mergedText,
            pages: rawPages,
            totalPages: numPages,
            isLikelyImageOnly
        };
    } catch (e: any) {
        // Fallback a parser binario básico de streams si unpdf encuentra una estructura no estándar
        const fallbackBuf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
        const fallbackText = extractTextFromPdfBuffer(fallbackBuf);
        return {
            text: fallbackText,
            pages: [fallbackText],
            totalPages: 1,
            isLikelyImageOnly: fallbackText.length < 150
        };
    }
}

/**
 * Sanea y valida estrictamente el nombre del profesional médico extraído de capa de texto local.
 * REGLA CLÍNICA UX-03D.1: La lectura de texto NO equivale a interpretación clínica.
 * Descarta fragmentos narrativos, frases jurídicas y palabras de enlace.
 */
export function sanitizeLocalDoctorName(raw: string | undefined): string | undefined {
    if (!raw) return undefined;
    const trimmed = raw.trim();

    // Palabras/frases de parada narrativas o jurídicas (evita falsos positivos sin bloquear apellidos como "Del Valle")
    const narrativePhraseStopWords = [
        'de la salud', 'de la asociacion', 'de la asociación', 'actuante', 'tratante', 'responsable',
        'conforme', 'según', 'segun', 'declara', 'manifiesta', 'informa', 'informado',
        'paciente', 'asociación', 'asociacion', 'efectos', 'adversos', 'riesgos',
        'beneficios', 'tratamiento', 'marco', 'legal', 'normativa', 'decreto', 'ley',
        'certificado', 'reprocann', 'titular', 'socio', 'firma', 'sello',
        'aclaración', 'aclaracion', 'suscribe', 'interviniente', 'garantía', 'garantia'
    ];
    const lower = trimmed.toLowerCase();
    for (const sw of narrativePhraseStopWords) {
        if (lower.includes(sw)) return undefined;
    }
    if (/\b(?:que|para|por|con)\b/i.test(lower)) return undefined;

    // Limpiar prefijo Dr. / Dra. / Médico / Profesional
    const cleanPrefix = trimmed.replace(/^(?:dr\.|dra\.|profesional|médico|medico)[\s:\.]*/i, '').trim();
    const words = cleanPrefix.split(/\s+/).filter(Boolean);

    // Entre 2 y 5 palabras (admite segundo nombre, inicial con punto "A." o partícula "de"/"del")
    if (words.length < 2 || words.length > 5) {
        return undefined;
    }

    const particles = new Set(['de', 'del', 'la', 'las', 'los', 'y']);
    let properNameCount = 0;
    for (const w of words) {
        if (particles.has(w.toLowerCase())) continue;
        if (/^[A-ZÁÉÍÓÚÑ]\.?$/.test(w) || /^[A-ZÁÉÍÓÚÑ][A-ZÁÉÍÓÚÑa-záéíóúñ'\-]+$/.test(w)) {
            properNameCount++;
            continue;
        }
        return undefined;
    }
    if (properNameCount < 2) return undefined;

    const hasDra = /\bdra\.?/i.test(trimmed);
    const hasDr = /\bdr\.?/i.test(trimmed);
    const prefix = hasDra ? 'Dra. ' : (hasDr ? 'Dr. ' : '');

    return `${prefix}${words.join(' ')}`;
}

/**
 * Sanea y valida estrictamente el diagnóstico médico (aplicable tanto a extracción local como Agent Core / Gemini).
 * REGLA CLÍNICA UX-03D.3: 
 * 1. Delimitar y extraer únicamente la patología / afección clínica.
 * 2. Si el texto incluye secciones posteriores como 'Antecedentes:', 'Tratamiento:', 'Evolución:', 'Firma:', etc.,
 *    recortar estrictamente antes de dichas secciones.
 * 3. NUNCA admitir fragmentos narrativos genéricos, cláusulas legales ni advertencias.
 */
export function sanitizeDiagnosisWithMeta(
    raw: string | undefined,
    options?: { isStructuredBlock?: boolean }
): { value?: string; truncated: boolean } {
    if (!raw) return { value: undefined, truncated: false };
    const isBlock = Boolean(options?.isStructuredBlock);
    const rawLower = raw.toLowerCase().trim();

    if (/\by\s+su\s+evoluci[oó]n\b/i.test(rawLower) || /^\s*y\s+su\b/i.test(rawLower)) {
        return { value: undefined, truncated: false };
    }

    let trimmed = raw.replace(/\r/g, '').trim();

    trimmed = trimmed.replace(/^[\u2022\u25CF\u25AA\-\*\s]*(?:diagn[oó]sticos?(?:\s*m[eé]dicos?)?|patolog[ií]as?|indicaci[oó]n\s*cl[ií]nica|cuadro(?:\s*cl[ií]nico)?|dx)[\s:\.#\-]*/i, '').trim();

    if (!isBlock) {
        const sectionDelimiter = /(?:\.|\;|\n)\s*(?:antecedentes|s[ií]ntomas|tratamiento(?:\s+indicado)?|evoluci[oó]n|historia(?:\s*cl[ií]nica)?|firma|sello|matr[ií]cula|posolog[ií]a|plan|m[eé]dico(?:\s*(?:tratante|actuante|responsable))?|profesional(?:\s*(?:tratante|interviniente|responsable))?|paciente\s*manifiesta|domicilio|direcci[oó]n|localidad|observaciones|sujeto\s+a|documento\s+sint[eé]tico|declaraci[oó]n\s+jurada|consentimiento\s+informado)\b|\s+(?:antecedentes|s[ií]ntomas|tratamiento(?:\s+indicado)?|evoluci[oó]n|firma|sello|matr[ií]cula|posolog[ií]a|plan)\s*:/i;
        const delimMatch = trimmed.match(sectionDelimiter);
        if (delimMatch && delimMatch.index !== undefined && delimMatch.index > 0) {
            trimmed = trimmed.substring(0, delimMatch.index).trim();
        }
        trimmed = trimmed.replace(/\s+/g, ' ').replace(/[\.\,\;\:\-\s]+$/, '').trim();
    } else {
        // Modo bloque estructurado: preservar viñetas que separan diagnósticos y reconstruir líneas partidas por salto de página
        const lines = trimmed
            .split('\n')
            .map(l => l.trim())
            .filter(l => l.length > 0 && !/^[\u2022\u25CF\u25AA\-\*]$/.test(l));
        const rebuilt: string[] = [];
        for (const line of lines) {
            const startsBullet = /^[\u2022\u25CF\u25AA\-\*]/.test(line) || /^\d+[\.\)]\s+/.test(line);
            if (startsBullet || rebuilt.length === 0) {
                rebuilt.push(line.replace(/^[\u2022\u25CF\u25AA]\s*/, '• '));
            } else {
                rebuilt[rebuilt.length - 1] = `${rebuilt[rebuilt.length - 1]} ${line}`;
            }
        }
        trimmed = rebuilt.join('\n').replace(/[\,\;\:\-\s]+$/, '').trim();
    }

    if (/^(?:y|o|e|u|de|del|la|el|los|las|su|sus|con|sin)\b/i.test(trimmed)) {
        return { value: undefined, truncated: false };
    }

    if (trimmed.length < 3) return { value: undefined, truncated: false };

    const lower = trimmed.toLowerCase();

    if (isBlock) {
        const legalBlockPatterns = [
            /\bel\s+profesional\b/i,
            /\bresponsabilidad\s+exclusiva\b/i,
            /\bley\s+27\.?350\b/i,
            /\bconsentimiento\s+informado\b/i,
            /\bdeclaraci[oó]n\s+jurada\b/i,
        ];
        for (const pat of legalBlockPatterns) {
            if (pat.test(lower)) return { value: undefined, truncated: false };
        }
    } else {
        const narrativePhrasePatterns = [
            /\by\s+no\s+refiere\b/i,
            /\bno\s+refiere\s+efectos\b/i,
            /\befectos\s+adversos\b/i,
            /\brefiere\b/i,
            /\bpresenta\s+cuadro\b/i,
            /\btolerancia\b/i,
            /\bbuena\s+tolerancia\b/i,
            /\bseg[uú]n\s+criterio\b/i,
            /\bgarant[ií]a\s+de\b/i,
            /\bper[ií]odo\s+de\b/i,
            /\bsujet[oa]\s+a\b/i,
            /\bconstat[oó]\b/i
        ];
        for (const pattern of narrativePhrasePatterns) {
            if (pattern.test(lower)) return { value: undefined, truncated: false };
        }

        const legalOrNarrativeWords = [
            'ley', 'decreto', 'normativa', 'conforme', 'artículo', 'articulo',
            'resolución', 'resolucion', 'garantía', 'garantia', 'resultado',
            'efectos', 'secundarios', 'adversos', 'riesgos', 'consentimiento',
            'informado', 'reprocann', 'programa', 'ministerio', 'salud',
            'declaración', 'declaracion', 'jurada', 'manifiesta', 'declara',
            'asociación', 'asociacion', 'según', 'segun', 'indica'
        ];
        for (const w of legalOrNarrativeWords) {
            if (new RegExp(`(?:^|[^a-záéíóúñ])${w}(?:$|[^a-záéíóúñ])`, 'i').test(lower)) {
                return { value: undefined, truncated: false };
            }
        }
    }

    const MAX_DIAGNOSIS_LEN = isBlock ? 4000 : 800;
    if (trimmed.length > MAX_DIAGNOSIS_LEN) {
        return {
            value: trimmed.slice(0, MAX_DIAGNOSIS_LEN).trim(),
            truncated: true,
        };
    }

    return { value: trimmed, truncated: false };
}

export function sanitizeDiagnosis(raw: string | undefined): string | undefined {
    return sanitizeDiagnosisWithMeta(raw).value;
}

export function sanitizeLocalDiagnosis(raw: string | undefined): string | undefined {
    return sanitizeDiagnosis(raw);
}

/**
 * Normaliza y valida la matrícula médica extraída de capa de texto local.
 */
export function sanitizeLocalMatricula(rawMatricula?: string, fullContext?: string): string | undefined {
    if (!rawMatricula) return undefined;
    let val = rawMatricula.trim().replace(/^[:\.\-#\s]+/, '');
    if (!val || !/\d{3,}/.test(val)) return undefined;

    const hasMN = /^(?:mn|m\.n\.)/i.test(val);
    const hasMP = /^(?:mp|m\.p\.)/i.test(val);

    if (hasMN) {
        val = val.replace(/^(?:mn|m\.n\.)\s*/i, 'MN ').trim();
    } else if (hasMP) {
        val = val.replace(/^(?:mp|m\.p\.)\s*/i, 'MP ').trim();
    } else if (fullContext) {
        if (/matr[ií]cula\s*nacional|\bm\.?n\.?\b/i.test(fullContext)) {
            val = `MN ${val}`;
        } else if (/matr[ií]cula\s*provincial|\bm\.?p\.?\b/i.test(fullContext)) {
            val = `MP ${val}`;
        }
    }
    return val.replace(/\s+/g, ' ').trim();
}

function findFieldPageAndEvidence(pages: string[], value: string | undefined): { page?: number; evidenceSnippet?: string } {
    if (!value || !pages || pages.length === 0) return {};
    const needle = value.trim();
    const digitsOnly = needle.replace(/\D/g, '');
    const isoDate = needle.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const dateVariants = isoDate
        ? [
            `${isoDate[3]}/${isoDate[2]}/${isoDate[1]}`,
            `${isoDate[3]}-${isoDate[2]}-${isoDate[1]}`,
            `${Number(isoDate[3])}/${Number(isoDate[2])}/${isoDate[1]}`,
          ]
        : [];
    for (let i = 0; i < pages.length; i++) {
        const pageText = pages[i] || '';
        const lower = pageText.toLowerCase();
        let idx = lower.indexOf(needle.toLowerCase());
        if (idx < 0 && dateVariants.length > 0) {
            for (const dv of dateVariants) {
                idx = pageText.indexOf(dv);
                if (idx >= 0) break;
            }
        }
        if (idx < 0 && digitsOnly.length >= 6) {
            idx = pageText.replace(/\./g, '').indexOf(digitsOnly);
        }
        if (idx >= 0) {
            const start = Math.max(0, idx - 24);
            const end = Math.min(pageText.length, idx + needle.length + 32);
            const snippet = pageText.slice(start, end).replace(/\s+/g, ' ').trim();
            return { page: i + 1, evidenceSnippet: snippet.slice(0, 80) };
        }
    }
    return { page: 1 };
}

/**
 * Analiza el texto extraído de un documento (string o array de páginas) para identificar campos canónicos.
 */
export function extractDataFromDocumentText(textOrPages: string | string[], filename?: string, totalPages = 1): UnifiedDocumentExtraction {
    const warnings: string[] = [];
    const errors: string[] = [];
    const fieldsConf: Record<string, number> = {};

    const pages = Array.isArray(textOrPages) ? textOrPages : [textOrPages || ''];
    const cleanText = pages.join('\n').trim();
    const effectiveTotalPages = Math.max(totalPages, pages.length || 1);
    const fnLower = (filename || '').toLowerCase();
    const textLower = cleanText.toLowerCase();

    // 1. Detección de tipo de documento exclusivamente desde evidencia documental (nunca por nombre de archivo)
    let docType: DetectedDocType = 'desconocido';
    const headerLower = textLower.slice(0, 350);

    const hasReprocannBrand = textLower.includes('reprocann') || textLower.includes('programa de cannabis');
    const hasReprocannHeader = headerLower.includes('reprocann') || headerLower.includes('programa de cannabis');
    const hasReprocannCredHeader = hasReprocannHeader && (
        headerLower.includes('credencial') ||
        headerLower.includes('certificado') ||
        headerLower.includes('carnet') ||
        headerLower.includes('vigente') ||
        headerLower.includes('ministerio de salud')
    );
    const hasReprocannCredFields =
        textLower.includes('credencial') ||
        textLower.includes('carnet') ||
        textLower.includes('certificado') ||
        textLower.includes('vigente') ||
        /(?:n[°ºo\.]?\s*de\s*tr[aá]mite|nro\.?\s*de\s*tr[aá]mite|n[uú]mero\s*de\s*tr[aá]mite)/i.test(textLower) ||
        /(?:v[aá]lido\s+hasta|fecha\s+de\s+emisi[oó]n)/i.test(textLower) ||
        (hasReprocannCredHeader && /(?:paciente|titular)/i.test(textLower) && /(?:m[eé]dico|matr[ií]cula|diagn[oó]stico)/i.test(textLower));

    const hasConsentHeader =
        headerLower.includes('consentimiento informado') ||
        headerLower.includes('consentimiento bilateral') ||
        headerLower.includes('declaracion jurada') ||
        headerLower.includes('declaración jurada');
    const hasConsentBody =
        textLower.includes('consentimiento informado') ||
        textLower.includes('consentimiento bilateral') ||
        textLower.includes('riesgos y beneficios') ||
        textLower.includes('declaracion jurada') ||
        textLower.includes('declaración jurada');

    const hasConstanciaHeader =
        headerLower.includes('constancia de tramite') ||
        headerLower.includes('constancia de trámite') ||
        headerLower.includes('tramite en curso') ||
        headerLower.includes('trámite en curso');
    const hasConstanciaBody =
        textLower.includes('constancia') ||
        textLower.includes('tramite en curso') ||
        textLower.includes('trámite en curso');

    const hasDniMarkers =
        textLower.includes('registro nacional de las personas') ||
        textLower.includes('renaper') ||
        textLower.includes('documento nacional de identidad');

    const hasRecetaMarkers =
        textLower.includes('receta') ||
        textLower.includes('prescripcion') ||
        textLower.includes('prescripción') ||
        textLower.includes('indicacion medica') ||
        textLower.includes('indicación médica');

    const strongReprocann = hasReprocannBrand && hasReprocannCredFields && !hasConstanciaHeader && !(hasConsentHeader && !hasReprocannCredHeader);
    const strongConsent = hasConsentHeader || (hasConsentBody && !hasReprocannCredHeader);
    const strongConstancia = hasConstanciaHeader || (hasConstanciaBody && !hasReprocannCredHeader && !hasConsentHeader);

    if (hasReprocannCredHeader && hasConsentHeader) {
        // Conflicto real en encabezado: dejar pendiente de revisión manual
        docType = 'desconocido';
        warnings.push('Conflicto de clasificación documental: el encabezado contiene marcadores de REPROCANN y de Consentimiento/DDJJ. Requiere confirmación manual.');
    } else if (strongReprocann) {
        docType = 'reprocann';
    } else if (strongConsent) {
        docType = 'consentimiento';
    } else if (strongConstancia) {
        docType = 'constancia_tramite';
    } else if (hasDniMarkers) {
        docType = 'dni';
    } else if (hasRecetaMarkers) {
        docType = 'receta';
    } else if (hasReprocannBrand) {
        docType = 'reprocann';
    }

    // 2. Detección de credencial o documento basado en imagen rasterizada
    const isCredentialKeyword = textLower.includes('credencial') || 
                                textLower.includes('carnet') || 
                                textLower.includes('certificado de inscripci');
    const isSparseText = cleanText.length < 250;
    const isLikelyImageCredential = (isCredentialKeyword && isSparseText) || (docType === 'reprocann' && cleanText.length < 160);

    if (isLikelyImageCredential) {
        warnings.push('Credencial REPROCANN con imagen rasterizada incrustada. El archivo carece de capa de texto digital legible para los datos principales del carnet; requiere verificación visual o procesamiento por visión multimodal en Agent Core. No se sobrescribieron datos previos.');
    }

    // 3. Extracción de Trámite REPROCANN (exige al menos un dígito para evitar falsos positivos con palabras)
    let numeroTramite: string | undefined;
    const tramiteRegexes = [
        /(?:n[°ºo\.]?\s*de\s*tr[aá\W]?mite|nro\.?\s*(?:de\s*)?tr[aá\W]?mite|n[uú\W]?mero\s+de\s+tr[aá\W]?mite|tr[aá\W]?mite\s*n[°ºo\.]?|c[oó\W]?digo\s+de\s+tr[aá\W]?mite|n[°º\W]?\s*de\s*solicitud|expediente)[\s:\.#]*([A-Z0-9\-_]{4,25})/gi,
        /\b(TR-[A-Z0-9\-]{4,25})\b/gi
    ];
    for (const r of tramiteRegexes) {
        for (const m of cleanText.matchAll(r)) {
            const candidate = (m[1] || m[0]).trim();
            const upper = candidate.toUpperCase();
            if (/\d/.test(candidate) && !['PENDIENTE', 'RECHAZADO', 'CANCELADO', 'VENCIDO', 'EN_TRAMITE', 'EN TRAMITE', 'PRELIMINAR', 'BORRADOR', 'VIGENTE'].includes(upper)) {
                numeroTramite = candidate;
                fieldsConf['numeroTramite'] = 0.95;
                break;
            }
        }
        if (numeroTramite) break;
    }

    // 4. Extracción de DNI (prioriza etiqueta explícita; evita confundir con N° de trámite)
    let dni: string | undefined;
    const dniExplicit = cleanText.match(/(?:dni|d\.n\.i\.|documento(?:\s+nacional)?(?:\s+de\s+identidad)?)[\s:\.#\/]*([0-9]{1,2}\.?[0-9]{3}\.?[0-9]{3})/i);
    if (dniExplicit) {
        const num = normalizeDni(dniExplicit[1]);
        if (num.length >= 7 && num.length <= 8) {
            dni = num;
            fieldsConf['dni'] = 0.9;
        }
    } else if (docType !== 'desconocido') {
        for (const m of cleanText.matchAll(/\b([0-9]{7,8})\b/g)) {
            const num = normalizeDni(m[1]);
            if (num.length >= 7 && num.length <= 8 && (!numeroTramite || !numeroTramite.includes(num))) {
                dni = num;
                fieldsConf['dni'] = 0.85;
                break;
            }
        }
    }

    // 5. Extracción de Titular (Nombre y Apellido con soporte para compuestos y múltiples líneas)
    let titular: { nombre?: string; apellido?: string } | undefined;
    const compoundParticles = ['de', 'del', 'la', 'las', 'los', 'san', 'santa', 'di', 'da', 'dos', 'van', 'von'];
    const titularStopWords = new Set(['declara', 'manifiesta', 'autoriza', 'solicita', 'firma', 'presenta', 'recibe']);
    for (const titularLineMatch of cleanText.matchAll(/(?:^|[\r\n])\s*(?:apellido\s*y\s*nombre|nombre\s*y\s*apellido|paciente|titular|socio)[\s:\.#]*([^\r\n]+)/gi)) {
        const rawVal = titularLineMatch[1].trim();
        if (!rawVal) continue;
        if (rawVal.includes(',')) {
            const parts = rawVal.split(',').map(p => p.trim()).filter(Boolean);
            const apWords = (parts[0] || '').split(/\s+/).filter(w => /^[A-ZÁÉÍÓÚÑa-záéíóúñ]+$/.test(w));
            const nomWords = (parts[1] || '').split(/\s+/).filter(w => /^[A-ZÁÉÍÓÚÑa-záéíóúñ]+$/.test(w));
            if (apWords.length >= 1 && nomWords.length >= 1) {
                titular = { apellido: apWords.join(' '), nombre: nomWords.join(' ') };
                fieldsConf['titular'] = 0.9;
                break;
            }
        } else {
            const words = rawVal.split(/\s+/).filter(w => /^[A-ZÁÉÍÓÚÑa-záéíóúñ]+$/.test(w));
            if (words.length >= 2 && !words.some(w => titularStopWords.has(w.toLowerCase()))) {
                if (/nombre\s*y\s*apellido/i.test(titularLineMatch[0])) {
                    if (words.length === 2) {
                        titular = { nombre: words[0], apellido: words[1] };
                    } else if (words.length === 3) {
                        if (compoundParticles.includes(words[1].toLowerCase())) {
                            titular = { nombre: words[0], apellido: `${words[1]} ${words[2]}` };
                        } else {
                            titular = { nombre: `${words[0]} ${words[1]}`, apellido: words[2] };
                        }
                    } else {
                        const pIdx = words.findIndex((w, i) => i > 0 && compoundParticles.includes(w.toLowerCase()));
                        if (pIdx > 0) {
                            titular = { nombre: words.slice(0, pIdx).join(' '), apellido: words.slice(pIdx).join(' ') };
                        } else {
                            titular = { nombre: words.slice(0, 2).join(' '), apellido: words.slice(2).join(' ') };
                        }
                    }
                } else {
                    if (words.length === 2) {
                        titular = { apellido: words[0], nombre: words[1] };
                    } else if (words.length === 3) {
                        if (compoundParticles.includes(words[0].toLowerCase())) {
                            titular = { apellido: `${words[0]} ${words[1]}`, nombre: words[2] };
                        } else {
                            titular = { apellido: words[0], nombre: `${words[1]} ${words[2]}` };
                        }
                    } else {
                        const pIdx = words.findIndex((w, i) => i > 0 && i <= 2 && compoundParticles.includes(w.toLowerCase()));
                        if (pIdx === 1 && words.length >= 4) {
                            titular = { apellido: words.slice(0, 3).join(' '), nombre: words.slice(3).join(' ') };
                        } else {
                            titular = { apellido: `${words[0]} ${words[1]}`, nombre: words.slice(2).join(' ') };
                        }
                    }
                }
                fieldsConf['titular'] = 0.85;
                break;
            }
        }
    }
    if (!titular) {
        const apLine = cleanText.match(/(?:^|[\r\n])\s*apellido(?:\(s\))?[\s:\.#]*([A-ZÁÉÍÓÚÑa-záéíóúñ ]{2,45})/i);
        const nomLine = cleanText.match(/(?:^|[\r\n])\s*nombre(?:\(s\))?[\s:\.#]*([A-ZÁÉÍÓÚÑa-záéíóúñ ]{2,45})/i);
        if (apLine && nomLine) {
            const ap = apLine[1].trim();
            const nom = nomLine[1].trim();
            if (ap && nom && !titularStopWords.has(ap.toLowerCase()) && !titularStopWords.has(nom.toLowerCase())) {
                titular = { apellido: ap, nombre: nom };
                fieldsConf['titular'] = 0.88;
            }
        }
    }

    // 6. Extracción de Fecha de Nacimiento
    let fechaNacimiento: string | undefined;
    const nacMatch = cleanText.match(/(?:nacimiento|nacido el|fecha de nacimiento|f\.\s*nac\.?)[\s:\.#]*(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4}|\d{4}-\d{2}-\d{2})/i);
    if (nacMatch) {
        const norm = normalizeCalendarDate(nacMatch[1]);
        if (norm) {
            fechaNacimiento = norm;
            fieldsConf['fechaNacimiento'] = 0.9;
        }
    }

    // 7. Detección de Firmas Digitales vs Fechas de Emisión y Vencimiento
    const hasDigitalSignature = /firmad[oa] digitalmente|firma digital|validez de la firma|firmado por/i.test(cleanText);
    if (hasDigitalSignature) {
        warnings.push('Se detectó firma digital en el documento. Por normativa de seguridad, su marca temporal no se asume como fecha de emisión ni vencimiento REPROCANN.');
    }

    // Fecha de Emisión (REGLA UX-03D.2: Solo documentos oficiales REPROCANN pueden definir fecha de emisión/alta; no confundir con solicitud/firma/nacimiento)
    let fechaEmision: string | undefined;
    if (docType === 'reprocann') {
        for (const emMatch of cleanText.matchAll(/(?:fecha\s+de\s+emisi[oó]n|emisi[oó]n|fecha\s+de\s+alta|alta|otorgado(?:\s+el)?|inicio\s+de\s+vigencia|v[aá]lido\s+desde|vigencia\s+desde)[\s:\.#]*(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4}|\d{4}-\d{2}-\d{2})/gi)) {
            const norm = normalizeCalendarDate(emMatch[1]);
            if (norm && norm !== fechaNacimiento) {
                fechaEmision = norm;
                fieldsConf['fechaEmision'] = 0.9;
                break;
            }
        }
    }

    // Fecha de Vencimiento (solo REPROCANN/constancia/receta; nunca consentimiento ni DNI)
    let fechaVencimiento: string | undefined;
    if (docType !== 'consentimiento' && docType !== 'dni') {
        for (const vencMatch of cleanText.matchAll(/(?:fecha\s+de\s+vencimiento|vencimiento|v[aá\W]?lido\s+hasta|vigencia\s+hasta|vence(?:\s+el)?)[\s:\.#]*(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4}|\d{4}-\d{2}-\d{2})/gi)) {
            const lineCtx = vencMatch[0].toLowerCase();
            if (lineCtx.includes('dni') || lineCtx.includes('documento')) continue;
            const norm = normalizeCalendarDate(vencMatch[1]);
            if (norm && norm !== fechaNacimiento) {
                fechaVencimiento = norm;
                fieldsConf['fechaVencimiento'] = 0.9;
                break;
            }
        }
    }

    // Tipo de Autorización explícito (nunca inferir 'ong' por defecto si no figura en el documento)
    let tipoAutorizacion: string | undefined;
    if (docType === 'reprocann') {
        const autMatch = cleanText.match(/(?:tipo\s+de\s+autorizaci[oó]n|modalidad|vinculaci[oó]n)[\s:\.#]*([^\r\n]{2,60})/i);
        if (autMatch) {
            const v = autMatch[1].toLowerCase();
            if (v.includes('autocultivo')) {
                tipoAutorizacion = 'autocultivo';
            } else if (v.includes('solidario')) {
                tipoAutorizacion = 'cultivador_solidario';
            } else if (v.includes('ong') || v.includes('asociaci') || v.includes('aciacam')) {
                tipoAutorizacion = 'ong';
            }
            if (tipoAutorizacion) fieldsConf['tipoAutorizacion'] = 0.88;
        }
    }

    // 6b. Extracción de Domicilio y Localidad (REPROCANN / Consentimiento Bilateral)
    let domicilio: string | undefined;
    let localidad: string | undefined;
    const domicilioStopWords = /\b(?:declara|manifiesta|ley|decreto|consentimiento|informado|reprocann)\b/i;
    for (const domMatch of cleanText.matchAll(/(?:^|[\r\n])\s*(?:domicilio(?:\s+(?:real|legal|declarado|del\s+paciente))?|direcci[oó]n(?:\s+del\s+paciente)?|residencia)[\s:\.#]*([^\r\n]{4,120})/gi)) {
        let rawDom = domMatch[1]
            .replace(/\s+(?:localidad|ciudad|provincia|c\.?p\.?|c[oó]digo\s+postal|tel[eé]fono|cel|email|e-mail|dni|fecha)\b[\s:\.#]*.*$/i, '')
            .replace(/[\s,;:\-]+$/, '')
            .trim();
        if (rawDom.length >= 4 && !domicilioStopWords.test(rawDom) && /[A-Za-zÁÉÍÓÚÑáéíóúñ]/.test(rawDom)) {
            domicilio = rawDom;
            fieldsConf['domicilio'] = 0.88;
            break;
        }
    }
    const locMatch = cleanText.match(/(?:^|[\r\n]|,\s*|\s+)(?:localidad|ciudad)[\s:\.#]*([A-ZÁÉÍÓÚÑa-záéíóúñ0-9\s\.\-]{2,50}?)(?=\s*(?:provincia|c\.?p\.?|c[oó]digo\s+postal|tel[eé]fono|email|dni|\r|\n|$))/i);
    if (locMatch) {
        const rawLoc = locMatch[1].replace(/[\s,;:\-]+$/, '').trim();
        if (rawLoc.length >= 2 && !domicilioStopWords.test(rawLoc)) {
            localidad = rawLoc;
            fieldsConf['localidad'] = 0.85;
        }
    }

    // 8. Extracción de Médico y Matrícula (ampliada + validación complementaria con matrícula)
    let medico: { nombre?: string; matricula?: string } | undefined;
    let sawRawMedicoLabel = false;
    let sanitizedDocName: string | undefined;
    const medicoLabelPattern = /(?:nombre\s*(?:y\s*apellido\s*)?del\s*profesional(?:\s*m[eé]dico)?|profesional\s*m[eé]dico\s*(?:tratante|responsable|interviniente)?|m[eé]dico\s*(?:tratante|responsable|interviniente)|profesional\s*(?:tratante|interviniente|responsable)|m[eé]dico|profesional|dr\.|dra\.)[\s:\.#]*([A-ZÁÉÍÓÚÑa-záéíóúñ\.\-\' ]{3,65}?)(?=\s*matr|\s*m\.n|\s*m\.p|\s*firma|\s*diagn|\s*domicilio|\s*,|\r|\n|$)/gi;
    for (const m of cleanText.matchAll(medicoLabelPattern)) {
        sawRawMedicoLabel = true;
        const candidate = sanitizeLocalDoctorName(m[1]);
        if (candidate) {
            sanitizedDocName = candidate;
            break;
        }
    }
    const matriculaMatch = cleanText.match(/(?:matr[ií]cula(?:\s+(?:nacional|provincial))?(?:\s+n[ºo°]\.?)?|m\.n\.|m\.p\.|mp|mn)[\s:\.#\-]*((?:(?:MN|MP|M\.N\.|M\.P\.)\s*)?[0-9][0-9\.\-]{2,14})/i);
    const sanitizedMatricula = sanitizeLocalMatricula(matriculaMatch ? matriculaMatch[1] : undefined, matriculaMatch ? matriculaMatch[0] : undefined);

    if (sanitizedDocName || sanitizedMatricula) {
        medico = {
            nombre: sanitizedDocName,
            matricula: sanitizedMatricula
        };
        if (sanitizedDocName) fieldsConf['medicoNombre'] = sanitizedMatricula ? 0.92 : 0.85;
        if (sanitizedMatricula) fieldsConf['medicoMatricula'] = 0.9;
    }

    if (sawRawMedicoLabel && !sanitizedDocName) {
        warnings.push('Nombre de profesional médico no concluyente en capa de texto. Se requiere validación manual o visión multimodal.');
    }

    // 9. Extracción de Diagnóstico o Indicación Clínica (soporte multi-línea y entre páginas, sin truncamiento silencioso)
    let diagnostico: string | undefined;
    let diagPages: number[] = [];
    let diagTruncated = false;
    let sawRawDiagLabel = false;
    const stripPageBoundaryNoise = (pageText: string, pageIdx: number): string => {
        const lines = String(pageText || '').replace(/\r/g, '').split('\n');
        const filtered = lines.filter((line, li) => {
            const t = line.trim();
            if (!t) return false;
            if (/^p[aá]g(?:ina)?\.?\s*\d+(?:\s*(?:de|\/)\s*\d+)?$/i.test(t)) return false;
            if (pageIdx > 0 && li <= 2 && /^(?:reprocann|ministerio\s+de\s+salud|programa\s+de\s+cannabis)/i.test(t)) return false;
            return true;
        });
        return filtered.join('\n');
    };
    const cleanedPages = pages.map((p, idx) => stripPageBoundaryNoise(p, idx));
    const pageTaggedLines: Array<{ page: number; text: string }> = [];
    cleanedPages.forEach((cp, idx) => {
        for (const l of cp.split('\n')) {
            if (l.trim()) pageTaggedLines.push({ page: idx + 1, text: l.trim() });
        }
    });
    const diagSearchText = pageTaggedLines.map(x => x.text).join('\n');
    const diagBoundaryLookahead = /(?=\n\s*(?:[\u2022\u25CF\u25AA\-\*]\s*)?(?:s[ií]ntomas|tratamiento(?:\s+indicado)?|antecedentes|evoluci[oó]n|historia(?:\s*cl[ií]nica)?|resumen\s+de\s+historia|firma|sello|matr[ií]cula|m\.n\.|m\.p\.|posolog[ií]a|plan(?:\s+de\s+tratamiento)?|m[eé]dico|profesional|paciente|titular|dni|domicilio|direcci[oó]n|localidad|fecha|n[°ºo\.]?\s*(?:de\s*)?tr[aá]mite|observaciones|consentimiento\s+del\s+(?:paciente|profesional)|2\.\d+\.?\s*|sujeto\s+a|documento\s+sint[eé]tico|declaraci[oó]n\s+jurada|consentimiento\s+informado)\b|$)/i;
    const diagRegex = new RegExp(`(?:^|\\n)\\s*[\\u2022\\u25CF\\u25AA\\-\\*\\s]*(?:diagn[oó]sticos?(?:\\s*m[eé]dicos?)?|patolog[ií]as?|indicaci[oó]n\\s*cl[ií]nica|cuadro(?:\\s*cl[ií]nico)?)\\s*[:\\.#\\-]*\\s*([\\s\\S]{3,6000}?)${diagBoundaryLookahead.source}`, 'gi');

    for (const dm of diagSearchText.matchAll(diagRegex)) {
        sawRawDiagLabel = true;
        const rawBlock = dm[1];
        const isMultiDiagHeading = /diagn[oó]sticos|[\u2022\u25CF\u25AA]/i.test(dm[0]);
        const diagMeta = sanitizeDiagnosisWithMeta(rawBlock, { isStructuredBlock: isMultiDiagHeading || rawBlock.includes('\n') });
        if (diagMeta.value) {
            diagnostico = diagMeta.value;
            diagTruncated = diagMeta.truncated;
            fieldsConf['diagnostico'] = diagTruncated ? 0.65 : 0.85;
            if (diagTruncated) {
                warnings.push('Diagnóstico extenso: el texto supera el límite de extracción automática (4000 caracteres) y fue acotado; verificar el documento completo.');
            }
            // Determinar páginas de procedencia de cada línea incluida en el bloque
            const blockLines = rawBlock.split('\n').map(s => s.trim()).filter(Boolean);
            const matchedPages = new Set<number>();
            for (const bl of blockLines) {
                for (let pi = 0; pi < pages.length; pi++) {
                    if ((pages[pi] || '').includes(bl)) {
                        matchedPages.add(pi + 1);
                    }
                }
            }
            diagPages = Array.from(matchedPages).sort((a, b) => a - b);
            break;
        }
    }
    if (sawRawDiagLabel && !diagnostico) {
        warnings.push('Diagnóstico no inferido automáticamente desde capa de texto para preservar integridad clínica. Pendiente de revisión.');
    }

    // 10. Cálculo de legibilidad y confianza general
    const detectedFieldKeys = Object.keys(fieldsConf);
    const detectedFieldsCount = detectedFieldKeys.length;
    const isLegible = detectedFieldsCount > 0 && !isLikelyImageCredential;
    const overallConf = isLegible 
        ? Math.min(1.0, detectedFieldKeys.reduce((acc, k) => acc + fieldsConf[k], 0) / detectedFieldsCount)
        : (isLikelyImageCredential ? 0.1 : 0.0);

    if (!isLegible && !isLikelyImageCredential) {
        warnings.push('No se detectó capa de texto digital legible. El archivo podría ser un escaneo o imagen rasterizada. Requiere completar los datos manualmente.');
    }

    if (fechaEmision && fechaVencimiento && fechaVencimiento < fechaEmision) {
        warnings.push('La fecha de vencimiento detectada es anterior a la fecha de emisión');
    }

    // Trazabilidad granular para campos extraídos localmente con página y evidencia acotada
    const localTraceability: Record<string, FieldTraceability> = {};
    const addLocalTrace = (key: string, val: string | undefined, conf: number, requiresRev: boolean, warn: string[] = []) => {
        if (!val) return;
        const loc = findFieldPageAndEvidence(pages, val);
        localTraceability[key] = {
            value: val,
            confidence: conf,
            source: 'local_text_layer',
            origin: 'pdf_text_layer',
            sourceReference: loc.page ? `Capa texto PDF (Pág. ${loc.page})` : 'Texto digital',
            sourceDocument: filename,
            page: loc.page,
            evidenceSnippet: loc.evidenceSnippet,
            reviewStatus: 'pending_review',
            requiresReview: requiresRev,
            warnings: warn,
        };
    };
    addLocalTrace('nombre', titular?.nombre, fieldsConf['titular'] || 0.85, false);
    addLocalTrace('apellido', titular?.apellido, fieldsConf['titular'] || 0.85, false);
    addLocalTrace('dni', dni, fieldsConf['dni'] || 0.9, false);
    addLocalTrace('fechaNacimiento', fechaNacimiento, fieldsConf['fechaNacimiento'] || 0.9, false);
    addLocalTrace('direccion', domicilio, fieldsConf['domicilio'] || 0.88, false);
    addLocalTrace('localidad', localidad, fieldsConf['localidad'] || 0.85, false);
    addLocalTrace('numeroTramite', numeroTramite, fieldsConf['numeroTramite'] || 0.95, false);
    addLocalTrace('fechaEmision', fechaEmision, fieldsConf['fechaEmision'] || 0.9, false);
    addLocalTrace('fechaVencimiento', fechaVencimiento, fieldsConf['fechaVencimiento'] || 0.9, false);
    addLocalTrace('tipoAutorizacion', tipoAutorizacion, fieldsConf['tipoAutorizacion'] || 0.88, false);
    addLocalTrace('medicoNombre', medico?.nombre, fieldsConf['medicoNombre'] || 0.85, false);
    addLocalTrace('medicoMatricula', medico?.matricula, fieldsConf['medicoMatricula'] || 0.9, false);
    if (diagnostico) {
        const firstPage = diagPages[0] || findFieldPageAndEvidence(pages, diagnostico).page || 1;
        const pageRef = diagPages.length > 1
            ? `Capa texto PDF (Págs. ${diagPages[0]}-${diagPages[diagPages.length - 1]})`
            : `Capa texto PDF (Pág. ${firstPage})`;
        const snippet = findFieldPageAndEvidence(pages, diagnostico.slice(0, 30)).evidenceSnippet || diagnostico.slice(0, 80);
        localTraceability['diagnosticoPrincipal'] = {
            value: diagnostico,
            confidence: fieldsConf['diagnostico'] || 0.85,
            source: 'local_text_layer',
            origin: 'pdf_text_layer',
            sourceReference: pageRef,
            sourceDocument: filename,
            page: firstPage,
            pages: diagPages.length > 0 ? diagPages : [firstPage],
            evidenceSnippet: snippet.slice(0, 80),
            reviewStatus: 'pending_review',
            requiresReview: true,
            warnings: diagTruncated
                ? ['Pendiente de validación médica', 'Extracción incompleta: diagnóstico extenso acotado a 4000 caracteres']
                : ['Pendiente de validación médica'],
        };
    }

    const isSparseScannedPdf = cleanText.length < 220 || (effectiveTotalPages > 0 && cleanText.length / effectiveTotalPages < 75);

    return {
        documentType: docType,
        numeroTramite,
        titular,
        dni,
        fechaNacimiento,
        domicilio,
        localidad,
        fechaEmision,
        fechaVencimiento,
        tipoAutorizacion,
        medico,
        diagnostico,
        confidence: {
            overall: Number(overallConf.toFixed(2)),
            fields: fieldsConf
        },
        isLegible,
        extractionSource: 'local_text_layer',
        sourceDescription: 'Extracción de capa de texto digital (Optimización local con unpdf)',
        warnings,
        errors,
        humanValidated: false,
        totalPages: effectiveTotalPages,
        requiresVisualOcr: isLikelyImageCredential || isSparseScannedPdf,
        hasImageOnlyLayer: isLikelyImageCredential || isSparseScannedPdf,
        detectedFieldsCount,
        fieldTraceability: localTraceability
    };
}

/**
 * Consolida múltiples extracciones documentales, detecta discrepancias o conflictos
 * y produce un resumen granular para control humano en el wizard.
 */
export function consolidateDocumentExtractions(
    items: Array<{ filename: string; extraction: UnifiedDocumentExtraction }>
): ConsolidatedDocumentResult {
    const consolidated: any = {};
    const conflicts: DocumentConflict[] = [];
    const documentSummaries: ConsolidatedDocumentResult['documentSummaries'] = [];
    const fieldsOrigin: Record<string, { filename: string; value: any }> = {};
    const fieldTraceability: Record<string, FieldTraceability> = {};
    let hasGeminiSource = false;

    for (const item of items) {
        const { filename, extraction } = item;
        const detectedFields: string[] = [];

        if (extraction.extractionSource === 'agent_core_gemini') {
            hasGeminiSource = true;
        }

        // Incorporar trazabilidad de campos granular con mapeo cruzado snake_case y camelCase
        if (extraction.fieldTraceability) {
            const camelFieldMap: Record<string, string> = {
                numero_tramite: 'numeroTramite',
                fecha_emision: 'fechaEmision',
                fecha_alta: 'fechaAlta',
                fecha_vencimiento: 'fechaVencimiento',
                tipo_autorizacion: 'tipoAutorizacion',
                medico_nombre: 'medicoNombre',
                medico_matricula: 'medicoMatricula',
                diagnostico: 'diagnosticoPrincipal',
                fecha_nacimiento: 'fechaNacimiento',
                nombre: 'nombre',
                apellido: 'apellido',
                dni: 'dni'
            };

            for (const [k, trace] of Object.entries(extraction.fieldTraceability)) {
                const targetKey = camelFieldMap[k] || k;
                const rawTrace: any = trace || {};
                const traceObj: FieldTraceability = {
                    value: typeof rawTrace.value !== 'undefined' ? String(rawTrace.value) : String(rawTrace),
                    confidence: typeof rawTrace.confidence === 'number' ? rawTrace.confidence : (extraction.confidence.overall || 0.9),
                    source: rawTrace.source || extraction.extractionSource,
                    origin: rawTrace.origin || (extraction.extractionSource === 'agent_core_gemini' ? 'ocr_visual' : 'pdf_text_layer'),
                    sourceReference: rawTrace.sourceReference || rawTrace.source_reference || extraction.sourceDescription,
                    sourceDocument: filename,
                    page: typeof rawTrace.page === 'number' ? rawTrace.page : undefined,
                    pages: Array.isArray(rawTrace.pages) ? rawTrace.pages : undefined,
                    evidenceSnippet: typeof rawTrace.evidenceSnippet === 'string' ? rawTrace.evidenceSnippet : undefined,
                    reviewStatus: rawTrace.reviewStatus || 'pending_review',
                    requiresReview: Boolean(rawTrace.requiresReview || rawTrace.requires_review),
                    warnings: rawTrace.warnings || []
                };

                if (!fieldTraceability[targetKey] || (traceObj.confidence || 0) >= (fieldTraceability[targetKey].confidence || 0)) {
                    fieldTraceability[targetKey] = traceObj;
                }
                if (!fieldTraceability[k]) {
                    fieldTraceability[k] = traceObj;
                }
            }
        }

        if (extraction.titular?.nombre) detectedFields.push('nombre');
        if (extraction.titular?.apellido) detectedFields.push('apellido');
        if (extraction.dni) detectedFields.push('dni');
        if (extraction.fechaNacimiento) detectedFields.push('fechaNacimiento');
        if (extraction.domicilio) detectedFields.push('direccion');
        if (extraction.localidad) detectedFields.push('localidad');
        if (extraction.numeroTramite) detectedFields.push('numeroTramite');
        if (extraction.fechaEmision) detectedFields.push('fechaAlta');
        if (extraction.fechaVencimiento) detectedFields.push('fechaVencimiento');
        if (extraction.medico?.nombre) detectedFields.push('medicoNombre');
        if (extraction.medico?.matricula) detectedFields.push('medicoMatricula');
        if (extraction.diagnostico) detectedFields.push('diagnosticoPrincipal');

        documentSummaries.push({
            filename,
            docType: extraction.documentType,
            totalPages: extraction.totalPages || 1,
            requiresVisualOcr: extraction.requiresVisualOcr || false,
            isLegible: extraction.isLegible,
            detectedFields,
            warnings: extraction.warnings || [],
            confidence: extraction.confidence.overall,
            extraction
        });

        // Si el documento carece de texto digital legible (imagen rasterizada) y no proviene de Agent Core, no participa en consolidación ni genera conflictos falsos
        if (extraction.requiresVisualOcr && detectedFields.length === 0 && extraction.extractionSource !== 'agent_core_gemini') {
            continue;
        }

        const assignOrConflict = (fieldKey: string, fieldLabel: string, newVal: any) => {
            if (!newVal) return;
            const existing = fieldsOrigin[fieldKey];
            if (!existing) {
                fieldsOrigin[fieldKey] = { filename, value: newVal };
                consolidated[fieldKey] = newVal;
                if (!fieldTraceability[fieldKey]) {
                    fieldTraceability[fieldKey] = {
                        value: String(newVal),
                        confidence: extraction.confidence.fields[fieldKey] || extraction.confidence.overall,
                        source: extraction.extractionSource,
                        sourceReference: extraction.sourceDescription,
                        sourceDocument: filename,
                        requiresReview: fieldKey === 'diagnosticoPrincipal' || (extraction.confidence.overall < 0.85),
                        warnings: []
                    };
                }
            } else {
                const normalizeConflictVal = (key: string, val: any): string => {
                    const base = String(val ?? '')
                        .normalize('NFD')
                        .replace(/[\u0300-\u036f]/g, '')
                        .trim()
                        .toLowerCase();
                    if (key === 'dni') return base.replace(/\D/g, '');
                    if (key === 'medicoNombre') return base.replace(/^(?:dr\.?|dra\.?)\s+/i, '').replace(/\s+/g, ' ');
                    if (key === 'medicoMatricula') return base.replace(/^(?:m\.?n\.?|m\.?p\.?|mn|mp)\s*/i, '').replace(/[\.\-\s]/g, '');
                    return base.replace(/\s+/g, ' ');
                };
                const normExisting = normalizeConflictVal(fieldKey, existing.value);
                const normNew = normalizeConflictVal(fieldKey, newVal);
                if (normExisting !== normNew) {
                    conflicts.push({
                        field: fieldKey,
                        label: fieldLabel,
                        fileA: existing.filename,
                        valueA: String(existing.value),
                        fileB: filename,
                        valueB: String(newVal)
                    });
                }
            }
        };

        if (extraction.titular?.nombre) assignOrConflict('nombre', 'Nombre', extraction.titular.nombre);
        if (extraction.titular?.apellido) assignOrConflict('apellido', 'Apellido', extraction.titular.apellido);
        if (extraction.dni) assignOrConflict('dni', 'DNI', extraction.dni);
        if (extraction.fechaNacimiento) assignOrConflict('fechaNacimiento', 'Fecha de Nacimiento', extraction.fechaNacimiento);
        if (extraction.domicilio) assignOrConflict('direccion', 'Domicilio', extraction.domicilio);
        if (extraction.localidad) assignOrConflict('localidad', 'Localidad', extraction.localidad);
        if (extraction.numeroTramite) assignOrConflict('numeroTramite', 'Número de Trámite', extraction.numeroTramite);

        // Tratamiento inteligente de fecha de alta: Únicamente certificados o constancias oficiales REPROCANN definen fechaAlta
        if (extraction.fechaEmision && extraction.documentType === 'reprocann') {
            const existingOriginItem = fieldsOrigin['fechaAlta']
                ? items.find(i => i.filename === fieldsOrigin['fechaAlta'].filename)
                : null;
            if (existingOriginItem && existingOriginItem.extraction.documentType !== 'reprocann') {
                fieldsOrigin['fechaAlta'] = { filename, value: extraction.fechaEmision };
                consolidated['fechaAlta'] = extraction.fechaEmision;
                fieldTraceability['fechaAlta'] = {
                    value: String(extraction.fechaEmision),
                    confidence: extraction.confidence.fields['fechaEmision'] || extraction.confidence.overall,
                    source: extraction.extractionSource,
                    sourceReference: extraction.sourceDescription,
                    sourceDocument: filename,
                    requiresReview: false,
                    warnings: []
                };
            } else {
                assignOrConflict('fechaAlta', 'Fecha de Alta REPROCANN', extraction.fechaEmision);
            }
        }

        // Vencimiento REPROCANN: La credencial/certificado REPROCANN es la fuente oficial
        if (extraction.fechaVencimiento) {
            if (extraction.documentType === 'reprocann') {
                const existingOriginItem = fieldsOrigin['fechaVencimiento']
                    ? items.find(i => i.filename === fieldsOrigin['fechaVencimiento'].filename)
                    : null;
                if (existingOriginItem && existingOriginItem.extraction.documentType !== 'reprocann') {
                    fieldsOrigin['fechaVencimiento'] = { filename, value: extraction.fechaVencimiento };
                    consolidated['fechaVencimiento'] = extraction.fechaVencimiento;
                    fieldTraceability['fechaVencimiento'] = {
                        value: String(extraction.fechaVencimiento),
                        confidence: extraction.confidence.fields['fechaVencimiento'] || extraction.confidence.overall,
                        source: extraction.extractionSource,
                        sourceReference: extraction.sourceDescription,
                        sourceDocument: filename,
                        requiresReview: false,
                        warnings: []
                    };
                } else {
                    assignOrConflict('fechaVencimiento', 'Fecha de Vencimiento', extraction.fechaVencimiento);
                }
            } else if (!consolidated.fechaVencimiento) {
                assignOrConflict('fechaVencimiento', 'Fecha de Vencimiento', extraction.fechaVencimiento);
            }
        }

        // Datos clínicos (Médico, Matrícula, Diagnóstico):
        // REGLA CLÍNICA UX-03D.2: El diagnóstico y médico deben priorizar Gemini Vision.
        // Si proviene de texto digital local, no contaminar automáticamente la propuesta final sin verificación humana.
        if (extraction.medico?.nombre) {
            const isGemini = extraction.extractionSource === 'agent_core_gemini';
            const existingOriginItem = fieldsOrigin['medicoNombre']
                ? items.find(i => i.filename === fieldsOrigin['medicoNombre'].filename)
                : null;
            if (isGemini && existingOriginItem && existingOriginItem.extraction.extractionSource !== 'agent_core_gemini') {
                fieldsOrigin['medicoNombre'] = { filename, value: extraction.medico.nombre };
                consolidated['medicoNombre'] = extraction.medico.nombre;
                fieldTraceability['medicoNombre'] = {
                    value: String(extraction.medico.nombre),
                    confidence: extraction.confidence.fields['medico'] || extraction.confidence.overall,
                    source: extraction.extractionSource,
                    sourceReference: extraction.sourceDescription,
                    sourceDocument: filename,
                    requiresReview: false,
                    warnings: []
                };
            } else {
                assignOrConflict('medicoNombre', 'Médico Tratante', extraction.medico.nombre);
            }
        }

        if (extraction.medico?.matricula) {
            assignOrConflict('medicoMatricula', 'Matrícula Médica', extraction.medico.matricula);
        }

        if (extraction.diagnostico) {
            const isGemini = extraction.extractionSource === 'agent_core_gemini';
            const isMultiOrBlockDiag =
                extraction.diagnostico.includes('\n') ||
                extraction.diagnostico.length > 250 ||
                (extraction.fieldTraceability?.diagnosticoPrincipal?.pages?.length || 0) > 1;
            const effectiveDiagnosis =
                sanitizeDiagnosisWithMeta(extraction.diagnostico, { isStructuredBlock: isMultiOrBlockDiag }).value ||
                (isGemini ? extraction.diagnostico : undefined);
            if (!effectiveDiagnosis) {
                // Diagnóstico ambiguo o descartado por heurística de integridad clínica
                continue;
            }

            const existingOriginItem = fieldsOrigin['diagnosticoPrincipal']
                ? items.find(i => i.filename === fieldsOrigin['diagnosticoPrincipal'].filename)
                : null;
            if (isGemini && existingOriginItem && existingOriginItem.extraction.extractionSource !== 'agent_core_gemini') {
                fieldsOrigin['diagnosticoPrincipal'] = { filename, value: effectiveDiagnosis };
                consolidated['diagnosticoPrincipal'] = effectiveDiagnosis;
                fieldTraceability['diagnosticoPrincipal'] = {
                    value: String(effectiveDiagnosis),
                    confidence: extraction.confidence.fields['diagnostico'] || extraction.confidence.overall,
                    source: extraction.extractionSource,
                    sourceReference: extraction.sourceDescription,
                    sourceDocument: filename,
                    requiresReview: false,
                    warnings: []
                };
            } else if (!consolidated.diagnosticoPrincipal) {
                fieldsOrigin['diagnosticoPrincipal'] = { filename, value: effectiveDiagnosis };
                consolidated['diagnosticoPrincipal'] = effectiveDiagnosis;
                fieldTraceability['diagnosticoPrincipal'] = {
                    value: String(effectiveDiagnosis),
                    confidence: extraction.confidence.fields['diagnostico'] || extraction.confidence.overall,
                    source: extraction.extractionSource,
                    sourceReference: extraction.sourceDescription,
                    sourceDocument: filename,
                    requiresReview: !isGemini,
                    warnings: isGemini ? [] : ['Diagnóstico detectado en texto digital local. Requiere verificación médica explícita.']
                };
            } else {
                assignOrConflict('diagnosticoPrincipal', 'Diagnóstico Principal', effectiveDiagnosis);
            }
        }
    }

    consolidated.camposExtraidos = Object.keys(fieldsOrigin);
    consolidated.fuenteExtraccion = hasGeminiSource
        ? 'Consolidación asistida con Gemini Vision (Agent Core)'
        : 'Consolidación multi-documental (unpdf + control asistido)';

    return {
        consolidated,
        conflicts,
        fieldTraceability,
        documentSummaries
    };
}

/**
 * Valida formalmente el payload unificado de extracción.
 */
export function validateUnifiedExtraction(extraction: UnifiedDocumentExtraction): OcrValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [...(extraction.warnings || [])];

    if (extraction.documentType === 'reprocann') {
        if (!extraction.numeroTramite) {
            warnings.push('Número de trámite REPROCANN no detectado en el documento');
        }
        if (extraction.fechaEmision && !isValidCalendarDate(extraction.fechaEmision)) {
            errors.push('Fecha de emisión con formato inválido');
        }
        if (extraction.fechaVencimiento && !isValidCalendarDate(extraction.fechaVencimiento)) {
            errors.push('Fecha de vencimiento con formato inválido');
        }
        if (extraction.fechaEmision && extraction.fechaVencimiento && extraction.fechaVencimiento < extraction.fechaEmision) {
            errors.push('La fecha de vencimiento no puede ser anterior a la fecha de emisión');
        }
    }

    if (extraction.dni && !/^\d{7,8}$/.test(normalizeDni(extraction.dni))) {
        warnings.push('DNI detectado no tiene longitud numérica estándar de 7 u 8 dígitos');
    }

    return {
        valid: errors.length === 0,
        errors,
        warnings,
        data: extraction
    };
}

// Backward-compatible validation wrapper
export function validateOcrExtraction(payload: unknown): OcrValidationResult {
    if (!payload || typeof payload !== 'object') {
        return { valid: false, errors: ['El resultado de OCR debe ser un objeto válido'], warnings: [] };
    }
    const data = payload as any;
    if (data.documentType && data.extractionSource) {
        return validateUnifiedExtraction(data as UnifiedDocumentExtraction);
    }
    // Fallback old structure
    const errors: string[] = [];
    const warnings: string[] = [];
    if (!data.numeroTramite || typeof data.numeroTramite !== 'string' || data.numeroTramite.trim() === '') {
        errors.push('Número de trámite no detectado o inválido');
    }
    if (!data.fechaEmision || !isValidCalendarDate(data.fechaEmision)) {
        errors.push('Fecha de emisión ausente o con formato de calendario inválido (esperado YYYY-MM-DD)');
    }
    if (!data.fechaVencimiento || !isValidCalendarDate(data.fechaVencimiento)) {
        errors.push('Fecha de vencimiento ausente o con formato de calendario inválido (esperado YYYY-MM-DD)');
    }
    if (data.fechaEmision && data.fechaVencimiento && data.fechaVencimiento < data.fechaEmision) {
        errors.push('La fecha de vencimiento no puede ser anterior a la fecha de emisión');
    }
    if (!data.titular?.nombre || !data.titular?.apellido) {
        warnings.push('Nombre y apellido del titular detectados parcialmente');
    }
    if (!data.dni || typeof data.dni !== 'string' || !/^\d{6,9}$/.test(data.dni.replace(/\D/g, ''))) {
        warnings.push('DNI detectado no tiene longitud numérica estándar');
    }
    const overallConf = data.confidence?.overall ?? 0;
    if (overallConf < 0.7) {
        warnings.push(`Nivel de confianza general bajo (${Math.round(overallConf * 100)}%). Requiere revisión visual exhaustiva.`);
    }
    if (data.humanValidated !== true) {
        warnings.push('La extracción no ha sido confirmada por un operador humano.');
    }
    return {
        valid: errors.length === 0,
        errors,
        warnings,
        data: errors.length === 0 ? (data as any) : undefined
    };
}

/**
 * Fusiona los datos extraídos de manera segura en un formulario de socio.
 * Protege contra sobreescritura accidental: solo sobrescribe si confirmOverwrite es true.
 */
export function mergeUnifiedExtractionWithPartner<T extends Record<string, any>>(
    current: T,
    extracted: UnifiedDocumentExtraction,
    confirmOverwrite = false
): T {
    const updated: any = { ...current };

    const shouldSet = (currVal: any, newVal: any) => {
        if (newVal === undefined || newVal === null || newVal === '') return false;
        if (currVal === undefined || currVal === null || currVal === '') return true;
        return confirmOverwrite;
    };

    if (extracted.titular?.nombre && shouldSet(updated.nombre, extracted.titular.nombre)) {
        updated.nombre = extracted.titular.nombre;
    }
    if (extracted.titular?.apellido && shouldSet(updated.apellido, extracted.titular.apellido)) {
        updated.apellido = extracted.titular.apellido;
    }
    if (extracted.dni && shouldSet(updated.dni, extracted.dni)) {
        updated.dni = extracted.dni;
    }
    if (extracted.fechaNacimiento && shouldSet(updated.fechaNacimiento, extracted.fechaNacimiento)) {
        updated.fechaNacimiento = extracted.fechaNacimiento;
    }
    if (extracted.numeroTramite && shouldSet(updated.numeroTramite || updated.reprocann_num_tramite, extracted.numeroTramite)) {
        if (updated.numeroTramite !== undefined) updated.numeroTramite = extracted.numeroTramite;
        if (updated.reprocann_num_tramite !== undefined) updated.reprocann_num_tramite = extracted.numeroTramite;
        if (updated.reprocann) updated.reprocann.numeroTramite = extracted.numeroTramite;
    }
    if (extracted.fechaEmision && shouldSet(updated.fechaAlta || updated.reprocann_fecha_alta, extracted.fechaEmision)) {
        if (updated.fechaAlta !== undefined) updated.fechaAlta = extracted.fechaEmision;
        if (updated.reprocann_fecha_alta !== undefined) updated.reprocann_fecha_alta = extracted.fechaEmision;
        if (updated.reprocann) updated.reprocann.fechaAlta = extracted.fechaEmision;
    }
    if (extracted.fechaVencimiento && shouldSet(updated.fechaVencimiento || updated.reprocann_fecha_vencimiento, extracted.fechaVencimiento)) {
        if (updated.fechaVencimiento !== undefined) updated.fechaVencimiento = extracted.fechaVencimiento;
        if (updated.reprocann_fecha_vencimiento !== undefined) updated.reprocann_fecha_vencimiento = extracted.fechaVencimiento;
        if (updated.reprocann) updated.reprocann.fechaVencimiento = extracted.fechaVencimiento;
    }
    if (extracted.medico?.nombre && shouldSet(updated.medicoNombre || updated.medico_nombre, extracted.medico.nombre)) {
        if (updated.medicoNombre !== undefined) updated.medicoNombre = extracted.medico.nombre;
        if (updated.medico_nombre !== undefined) updated.medico_nombre = extracted.medico.nombre;
    }
    if (extracted.medico?.matricula && shouldSet(updated.medicoMatricula || updated.medico_matricula, extracted.medico.matricula)) {
        if (updated.medicoMatricula !== undefined) updated.medicoMatricula = extracted.medico.matricula;
        if (updated.medico_matricula !== undefined) updated.medico_matricula = extracted.medico.matricula;
    }
    if (extracted.diagnostico && shouldSet(updated.diagnosticoPrincipal || updated.diagnostico, extracted.diagnostico)) {
        if (updated.diagnosticoPrincipal !== undefined) updated.diagnosticoPrincipal = extracted.diagnostico;
        if (updated.diagnostico !== undefined) updated.diagnostico = extracted.diagnostico;
    }

    return updated as T;
}

// Backward-compatible merger wrapper
export function mergeOcrWithPartnerData<T extends Record<string, any>>(
    current: T,
    extracted: any,
    confirmOverwrite = false
): T {
    return mergeUnifiedExtractionWithPartner(current, extracted, confirmOverwrite);
}

// --- OCR-01A: Gestión segura y aislada de borradores + aplicación explícita ---

export const LEGACY_SOCIO_DRAFT_KEY = 'aciacam_new_socio_draft_v4';
export const SCOPED_SOCIO_DRAFT_PREFIX = 'aciacam_new_socio_draft_v5';

const SAFE_DRAFT_ALLOWED_FIELDS = [
    'nombre',
    'apellido',
    'dni',
    'fechaNacimiento',
    'email',
    'telefono',
    'direccion',
    'localidad',
    'enviosHabilitados',
    'idempotencyKey',
    'situacionReprocann',
    'numeroTramite',
    'fechaAlta',
    'fechaVencimiento',
    'tipoVinculacion',
] as const;

const CLINICAL_AND_PROVENANCE_DRAFT_KEYS = [
    'medicoNombre',
    'medicoMatricula',
    'diagnosticoPrincipal',
    'fuenteExtraccion',
    'camposExtraidos',
    'consolidatedExtraction',
    'fieldTraceability',
    'evidenceSnippet',
    'extractionSummary',
    'attachedDocs',
    'conflicts',
] as const;

export function getScopedSocioDraftKey(adminUserId?: string | null): string | null {
    const clean = typeof adminUserId === 'string' ? adminUserId.trim() : '';
    return clean ? `${SCOPED_SOCIO_DRAFT_PREFIX}:${clean}` : null;
}

export interface SanitizedDraftResult {
    draft: Record<string, any> | null;
    hadClinicalOrSensitiveData: boolean;
    strippedKeys: string[];
    hasMeaningfulContent: boolean;
}

export function sanitizeSocioDraft(raw: unknown): SanitizedDraftResult {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { draft: null, hadClinicalOrSensitiveData: false, strippedKeys: [], hasMeaningfulContent: false };
    }
    const obj = raw as Record<string, any>;
    const clean: Record<string, any> = {};
    const strippedKeys: string[] = [];
    let hadClinicalOrSensitiveData = false;

    for (const key of Object.keys(obj)) {
        if ((SAFE_DRAFT_ALLOWED_FIELDS as readonly string[]).includes(key)) {
            if (obj[key] !== undefined) {
                clean[key] = obj[key];
            }
        } else {
            strippedKeys.push(key);
            if ((CLINICAL_AND_PROVENANCE_DRAFT_KEYS as readonly string[]).includes(key) && obj[key]) {
                const val = obj[key];
                const isNonEmpty = typeof val === 'string' ? val.trim().length > 0 : Array.isArray(val) ? val.length > 0 : typeof val === 'object' ? Object.keys(val).length > 0 : Boolean(val);
                if (isNonEmpty) hadClinicalOrSensitiveData = true;
            }
        }
    }

    const hasMeaningfulContent = Boolean(
        clean.nombre ||
        clean.apellido ||
        clean.dni ||
        clean.email ||
        clean.numeroTramite ||
        clean.telefono ||
        clean.direccion
    );

    return {
        draft: hasMeaningfulContent ? clean : null,
        hadClinicalOrSensitiveData,
        strippedKeys,
        hasMeaningfulContent,
    };
}

export interface StorageLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
}

export interface DraftMigrationLoadResult {
    pendingDraft: Record<string, any> | null;
    migratedFromLegacy: boolean;
    strippedClinicalData: boolean;
}

export function migrateAndLoadScopedDraft(
    storage: StorageLike,
    adminUserId?: string | null
): DraftMigrationLoadResult {
    const scopedKey = getScopedSocioDraftKey(adminUserId);
    if (!scopedKey) {
        return { pendingDraft: null, migratedFromLegacy: false, strippedClinicalData: false };
    }

    let migratedFromLegacy = false;
    let strippedClinicalData = false;

    const legacyRaw = storage.getItem(LEGACY_SOCIO_DRAFT_KEY);
    if (legacyRaw) {
        try {
            const parsedLegacy = JSON.parse(legacyRaw);
            const sanitized = sanitizeSocioDraft(parsedLegacy);
            if (sanitized.hadClinicalOrSensitiveData) {
                strippedClinicalData = true;
            }
            if (sanitized.draft && !storage.getItem(scopedKey)) {
                storage.setItem(scopedKey, JSON.stringify(sanitized.draft));
                migratedFromLegacy = true;
            }
        } catch {
            // Borrador legacy corrupto: se descarta
        } finally {
            storage.removeItem(LEGACY_SOCIO_DRAFT_KEY);
        }
    }

    const scopedRaw = storage.getItem(scopedKey);
    if (!scopedRaw) {
        return { pendingDraft: null, migratedFromLegacy, strippedClinicalData };
    }

    try {
        const parsedScoped = JSON.parse(scopedRaw);
        const sanitizedScoped = sanitizeSocioDraft(parsedScoped);
        if (sanitizedScoped.hadClinicalOrSensitiveData) {
            strippedClinicalData = true;
        }
        if (!sanitizedScoped.draft) {
            storage.removeItem(scopedKey);
            return { pendingDraft: null, migratedFromLegacy, strippedClinicalData };
        }
        if (sanitizedScoped.strippedKeys.length > 0) {
            storage.setItem(scopedKey, JSON.stringify(sanitizedScoped.draft));
        }
        return {
            pendingDraft: sanitizedScoped.draft,
            migratedFromLegacy,
            strippedClinicalData,
        };
    } catch {
        storage.removeItem(scopedKey);
        return { pendingDraft: null, migratedFromLegacy, strippedClinicalData };
    }
}

export function clearScopedAndLegacySocioDraft(storage: StorageLike, adminUserId?: string | null): void {
    const scopedKey = getScopedSocioDraftKey(adminUserId);
    if (scopedKey) {
        storage.removeItem(scopedKey);
    }
    storage.removeItem(LEGACY_SOCIO_DRAFT_KEY);
}

export interface ApplyProposalResult<T extends Record<string, any>> {
    blocked: boolean;
    identityCheck: IdentityComparisonResult;
    formData: T;
    appliedFields: string[];
}

export function applyProposalToSocioForm<T extends Record<string, any>>(
    prevForm: T,
    consolidated: ConsolidatedDocumentResult['consolidated'] | null | undefined,
    options: {
        overwriteExisting?: boolean;
        manuallyEditedFields?: Set<string>;
        todayStr: string;
        fallbackSourceDescription?: string;
    }
): ApplyProposalResult<T> {
    const c = consolidated || {};
    const identityCheck: IdentityComparisonResult = compareIdentityWithTarget(c, {
        dni: prevForm.dni,
        nombre: prevForm.nombre,
        apellido: prevForm.apellido,
    });

    if (identityCheck.blocked) {
        return {
            blocked: true,
            identityCheck,
            formData: prevForm,
            appliedFields: [],
        };
    }

    const updated: Record<string, any> = { ...prevForm };
    const appliedFields: string[] = [];
    const overwrite = Boolean(options.overwriteExisting);
    const manual = options.manuallyEditedFields;

    const candidateKeys: Array<keyof ConsolidatedDocumentResult['consolidated']> = [
        'nombre',
        'apellido',
        'dni',
        'fechaNacimiento',
        'direccion',
        'localidad',
        'numeroTramite',
        'fechaAlta',
        'fechaVencimiento',
        'medicoNombre',
        'medicoMatricula',
        'diagnosticoPrincipal',
    ];

    for (const key of candidateKeys) {
        const val = c[key];
        if (!val) continue;
        const currentVal = updated[key as string];
        if (!currentVal || (overwrite && !manual?.has(key as string))) {
            updated[key as string] = val;
            appliedFields.push(key as string);
        }
    }

    if (c.fechaVencimiento && (!prevForm.fechaVencimiento || overwrite)) {
        updated.situacionReprocann = c.fechaVencimiento >= options.todayStr ? 'vigente' : 'vencido';
    }

    if (appliedFields.length > 0) {
        updated.fuenteExtraccion = c.fuenteExtraccion || options.fallbackSourceDescription || prevForm.fuenteExtraccion;
        updated.camposExtraidos = Array.from(new Set([...(prevForm.camposExtraidos || []), ...appliedFields]));
    }

    return {
        blocked: false,
        identityCheck,
        formData: updated as T,
        appliedFields,
    };
}
