import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { authenticate, hasStaffRole } from '@/app/lib/api-auth';
import { CANONICAL_DOCUMENT_TYPES } from '@/app/lib/document-lifecycle';

// 🔴 CRITICAL: Force Node.js runtime for Service Role compatibility
export const runtime = "nodejs";

// Server-side ONLY environment variables
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;

export async function POST(req: NextRequest) {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
        console.error("Missing server-side Supabase credentials");
        return NextResponse.json({ error: "Server configuration error" }, { status: 500 });
    }

    try {
        // Initialize Supabase with Service Role Key (Bypasses RLS)
        const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
            auth: {
                autoRefreshToken: false,
                persistSession: false
            }
        });

        const user = await authenticate(req, supabaseAdmin);
        if (!user) return NextResponse.json({ error: 'Iniciá sesión para continuar' }, { status: 401 });
        const formData = await req.formData();
        const file = formData.get('file') as File;
        const socioId = formData.get('socioId') as string;
        const rawDocType = formData.get('docType') as string;
        const fechaEmision = (formData.get('fechaEmision') as string | null) || null;
        const fechaVencimiento = (formData.get('fechaVencimiento') as string | null) || null;
        const numeroTramite = (formData.get('numeroTramite') as string | null) || null;
        const rawVerificacionEstado = (formData.get('verificacionEstado') as string | null) || null;
        const rawVerificacionObs = (formData.get('verificacionObs') as string | null) || null;
        const storageOnly = formData.get('storageOnly') === 'true';

        if (!file || !socioId || !rawDocType) {
            return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
        }

        // Canonicalize document type
        const rawLower = rawDocType.toLowerCase().trim();
        const docType = (rawLower === 'declaracionjurada' || rawLower === 'declaracion_jurada' || (rawLower.includes('declaracion') && rawLower.includes('jurada')))
            ? 'declaracion_jurada'
            : rawDocType;

        const VALID_DOC_TYPES: readonly string[] = CANONICAL_DOCUMENT_TYPES;
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(socioId) || !VALID_DOC_TYPES.includes(docType)) {
            return NextResponse.json({ error: 'Tipo de documento inválido o sin clasificar' }, { status: 400 });
        }
        
        const isStaff = await hasStaffRole(user, supabaseAdmin);
        if (!isStaff) {
            const { data: owner, error } = await supabaseAdmin.from('socios').select('auth_user_id').eq('id', socioId).maybeSingle();
            if (error) throw error;
            if (!owner || owner.auth_user_id !== user.id) {
                return NextResponse.json({ error: 'No podés modificar documentos de otro socio' }, { status: 403 });
            }
            if (rawVerificacionEstado && rawVerificacionEstado !== 'pendiente') {
                return NextResponse.json({ error: 'Solo el personal administrativo puede verificar documentos' }, { status: 403 });
            }
        }
        // Basic validation
        if (file.size > 10 * 1024 * 1024) { // 10MB
            return NextResponse.json({ error: "File too large (max 10MB)" }, { status: 400 });
        }

        const safeFilename = file.name.replace(/[^a-zA-Z0-9.-]/g, '_');
        const timestamp = Date.now();
        const path = `${socioId}/${docType}/${timestamp}-${safeFilename}`;
        const bucket = 'documentos-socios';

        const buffer = Buffer.from(await file.arrayBuffer());

        const { data: uploadData, error: uploadError } = await supabaseAdmin.storage
            .from(bucket)
            .upload(path, buffer, {
                contentType: file.type,
                upsert: false
            });

        if (uploadError) {
            console.error("Supabase Storage Upload Error:", uploadError);
            return NextResponse.json({ error: uploadError.message }, { status: 500 });
        }

        if (storageOnly) {
            return NextResponse.json({ path: uploadData.path, success: true }, { status: 200 });
        }

        // 2. Look up existing document row for (socio_id, tipo) respecting unique constraint
        const { data: existingDoc, error: existingErr } = await supabaseAdmin
            .from('documentos_socio')
            .select('id, version')
            .eq('socio_id', socioId)
            .eq('tipo', docType)
            .maybeSingle();

        if (existingErr) {
            console.error("Supabase DB Lookup Error:", existingErr);
            return NextResponse.json({ error: "Upload successful but DB lookup failed: " + existingErr.message }, { status: 500 });
        }

        const newVersion = existingDoc ? (existingDoc.version || 1) + 1 : 1;

        // Determination of verification state
        let effectiveEstado = 'pendiente';
        let verificadoAt: string | null = null;
        let verificadoPor: string | null = null;

        if (isStaff && rawVerificacionEstado) {
            const cleanEstado = rawVerificacionEstado.toLowerCase().trim();
            if (['aprobado', 'rechazado', 'en_revision', 'pendiente'].includes(cleanEstado)) {
                effectiveEstado = cleanEstado;
                if (cleanEstado === 'aprobado' || cleanEstado === 'rechazado') {
                    verificadoAt = new Date().toISOString();
                    verificadoPor = user.email || user.id;
                }
            }
        }

        const docPayload: any = {
            socio_id: socioId,
            tipo: docType,
            archivo_path: path,
            verificacion_estado: effectiveEstado,
            verificacion_obs: rawVerificacionObs ? String(rawVerificacionObs).slice(0, 1000) : null,
            verificado_at: verificadoAt,
            verificado_por: verificadoPor,
            is_current: true,
            version: newVersion,
        };
        if (fechaEmision) docPayload.fecha_emision = fechaEmision;
        if (fechaVencimiento) docPayload.fecha_vencimiento = fechaVencimiento;

        let savedDoc: { id: string; verificacion_estado: string } | null = null;
        let dbError: any = null;

        if (existingDoc) {
            const res = await supabaseAdmin
                .from('documentos_socio')
                .update(docPayload)
                .eq('id', existingDoc.id)
                .select('id, verificacion_estado')
                .single();
            savedDoc = res.data;
            dbError = res.error;
        } else {
            const res = await supabaseAdmin
                .from('documentos_socio')
                .insert({ ...docPayload, supersedes_document_id: null })
                .select('id, verificacion_estado')
                .single();
            savedDoc = res.data;
            dbError = res.error;

            if (dbError?.code === '23505') {
                const { data: raced } = await supabaseAdmin
                    .from('documentos_socio')
                    .select('id, version')
                    .eq('socio_id', socioId)
                    .eq('tipo', docType)
                    .maybeSingle();
                const racedVersion = (raced?.version || 1) + 1;
                const retry = await supabaseAdmin
                    .from('documentos_socio')
                    .update({ ...docPayload, version: racedVersion })
                    .eq('socio_id', socioId)
                    .eq('tipo', docType)
                    .select('id, verificacion_estado')
                    .single();
                savedDoc = retry.data;
                dbError = retry.error;
            }
        }

        if (dbError) {
            console.error("Supabase DB Save Error:", dbError);
            // Clean up newly uploaded file so no orphaned file remains when DB persistence fails
            await supabaseAdmin.storage.from(bucket).remove([path]).catch(() => {});
            return NextResponse.json({ error: "Upload successful but DB insert failed: " + dbError.message }, { status: 500 });
        }

        // Audit log for document incorporation and immediate verification if applicable
        try {
            await supabaseAdmin.from('audit_logs').insert({
                user_id: user.id,
                action: effectiveEstado === 'aprobado' ? 'DOCUMENT_VERIFIED' : 'DOCUMENT_UPLOADED',
                entity_type: 'documentos_socio',
                entity_id: savedDoc?.id || socioId,
                details: {
                    socio_id: socioId,
                    tipo: docType,
                    version: newVersion,
                    verificacion_estado: effectiveEstado,
                    verificado_por: verificadoPor,
                    archivo_path: path,
                    fecha_emision: fechaEmision,
                    fecha_vencimiento: fechaVencimiento
                }
            });
        } catch (auditErr) {
            console.warn('Could not register audit log for document upload:', auditErr);
        }

        // 3. If reprocann, persist trámite number and dates to socios table
        if (docType === 'reprocann') {
            const socioUpdates: any = {};
            if (numeroTramite && numeroTramite.trim()) socioUpdates.reprocann_num_tramite = numeroTramite.trim();
            if (fechaVencimiento && fechaVencimiento.trim()) socioUpdates.reprocann_fecha_vencimiento = fechaVencimiento.trim();
            if (fechaEmision && fechaEmision.trim()) socioUpdates.reprocann_fecha_alta = fechaEmision.trim();
            if (Object.keys(socioUpdates).length > 0) {
                const { error: sUpdateErr } = await supabaseAdmin
                    .from('socios')
                    .update(socioUpdates)
                    .eq('id', socioId);
                if (sUpdateErr) {
                    console.error("Error updating socio reprocann fields:", sUpdateErr);
                }
            }
        }

        return NextResponse.json({ path: uploadData.path, success: true }, { status: 200 });

    } catch (error: any) {
        console.error("Upload API Error:", error);
        return NextResponse.json({ error: error.message || "Internal Server Error" }, { status: 500 });
    }
}
