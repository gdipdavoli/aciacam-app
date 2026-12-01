import { supabase } from './supabaseClient';
import { compressImageFile } from '@/helpers/imageCompression';

export type TipoDocumento = 'dni' | 'reprocann' | 'consentimiento' | 'declaracion_jurada' | 'contrato' | 'contrato_autocultivo' | 'contrato_madre' | string;
export type EstadoVerificacion = 'pendiente' | 'en_revision' | 'aprobado' | 'rechazado';
export type UploadedBy = 'socio_web' | 'socio_whatsapp' | 'admin' | 'staff';

export interface DocumentoSocio {
  id: string;
  socio_id: string;
  tipo: TipoDocumento;
  archivo_path: string | null;
  estado: string | null;
  verificacion_estado: EstadoVerificacion;
  verificacion_obs: string | null;
  verificado_at: string | null;
  verificado_por: string | null;
  fecha_emision: string | null;
  fecha_vencimiento: string | null;
  monto: number | null;
  observaciones: string | null;
  uploaded_by: UploadedBy | null;
  recordatorios_enviados: number;
  ultimo_recordatorio_at: string | null;
  created_at: string | null;
}

export interface EstadoDocumentacionSocio {
  socio_id: string;
  nombre: string;
  apellido: string;
  email: string;
  telefono: string;
  dni_estado: EstadoVerificacion | null;
  dni_archivo: string | null;
  reprocann_estado: EstadoVerificacion | null;
  reprocann_vencimiento: string | null;
  reprocann_archivo: string | null;
  consentimiento_estado: EstadoVerificacion | null;
  consentimiento_archivo: string | null;
  ddjj_estado: EstadoVerificacion | null;
  ddjj_archivo: string | null;
  docs_entregados: number;
  docs_aprobados: number;
  reprocann_por_vencer: boolean;
}

// ── LECTURA ──────────────────────────────────────────────────

/**
 * Obtiene todos los documentos de un socio
 */
export const getDocumentosBySocio = async (socioId: string): Promise<DocumentoSocio[]> => {
  if (typeof window !== 'undefined') {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = {};
      if (session?.access_token) headers['Authorization'] = `Bearer ${session.access_token}`;

      const res = await fetch(`/api/socios/${socioId}/documents`, { headers });
      if (res.ok) {
        const data = await res.json();
        return data || [];
      } else {
        const err = await res.json().catch(() => ({}));
        console.error('Error fetching socio documents:', err);
        return [];
      }
    } catch (e) {
      console.error('Failed to fetch /api/socios/${socioId}/documents', e);
      return [];
    }
  }

  const { data, error } = await supabase
    .from('documentos_socio')
    .select('*')
    .eq('socio_id', socioId)
    .order('created_at', { ascending: false });

  if (error) {
    console.error('getDocumentosBySocio error:', error);
    return [];
  }
  return data || [];
};

/**
 * Obtiene un documento específico por socio y tipo
 */
export const getDocumentoByTipo = async (
  socioId: string,
  tipo: TipoDocumento
): Promise<DocumentoSocio | null> => {
  const { data, error } = await supabase
    .from('documentos_socio')
    .select('*')
    .eq('socio_id', socioId)
    .eq('tipo', tipo)
    .maybeSingle();

  if (error) {
    console.error('getDocumentoByTipo error:', error);
    return null;
  }
  return data;
};

/**
 * Vista consolidada del estado de documentación de todos los socios
 * Útil para el panel interno del equipo de ACIACAM
 */
export const getEstadoDocumentacionTodos = async (): Promise<EstadoDocumentacionSocio[]> => {
  const { data, error } = await supabase
    .from('v_documentacion_socios')
    .select('*')
    .order('apellido');

  if (error) {
    console.error('getEstadoDocumentacionTodos error:', error);
    return [];
  }
  return data || [];
};

/**
 * Socios con documentación incompleta (para el agente de seguimiento)
 */
export const getSociosConDocsPendientes = async (): Promise<EstadoDocumentacionSocio[]> => {
  const { data, error } = await supabase
    .from('v_documentacion_socios')
    .select('*')
    .lt('docs_aprobados', 4); // menos de los 4 documentos requeridos

  if (error) {
    console.error('getSociosConDocsPendientes error:', error);
    return [];
  }
  return data || [];
};

/**
 * Socios con Reprocann por vencer en los próximos N días
 */
