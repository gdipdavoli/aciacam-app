import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { authenticate, hasStaffRole } from '@/app/lib/api-auth';
import { 
    extractTextFromPdfBufferAsync, 
    extractDataFromDocumentText, 
    consolidateDocumentExtractions,
    validateIdentityMatch,
    sanitizeDiagnosis,
    sanitizeDiagnosisWithMeta,
    sanitizeLocalDoctorName,
    sanitizeLocalMatricula,
    normalizeCalendarDate,
    normalizeDni,
    UnifiedDocumentExtraction 
} from '@/app/lib/ocr-contract';

export const runtime = 'nodejs';
export const maxDuration = 60; // Fluid compute timeout extendido para modelos de visión multimodal (Vercel)

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;
// Presupuesto acotado a 28s para respetar el límite de 60s de Vercel y evitar solapamiento con reintentos
const AGENT_CORE_TIMEOUT_MS = Number(process.env.AGENT_CORE_TIMEOUT_MS) || 28000;

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: {
        autoRefreshToken: false,
        persistSession: false
    }
});

export async function POST(req: NextRequest) {
    try {
        // 1. Autenticación y Autorización Staff / Admin con rol real verificado
        const authResult = await authenticate(req, supabaseAdmin);
        const caller = (authResult && typeof authResult === 'object' && 'user' in authResult)
            ? (authResult as any).user
            : authResult;

        if (!caller) {
            return NextResponse.json({ error: 'Iniciá sesión para continuar' }, { status: 401 });
        }

        // Obtener el perfil y rol real del socio desde public.socios
        const { data: socioData } = await supabaseAdmin
            .from('socios')
            .select('id, rol')
            .eq('auth_user_id', caller.id)
            .maybeSingle();

        const callerRole = (socioData?.rol || caller.app_metadata?.role || '').toLowerCase().trim();
        const isStaff = callerRole === 'admin' || callerRole === 'staff';
        if (!isStaff) {
            return NextResponse.json({ error: 'Solo el personal administrativo puede procesar extracción documental' }, { status: 403 });
        }

        // 2. Parsear FormData: admite archivo único ('file') o múltiples ('files')
        const formData = await req.formData();
        const targetSocioDni = formData.get('socioDni') as string | null;

        const filesToProcess: File[] = [];
        const filesMulti = formData.getAll('files') as File[];
        const singleFile = formData.get('file') as File | null;

        if (filesMulti && filesMulti.length > 0) {
            for (const f of filesMulti) {
                if (f && typeof f.size === 'number') filesToProcess.push(f);
            }
        } else if (singleFile && typeof singleFile.size === 'number') {
            filesToProcess.push(singleFile);
        }

        if (filesToProcess.length === 0) {
            return NextResponse.json({ error: 'No se suministró ningún archivo para procesar' }, { status: 400 });
        }

        // 3. Procesar cada archivo individualmente con aislamiento de fallas
        const processedItems: Array<{ filename: string; extraction: UnifiedDocumentExtraction }> = [];

        // Configuración de integración granular para OCR documental (Sprint UX-03D)
        // Bandera específica sin habilitar globalmente Agent Core
        const agentCoreBaseUrl = process.env.AGENT_CORE_PYTHON_URL || process.env.AGENT_CORE_BASE_URL || process.env.AGENT_CORE_URL;
        const agentCoreBffSecret = process.env.AGENT_CORE_BFF_SECRET;
        const isDocumentOcrEnabled = process.env.AGENT_CORE_DOCUMENT_OCR_ENABLED === 'true';
        const hasAgentCoreConfig = Boolean(agentCoreBaseUrl && agentCoreBffSecret && isDocumentOcrEnabled);

        for (const file of filesToProcess) {
            // Validación de tamaño (máximo 15MB)
            if (file.size > 15 * 1024 * 1024) {
                processedItems.push({
                    filename: file.name,
                    extraction: {
                        documentType: 'desconocido',
                        confidence: { overall: 0, fields: {} },
                        isLegible: false,
                        extractionSource: 'local_text_layer',
                        sourceDescription: 'Archivo excedió el límite de tamaño',
                        warnings: ['El archivo excede el límite máximo permitido de 15MB'],
                        errors: ['Tamaño no admitido (> 15MB)'],
                        humanValidated: false,
                        totalPages: 0,
                        requiresVisualOcr: false
                    }
                });
                continue;
            }

            const isPdf = file.type === 'application/pdf' || file.type === 'application/x-pdf' || file.name.toLowerCase().endsWith('.pdf');
            let fileMime = file.type ? file.type.split(';')[0].trim().toLowerCase() : '';
            if (isPdf) {
                fileMime = 'application/pdf';
            } else if (!fileMime || fileMime === 'application/octet-stream') {
                if (file.name.toLowerCase().endsWith('.png')) fileMime = 'image/png';
                else if (file.name.toLowerCase().endsWith('.webp')) fileMime = 'image/webp';
                else fileMime = 'image/jpeg';
            }
            // Copia segura de buffer para evitar desasociación (detached ArrayBuffer) por PDF.js
            const fileArrayBuffer = await file.arrayBuffer();
            const rawFileBuffer = Buffer.from(fileArrayBuffer);
            const base64Content = rawFileBuffer.toString('base64');

            let detectedPages = 1;
            if (isPdf) {
                try {
                    const sliceUint8 = new Uint8Array(fileArrayBuffer.slice(0));
                    const { totalPages } = await extractTextFromPdfBufferAsync(sliceUint8);
                    detectedPages = totalPages || 1;
                } catch {
                    detectedPages = 1;
                }
            }

            let agentCoreExtraction: UnifiedDocumentExtraction | null = null;

            // Intento prioritario 1: Extracción inteligente vía Agent Core (Gemini Vision)
            let errorCategory = 'NONE';
            let failureReason = '';
            let canRetry = true;

            if (hasAgentCoreConfig) {
                try {
                    const cleanUrl = agentCoreBaseUrl!.replace(/\/+$/, '');

                    const callerUserId = caller.id;
                    const callerSocioId = socioData?.id || caller.id;

                    const makeCall = async () => {
                        return await fetch(`${cleanUrl}/api/v1/documents/analyze-read-only`, {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                'X-Agent-Core-Secret': agentCoreBffSecret!,
                                'Authorization': `Bearer ${agentCoreBffSecret!}`,
                                'X-Delegated-Auth-User-Id': callerUserId,
                                'X-Delegated-User-Role': callerRole,
                                'X-Delegated-Socio-Id': callerSocioId,
                            },
                            body: JSON.stringify({
                                file_bytes_base64: base64Content,
                                mime_type: fileMime,
                                filename: file.name,
                            }),
                            signal: AbortSignal.timeout(AGENT_CORE_TIMEOUT_MS),
                        });
                    };

                    let acResponse: Response | null = null;
                    try {
                        acResponse = await makeCall();
                    } catch (fetchErr: any) {
                        if (fetchErr.name === 'TimeoutError' || fetchErr.name === 'AbortError') {
                            errorCategory = 'TIMEOUT';
                            failureReason = `Timeout de Agent Core superado (${AGENT_CORE_TIMEOUT_MS / 1000}s)`;
                            console.warn(`[Extraction] Timeout al conectar con Agent Core (${AGENT_CORE_TIMEOUT_MS / 1000}s).`);
                        } else {
                            errorCategory = 'CONNECTION_ERROR';
                            failureReason = fetchErr.message || 'Error de conexión con Agent Core';
                            console.warn(`[Extraction] Error de conexión con Agent Core: ${failureReason}.`);
                        }
                    }

                    if (acResponse) {
                        if (acResponse.ok) {
                            let acData = await acResponse.json();

                            if (acData && (acData.status === 'success' || acData.status === 'partial_success')) {
                                const f = acData.fields || {};

                                // Mapeo cruzado de campos para asegurar compatibilidad camelCase y snake_case
                                const camelMap: Record<string, string> = {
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
                                    dni: 'dni',
                                };
                                const combinedTrace: Record<string, any> = {};
                                for (const [k, v] of Object.entries(f)) {
                                    const entry = {
                                        value: (v as any)?.value,
                                        confidence: (v as any)?.confidence ?? 0.9,
                                        source: 'agent_core_gemini',
                                        sourceReference: (v as any)?.source_reference || `Agent Core (${acData.model_used || 'gemini-3.5-flash'})`,
                                        requiresReview: (v as any)?.requires_review ?? false,
                                        warnings: (v as any)?.warnings || []
                                    };
                                    combinedTrace[k] = entry;
                                    if (camelMap[k]) {
                                        combinedTrace[camelMap[k]] = entry;
                                    }
                                }

                                    const cleanDoctor = sanitizeLocalDoctorName(f.medico_nombre?.value);
                                    const cleanMatricula = sanitizeLocalMatricula(f.medico_matricula?.value);
                                    const cleanDiag = sanitizeDiagnosis(f.diagnostico?.value);

                                    agentCoreExtraction = {
                                        documentType: (['reprocann', 'consentimiento', 'dni', 'receta'].includes(acData.document_type)
                                            ? acData.document_type
                                            : 'desconocido') as any,
                                        titular: (f.nombre?.value || f.apellido?.value) ? {
                                            nombre: f.nombre?.value || undefined,
                                            apellido: f.apellido?.value || undefined,
                                        } : undefined,
                                        dni: normalizeDni(f.dni?.value) || undefined,
                                        fechaNacimiento: normalizeCalendarDate(f.fecha_nacimiento?.value) || undefined,
                                        numeroTramite: f.numero_tramite?.value || undefined,
                                        fechaEmision: normalizeCalendarDate(f.fecha_emision?.value || f.fecha_alta?.value) || undefined,
                                        fechaVencimiento: normalizeCalendarDate(f.fecha_vencimiento?.value) || undefined,
                                        tipoAutorizacion: f.tipo_autorizacion?.value || undefined,
                                        medico: (cleanDoctor || cleanMatricula) ? {
                                            nombre: cleanDoctor,
                                            matricula: cleanMatricula,
                                        } : undefined,
                                        diagnostico: cleanDiag,
                                    confidence: {
                                        overall: typeof acData.confidence === 'number' ? acData.confidence : 0.9,
                                        fields: Object.fromEntries(
                                            Object.entries(f).map(([k, v]: [string, any]) => [k, v?.confidence ?? 0.9])
                                        )
                                    },
                                    isLegible: acData.is_legible ?? true,
                                    extractionSource: 'agent_core_gemini',
                                    sourceDescription: `Agent Core (Gemini Vision - ${acData.model_used || 'gemini-3.5-flash'})`,
                                    warnings: acData.warnings || [],
                                    errors: acData.errors || [],
                                    humanValidated: false,
                                    totalPages: detectedPages,
                                    requiresVisualOcr: false,
                                    hasImageOnlyLayer: false,
                                    detectedFieldsCount: Object.keys(f).length,
                                    fieldTraceability: combinedTrace,
                                    canRetryGemini: false,
                                };
                            } else {
                                failureReason = acData?.warnings?.[0] || 'Agent Core no pudo interpretar los campos del documento.';
                            }
                        } else {
                            if (acResponse.status === 401) {
                                errorCategory = 'AUTH_ERROR';
                                canRetry = false;
                                failureReason = 'Autenticación S2S rechazada por Agent Core.';
                            } else if (acResponse.status === 403) {
                                errorCategory = 'FORBIDDEN';
                                canRetry = false;
                                failureReason = 'Rol no autorizado para extracción documental.';
                            } else if (acResponse.status === 423) {
                                errorCategory = 'OCR_DISABLED';
                                canRetry = false;
                                failureReason = 'OCR deshabilitado por política en Agent Core.';
                            } else if (acResponse.status === 400) {
                                errorCategory = 'BAD_REQUEST';
                                canRetry = false;
                                failureReason = 'Documento o formato rechazado por validación.';
                            } else {
                                errorCategory = `HTTP_${acResponse.status}`;
                                failureReason = `Agent Core retornó HTTP ${acResponse.status}`;
                            }
                            console.warn(`[Extraction] Agent Core no procesó el documento: ${failureReason}. Aplicando fallback local.`);
                        }
                    }
                } catch (acErr: any) {
                    console.warn(`[Extraction] Excepción no controlada con Agent Core (${acErr.message || acErr}). Aplicando fallback local.`);
                    failureReason = acErr.message || 'Error inesperado';
                }
            }

            if (!agentCoreExtraction) {
                // Intento secundario read-only: Gemini Vision directo sin activar orquestador Agent Core
                const directGeminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY;
                if (directGeminiKey && (!isPdf || detectedPages <= 6)) {
                    try {
                        const geminiModel = process.env.GEMINI_VISION_MODEL || 'gemini-3.5-flash-lite';
                        const candidateModels = process.env.GEMINI_VISION_MODEL
                            ? [geminiModel]
                            : [geminiModel, 'gemini-3-flash-preview'];
                        const prompt = [
                            'Extrae en JSON estricto los datos visibles de este documento argentino (REPROCANN, Consentimiento Informado, Constancia de Trámite, DNI o Receta).',
                            'REGLAS ESTRICTAS: No inventes, resumas ni infieras campos ausentes o ilegibles; usa null cuando falten.',
                            'CLASIFICACIÓN: Evalúa encabezados institucionales, referencias explícitas a REPROCANN, número de trámite, datos del paciente, datos del médico y estructura documental (NO dependas únicamente de la presencia de fechas). Un certificado/credencial con encabezado REPROCANN y número de trámite/paciente/médico debe clasificarse como "reprocann" aunque no tenga fechas; si incluye notas legales sobre consentimiento o DDJJ en el pie sigue siendo "reprocann". Solo clasifica como "consentimiento" si su encabezado/estructura corresponde a Consentimiento Informado Bilateral o Declaración Jurada. Si la evidencia es insuficiente o contradictoria, usa "desconocido".',
                            'Para Consentimiento o DNI: fecha_emision y fecha_vencimiento deben ser null (no confundir vencimiento del DNI ni firma con vigencia REPROCANN).',
                            'Para diagnostico: transcribe el diagnóstico médico literal y completo aunque continúe en otra página, sin truncar ni resumir; marca diagnostico_incompleto=true si el texto aparece cortado.',
                            'Claves exactas: document_type ("reprocann"|"consentimiento"|"constancia_tramite"|"dni"|"receta"|"desconocido"), has_reprocann_header (boolean), has_consentimiento_header (boolean), nombre, apellido, dni, fecha_nacimiento (YYYY-MM-DD), domicilio, localidad, numero_tramite, fecha_emision (YYYY-MM-DD), fecha_vencimiento (YYYY-MM-DD), tipo_autorizacion ("ong"|"autocultivo"|"cultivador_solidario"|null), medico_nombre, medico_matricula, diagnostico, diagnostico_incompleto (boolean), diagnostico_pages (array de enteros 1-based), field_pages (objeto campo->entero 1-based), is_legible (boolean).'
                        ].join(' ');
                        let gRes: Response | null = null;
                        let usedGeminiModel = geminiModel;
                        const deadline = Date.now() + AGENT_CORE_TIMEOUT_MS;
                        for (const modelCandidate of candidateModels) {
                            const remainingMs = Math.max(2000, deadline - Date.now());
                            usedGeminiModel = modelCandidate;
                            gRes = await fetch(
                                `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelCandidate)}:generateContent?key=${encodeURIComponent(directGeminiKey)}`,
                                {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({
                                        contents: [{
                                            parts: [
                                                { text: prompt },
                                                { inline_data: { mime_type: fileMime, data: base64Content } }
                                            ]
                                        }],
                                        generationConfig: { responseMimeType: 'application/json', temperature: 0 }
                                    }),
                                    signal: AbortSignal.timeout(remainingMs),
                                }
                            );
                            if (gRes.ok || (gRes.status !== 503 && gRes.status !== 429)) break;
                        }
                        if (gRes && gRes.ok) {
                            const gJson: any = await gRes.json();
                            const rawText = gJson?.candidates?.[0]?.content?.parts?.[0]?.text || '';
                            const parsed = JSON.parse(rawText);
                            const hasRepHdr = Boolean(parsed?.has_reprocann_header);
                            const hasConsHdr = Boolean(parsed?.has_consentimiento_header);
                            let docType = (['reprocann', 'consentimiento', 'constancia_tramite', 'dni', 'receta'].includes(parsed?.document_type)
                                ? parsed.document_type
                                : 'desconocido') as any;
                            const extraWarnings: string[] = [];
                            if (hasRepHdr && hasConsHdr) {
                                docType = 'desconocido';
                                extraWarnings.push('Conflicto de clasificación documental en encabezados; requiere revisión manual.');
                            } else if (docType === 'consentimiento' && hasRepHdr && !hasConsHdr) {
                                docType = 'reprocann';
                            }
                            const cleanDoc = sanitizeLocalDoctorName(parsed?.medico_nombre || undefined);
                            const cleanMat = sanitizeLocalMatricula(parsed?.medico_matricula || undefined);
                            const diagMeta = sanitizeDiagnosisWithMeta(parsed?.diagnostico || undefined, { isStructuredBlock: true });
                            const cleanDiag = diagMeta.value;
                            const isDiagIncomplete = diagMeta.truncated || Boolean(parsed?.diagnostico_incompleto);
                            if (isDiagIncomplete) {
                                extraWarnings.push('Diagnóstico extenso o incompleto: verificar el texto completo en el documento original.');
                            }
                            const normNombre = typeof parsed?.nombre === 'string' && parsed.nombre.trim() ? parsed.nombre.trim() : undefined;
                            const normApellido = typeof parsed?.apellido === 'string' && parsed.apellido.trim() ? parsed.apellido.trim() : undefined;
                            const normDni = normalizeDni(parsed?.dni) || undefined;
                            const normNac = normalizeCalendarDate(parsed?.fecha_nacimiento) || undefined;
                            const normDom = typeof parsed?.domicilio === 'string' && parsed.domicilio.trim() ? parsed.domicilio.trim() : undefined;
                            const normLoc = typeof parsed?.localidad === 'string' && parsed.localidad.trim() ? parsed.localidad.trim() : undefined;
                            const normTramite = typeof parsed?.numero_tramite === 'string' && parsed.numero_tramite.trim() ? parsed.numero_tramite.trim() : undefined;
                            const normEmision = docType === 'reprocann' ? (normalizeCalendarDate(parsed?.fecha_emision) || undefined) : undefined;
                            const normVenc = (docType !== 'consentimiento' && docType !== 'dni') ? (normalizeCalendarDate(parsed?.fecha_vencimiento) || undefined) : undefined;
                            const normAut = (docType === 'reprocann' && typeof parsed?.tipo_autorizacion === 'string' && parsed.tipo_autorizacion.trim())
                                ? parsed.tipo_autorizacion.trim().toLowerCase()
                                : undefined;

                            const fieldPages: Record<string, number> = parsed?.field_pages && typeof parsed.field_pages === 'object' ? parsed.field_pages : {};
                            const diagPages: number[] = Array.isArray(parsed?.diagnostico_pages)
                                ? parsed.diagnostico_pages.filter((p: any) => typeof p === 'number' && p >= 1)
                                : [];

                            const visionTrace: Record<string, any> = {};
                            const addVisionTrace = (key: string, val: string | undefined, pageKey: string, requiresRev = false) => {
                                if (!val) return;
                                const p = typeof fieldPages[pageKey] === 'number' && fieldPages[pageKey] >= 1 ? fieldPages[pageKey] : 1;
                                visionTrace[key] = {
                                    value: val,
                                    confidence: 0.88,
                                    source: 'agent_core_gemini',
                                    origin: 'ocr_visual',
                                    sourceReference: `Gemini Vision (Pág. ${p})`,
                                    sourceDocument: file.name,
                                    page: p,
                                    reviewStatus: 'pending_review',
                                    requiresReview: requiresRev,
                                    warnings: [],
                                };
                            };
                            addVisionTrace('nombre', normNombre, 'nombre');
                            addVisionTrace('apellido', normApellido, 'apellido');
                            addVisionTrace('dni', normDni, 'dni');
                            addVisionTrace('fechaNacimiento', normNac, 'fecha_nacimiento');
                            addVisionTrace('direccion', normDom, 'domicilio');
                            addVisionTrace('localidad', normLoc, 'localidad');
                            addVisionTrace('numeroTramite', normTramite, 'numero_tramite');
                            addVisionTrace('fechaEmision', normEmision, 'fecha_emision');
                            addVisionTrace('fechaVencimiento', normVenc, 'fecha_vencimiento');
                            addVisionTrace('tipoAutorizacion', normAut, 'tipo_autorizacion');
                            addVisionTrace('medicoNombre', cleanDoc, 'medico_nombre');
                            addVisionTrace('medicoMatricula', cleanMat, 'medico_matricula');
                            if (cleanDiag) {
                                const firstP = diagPages[0] || (typeof fieldPages['diagnostico'] === 'number' ? fieldPages['diagnostico'] : 1);
                                visionTrace['diagnosticoPrincipal'] = {
                                    value: cleanDiag,
                                    confidence: 0.85,
                                    source: 'agent_core_gemini',
                                    origin: 'ocr_visual',
                                    sourceReference: diagPages.length > 1
                                        ? `Gemini Vision (Págs. ${diagPages[0]}-${diagPages[diagPages.length - 1]})`
                                        : `Gemini Vision (Pág. ${firstP})`,
                                    sourceDocument: file.name,
                                    page: firstP,
                                    pages: diagPages.length > 0 ? diagPages : [firstP],
                                    reviewStatus: 'pending_review',
                                    requiresReview: true,
                                    warnings: isDiagIncomplete
                                        ? ['Pendiente de validación médica', 'Extracción incompleta: diagnóstico extenso o cortado en documento']
                                        : ['Pendiente de validación médica'],
                                };
                            }

                            const detectedCount = Object.keys(visionTrace).length;
                            const isLegibleResult = Boolean(parsed?.is_legible) && detectedCount > 0;

                            agentCoreExtraction = {
                                documentType: docType,
                                titular: (normNombre || normApellido) ? {
                                    nombre: normNombre,
                                    apellido: normApellido,
                                } : undefined,
                                dni: normDni,
                                fechaNacimiento: normNac,
                                domicilio: normDom,
                                localidad: normLoc,
                                numeroTramite: normTramite,
                                fechaEmision: normEmision,
                                fechaVencimiento: normVenc,
                                tipoAutorizacion: normAut,
                                medico: (cleanDoc || cleanMat) ? { nombre: cleanDoc, matricula: cleanMat } : undefined,
                                diagnostico: cleanDiag,
                                confidence: { overall: isLegibleResult ? 0.88 : 0.2, fields: {} },
                                isLegible: isLegibleResult,
                                extractionSource: 'agent_core_gemini',
                                sourceDescription: `Gemini Vision Read-Only (${usedGeminiModel})`,
                                warnings: [
                                    'Extracción visual asistida (solo lectura). Requiere validación humana obligatoria.',
                                    ...extraWarnings,
                                ],
                                errors: [],
                                humanValidated: false,
                                totalPages: detectedPages,
                                requiresVisualOcr: !isLegibleResult,
                                hasImageOnlyLayer: !isPdf || detectedCount > 0,
                                detectedFieldsCount: detectedCount,
                                fieldTraceability: visionTrace,
                                canRetryGemini: false,
                            };
                        } else {
                            failureReason = failureReason || `Gemini Vision retornó HTTP ${gRes?.status ?? 'ERROR'}`;
                        }
                    } catch (gErr: any) {
                        failureReason = failureReason || gErr?.message || 'Error al invocar Gemini Vision directo';
                    }
                }
            }

            if (agentCoreExtraction) {
                processedItems.push({
                    filename: file.name,
                    extraction: agentCoreExtraction
                });
                continue;
            }

            // Intento secundario 2: Fallback local (unpdf para PDF, o aviso de manual para imágenes)
            if (isPdf) {
                try {
                    const fallbackUint8 = new Uint8Array(rawFileBuffer.buffer.slice(rawFileBuffer.byteOffset, rawFileBuffer.byteOffset + rawFileBuffer.byteLength));
                    const { pages, totalPages, isLikelyImageOnly } = await extractTextFromPdfBufferAsync(fallbackUint8);
                    const docExtraction = extractDataFromDocumentText(pages, file.name, totalPages);

                    if (isLikelyImageOnly && !docExtraction.requiresVisualOcr) {
                        docExtraction.requiresVisualOcr = true;
                        docExtraction.hasImageOnlyLayer = true;
                    }

                    if (hasAgentCoreConfig) {
                        if (errorCategory === 'TIMEOUT') {
                            docExtraction.warnings.push(`Extracción asistida local: Agent Core demoró más de ${AGENT_CORE_TIMEOUT_MS / 1000}s. Podés reintentar el análisis con Gemini.`);
                        } else if (errorCategory === 'AUTH_ERROR' || errorCategory === 'OCR_DISABLED') {
                            docExtraction.warnings.push('Extracción asistida local: El servicio OCR centralizado está inactivo por configuración de seguridad.');
                        } else {
                            docExtraction.warnings.push('Extracción asistida local: Agent Core no estuvo disponible temporalmente. Se leyó la capa de texto PDF.');
                        }
                    }

                    const hasDirectGeminiKey = Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY);
                    docExtraction.canRetryGemini = canRetry && (
                        (hasAgentCoreConfig && errorCategory !== 'AUTH_ERROR' && errorCategory !== 'OCR_DISABLED') ||
                        hasDirectGeminiKey
                    );
                    docExtraction.failureReason = failureReason;

                    processedItems.push({
                        filename: file.name,
                        extraction: docExtraction
                    });
                } catch (pdfErr: any) {
                    // Manejo grácil de PDF corrupto o malformado
                    processedItems.push({
                        filename: file.name,
                        extraction: {
                            documentType: 'desconocido',
                            confidence: { overall: 0, fields: {} },
                            isLegible: false,
                            extractionSource: 'local_text_layer',
                            sourceDescription: 'Error en decodificación de estructura PDF',
                            warnings: [`No se pudo leer la estructura del PDF (${pdfErr.message || 'archivo dañado o formato no estándar'}). Requiere carga manual.`],
                            errors: ['Archivo PDF no estructurado o dañado'],
                            humanValidated: false,
                            totalPages: 0,
                            requiresVisualOcr: false
                        }
                    });
                }
            } else {
                // Archivo de imagen rasterizada sin Agent Core
                processedItems.push({
                    filename: file.name,
                    extraction: {
                        documentType: 'desconocido',
                        confidence: { overall: 0, fields: {} },
                        isLegible: false,
                        extractionSource: 'local_text_layer',
                        sourceDescription: 'Archivo de imagen rasterizada (requiere entrada manual o visión multimodal)',
                        warnings: [
                            'El archivo es una imagen sin capa de texto digital embebida.',
                            hasAgentCoreConfig 
                                ? 'Agent Core (Gemini Vision) no estuvo disponible temporalmente para OCR.'
                                : 'Por favor complete o verifique los datos del socio manualmente.'
                        ],
                        errors: [],
                        humanValidated: false,
                        totalPages: 1,
                        requiresVisualOcr: true,
                        hasImageOnlyLayer: true,
                        canRetryGemini: canRetry && (hasAgentCoreConfig || Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY)),
                        failureReason: failureReason || undefined
                    }
                });
            }
        }

        // 4. Consolidar resultados multi-documento y detectar discrepancias
        const consolidation = consolidateDocumentExtractions(processedItems);

        // 5. Determinar extracción primaria (la de mayor confianza o la primera válida)
        const primaryExtraction = processedItems.length > 0 
            ? (processedItems.find(p => p.extraction.isLegible)?.extraction || processedItems[0].extraction)
            : consolidation.documentSummaries[0]?.extraction;

        // 6. Cotejo de Identidad si se suministró DNI objetivo del socio
        let identityCheck: any = null;
        const candidateDni = consolidation.consolidated.dni || primaryExtraction?.dni;
        if (targetSocioDni && candidateDni) {
            const check = validateIdentityMatch(candidateDni, targetSocioDni);
            identityCheck = {
                matches: check.match,
                docDni: check.normalizedDoc,
                socioDni: check.normalizedPartner,
                warning: !check.match ? 'Discrepancia detectada: el DNI del documento no coincide con el DNI del socio seleccionado.' : null
            };
            if (!check.match && primaryExtraction) {
                primaryExtraction.warnings.push(`DISCREPANCIA DE IDENTIDAD: DNI del documento (${check.normalizedDoc}) difiere del socio (${check.normalizedPartner})`);
            }
        }

        return NextResponse.json({
            success: true,
            extraction: primaryExtraction,
            extractions: processedItems.map(p => ({ filename: p.filename, ...p.extraction })),
            consolidated: consolidation.consolidated,
            conflicts: consolidation.conflicts,
            documentSummaries: consolidation.documentSummaries,
            identityCheck
        }, {
            headers: { 'Cache-Control': 'no-store' }
        });

    } catch (e: any) {
        console.error('Error en endpoint de extracción documental:', e);
        return NextResponse.json({ 
            error: e.message || 'Error al procesar la extracción documental' 
        }, { status: 500 });
    }
}