export const getSociosReprocannPorVencer = async (diasAnticipacion = 30): Promise<DocumentoSocio[]> => {
  const hasta = new Date();
  hasta.setDate(hasta.getDate() + diasAnticipacion);

  const { data, error } = await supabase
    .from('documentos_socio')
    .select('*, socios(nombre, apellido, email, telefono)')
    .eq('tipo', 'reprocann')
    .eq('verificacion_estado', 'aprobado')
    .lte('fecha_vencimiento', hasta.toISOString())
    .gte('fecha_vencimiento', new Date().toISOString())
    .order('fecha_vencimiento');

  if (error) {
    console.error('getSociosReprocannPorVencer error:', error);
    return [];
  }
  return data || [];
};

// ── ESCRITURA ─────────────────────────────────────────────────

/**
 * Crear o actualizar un documento (upsert por socio_id + tipo)
 * Reemplaza el updateSocioDocumentacion() vacío en storeService.ts
 */
export const upsertDocumentoSocio = async (
  socioId: string,
  tipo: TipoDocumento,
  updates: {
    archivo_path?: string;
    estado?: string;
    verificacion_estado?: EstadoVerificacion;
    verificacion_obs?: string;
    fecha_emision?: string;
    fecha_vencimiento?: string;
    monto?: number;
    observaciones?: string;
    uploaded_by?: UploadedBy;
    user_id?: string;
    numero_tramite?: string;
    numeroTramite?: string;
  }
): Promise<DocumentoSocio | null> => {
  const cleanTipo = (tipo === 'declaracionJurada' || tipo === 'declaracion_jurada') ? 'declaracion_jurada' : tipo;

  // In browser, route all document writes through authenticated BFF endpoint
  if (typeof window !== 'undefined') {
    const { data: { session } } = await supabase.auth.getSession();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json'
    };
    if (session?.access_token) {
      headers['Authorization'] = `Bearer ${session.access_token}`;
    }

    const payload: any = {
      tipo: cleanTipo,
      ...updates
    };
    if (updates.numeroTramite && !updates.numero_tramite) {
      payload.numero_tramite = updates.numeroTramite;
    }

    const res = await fetch(`/api/socios/${socioId}/documents`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Error al guardar el documento' }));
      throw new Error(err.error || 'Error al guardar el documento');
    }

    const json = await res.json();
    return json.document || json;
  }

  // Fallback for Node scripts / server-side execution with client
  // Check existing document for (socio_id, tipo) respecting documentos_socio_unique_socio_tipo
  const { data: existingDoc } = await supabase
    .from('documentos_socio')
    .select('id, version')
    .eq('socio_id', socioId)
    .eq('tipo', cleanTipo)
    .maybeSingle();

  if (existingDoc) {
    const { data, error } = await supabase
      .from('documentos_socio')
      .update({
        ...updates,
        tipo: cleanTipo,
        is_current: true,
        version: updates.archivo_path ? (existingDoc.version || 1) + 1 : (existingDoc.version || 1)
      })
      .eq('id', existingDoc.id)
      .select()
      .single();

    if (error) {
      console.error('upsertDocumentoSocio update error:', error);
      throw error;
    }
    return data;
  } else {
    const { data, error } = await supabase
      .from('documentos_socio')
      .insert({
        socio_id: socioId,
        tipo: cleanTipo,
        ...updates,
        is_current: true,
        version: 1
      })
      .select()
      .single();

    if (error) {
      console.error('upsertDocumentoSocio insert error:', error);
      throw error;
    }
    return data;
  }
};

/**
 * El admin verifica (aprueba o rechaza) un documento
 */
export const verificarDocumento = async (
  documentoId: string,
  estado: 'aprobado' | 'rechazado',
  observaciones: string | null,
  verificadoPor: string // email o nombre del admin
): Promise<void> => {
  // If in browser, use authenticated API if socioId is available or direct update
  const { error } = await supabase
    .from('documentos_socio')
    .update({
      verificacion_estado: estado,
      verificacion_obs: observaciones,
      verificado_at: new Date().toISOString(),
      verificado_por: verificadoPor,
    })
    .eq('id', documentoId);

  if (error) {
    console.error('verificarDocumento error:', error);
    throw error;
  }
};

/**
 * Registra que se envió un recordatorio al socio (incrementa contador)
 * Lo llama el agente WA después de enviar el mensaje
 */
export const registrarRecordatorioEnviado = async (
  socioId: string,
  tipo: TipoDocumento
): Promise<void> => {
  // Primero obtenemos el doc para incrementar
  const doc = await getDocumentoByTipo(socioId, tipo);

  if (!doc) {
    // Si no existe el doc todavía, lo creamos como pendiente
    await upsertDocumentoSocio(socioId, tipo, {
      verificacion_estado: 'pendiente',
    });
  }

  const { error } = await supabase.rpc('incrementar_recordatorio', {
    p_socio_id: socioId,
    p_tipo: tipo,
  });

  // Fallback si el RPC no existe: update manual
  if (error) {
    const { error: updateError } = await supabase
      .from('documentos_socio')
      .update({
        recordatorios_enviados: (doc?.recordatorios_enviados ?? 0) + 1,
        ultimo_recordatorio_at: new Date().toISOString(),
      })
      .eq('socio_id', socioId)
      .eq('tipo', tipo);

    if (updateError) console.error('registrarRecordatorioEnviado error:', updateError);
  }
};

// ── STORAGE ───────────────────────────────────────────────────

export interface UploadDocumentoOptions {
  fechaEmision?: string;
  fechaVencimiento?: string;
  numeroTramite?: string;
}

/**
 * Sube un archivo de documento al Storage de Supabase
 * y guarda el path en documentos_socio
 */
export const uploadDocumento = async (
  socioId: string,
  tipo: TipoDocumento,
  file: File,
  uploadedBy: UploadedBy = 'socio_web',
  userId?: string,
  options?: UploadDocumentoOptions
): Promise<any> => {
  // Compress image if applicable (JPEG/PNG/WEBP) before uploading
  const fileToUpload = await compressImageFile(file);

  // If in browser environment, use authenticated BFF endpoint /api/docs/upload
  if (typeof window !== 'undefined') {
    const formData = new FormData();
    formData.append('file', fileToUpload);
    formData.append('socioId', socioId);
    formData.append('docType', tipo);
    if (options?.fechaEmision) formData.append('fechaEmision', options.fechaEmision);
    if (options?.fechaVencimiento) formData.append('fechaVencimiento', options.fechaVencimiento);
    if (options?.numeroTramite) formData.append('numeroTramite', options.numeroTramite);

    const { data: { session } } = await supabase.auth.getSession();
    const headers: Record<string, string> = {};
    if (session?.access_token) {
      headers['Authorization'] = `Bearer ${session.access_token}`;
    }

    const res = await fetch('/api/docs/upload', {
      method: 'POST',
      headers,
      body: formData
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Error al subir el documento' }));
      throw new Error(err.error || 'Error al subir el documento');
    }

    return await res.json();
  }

  // 1. Subir al bucket 'documentos-socios' (fallback fuera de browser)
  const ext = fileToUpload.name.split('.').pop();
  const path = `${socioId}/${tipo}_${Date.now()}.${ext}`;

  const { error: storageError } = await supabase.storage
    .from('documentos-socios')
    .upload(path, fileToUpload, { upsert: true });

  if (storageError) {
    console.error('uploadDocumento storage error:', storageError);
    throw storageError;
  }

  // 2. Guardar path en la tabla
  return upsertDocumentoSocio(socioId, tipo, {
    archivo_path: path,
    verificacion_estado: 'pendiente',
    uploaded_by: uploadedBy,
    user_id: userId,
    fecha_emision: options?.fechaEmision,
    fecha_vencimiento: options?.fechaVencimiento,
  });
};

/**
 * Obtiene la URL pública (o signed URL) de un documento
 */
export const getUrlDocumento = async (archivoPath: string): Promise<string | null> => {
  if (!archivoPath) return null;

  // Use authenticated BFF endpoint in browser
  if (typeof window !== 'undefined') {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = {};
      if (session?.access_token) headers['Authorization'] = `Bearer ${session.access_token}`;

      const res = await fetch(`/api/docs/signed-url?path=${encodeURIComponent(archivoPath)}`, { headers });
      if (res.ok) {
        const body = await res.json();
        return body.signedUrl || null;
      }
    } catch (e) {
      console.warn('Fallback to direct storage createSignedUrl', e);
    }
  }

  const { data } = await supabase.storage
    .from('documentos-socios')
    .createSignedUrl(archivoPath, 60 * 60); // 1 hora de validez

  return data?.signedUrl ?? null;
};
