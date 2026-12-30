"use client";
import { DocumentHistory } from "@/components/DocumentHistory";

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter, useParams, useSearchParams, usePathname } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';
import { StoreService } from '@/services/storeService';
import { NotificationService } from '@/services/notificationService';
import { StorageService } from '@/services/storageService';
import { supabase } from '@/services/supabaseClient';
import { createAportesGateway } from '@/app/lib/cuenta-corriente/gateway';
import type { CuentaSocioSummary } from '@/app/lib/cuenta-corriente/contracts';
import { CuentaCorrienteSocio } from '@/app/components/cuenta-corriente/CuentaCorrienteSocio';
import { HistorialPagosSocio } from '@/app/components/cuenta-corriente/HistorialPagosSocio';
import type { TipoDocumento, EstadoVerificacion } from '@/services/documentacionService';
import { Socio, Pedido, DocumentoSocio, DocumentacionSocio, EstadoDocumento, Pago, Notificacion } from '@/types';
import { formatCalendarDate, calculateDaysRemaining, formatTimestamp } from '@/app/lib/date-format';
import { UnifiedDocumentExtraction, compareIdentityWithTarget } from '@/app/lib/ocr-contract';
import { ArrowLeft, Save, FileText, Activity, AlertTriangle, CheckCircle, Edit, ExternalLink, X, Upload, Plus, CreditCard, Send, Bell, MessageSquare, Clock, AlertCircle, XCircle, Sparkles, FileUp, CheckSquare, Shield } from 'lucide-react';

const DOC_CONFIG: Record<string, { needsFecha: boolean; needsMonto: boolean; hasExpiration: boolean }> = {
    consentimiento: { needsFecha: false, needsMonto: false, hasExpiration: false },
    declaracionJurada: { needsFecha: true, needsMonto: false, hasExpiration: false },
    declaracion_jurada: { needsFecha: true, needsMonto: false, hasExpiration: false },
    reprocann: { needsFecha: true, needsMonto: false, hasExpiration: true },
    contrato_autocultivo: { needsFecha: true, needsMonto: true, hasExpiration: true },
    contrato_madre: { needsFecha: true, needsMonto: true, hasExpiration: true },
    contrato: { needsFecha: true, needsMonto: false, hasExpiration: true }
};

// --- HELPER COMPONENTS (Moved outside to prevent re-mounts) ---

const Section = ({ title, children, icon: Icon, actions, defaultOpen = false }: any) => {
    const [isOpen, setIsOpen] = useState(defaultOpen);

    return (
        <section className="bg-card border border-border rounded-lg mb-6 overflow-hidden">
            <div
                className="p-4 border-b border-border bg-muted flex items-center gap-2 cursor-pointer md:cursor-default"
                onClick={() => setIsOpen(!isOpen)}
            >
                {Icon && <Icon size={18} />}
                <h3 className="text-lg font-semibold flex-1">{title}</h3>

                {/* Mobile Chevron */}
                <div className="md:hidden text-muted-foreground">
                    {isOpen ? <div style={{ transform: 'rotate(180deg)' }}>▼</div> : <div>▼</div>}
                </div>

                {actions && <div className="ml-auto" onClick={e => e.stopPropagation()}>{actions}</div>}
            </div>
            {/* Content: Hidden on mobile unless open, Always visible on desktop */}
            <div className={`${isOpen ? 'block' : 'hidden'} md:block p-6 transition-all`}>
                {children}
            </div>
        </section>
    );
};

const InputGroup = ({ label, value, onChange, type = 'text', width = '100%', multiline = false, placeholder, readOnly = false }: any) => (
    <div style={{ marginBottom: '1rem', width }}>
        <label style={{ display: 'block', marginBottom: '0.4rem', fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))', fontWeight: 500 }}>{label}</label>
        {multiline ? (
            <textarea
                value={value || ''}
                onChange={e => !readOnly && onChange(e.target.value)}
                placeholder={readOnly ? '' : placeholder}
                readOnly={readOnly}
                disabled={readOnly}
                style={{
                    width: '100%',
                    padding: '0.5rem',
                    border: readOnly ? '1px dashed transparent' : '1px solid hsl(var(--border))',
                    borderRadius: '4px',
                    fontSize: '0.95rem',
                    minHeight: '80px',
                    fontFamily: 'inherit',
                    backgroundColor: readOnly ? 'rgba(0,0,0,0.02)' : 'transparent',
                    color: readOnly ? 'hsl(var(--foreground))' : 'inherit',
                    resize: readOnly ? 'none' : 'vertical'
                }}
            />
        ) : (
            <input
                type={type}
                value={value || ''}
                onChange={e => !readOnly && onChange(e.target.value)}
                placeholder={readOnly ? '' : placeholder}
                readOnly={readOnly}
                disabled={readOnly}
                style={{
                    width: '100%',
                    padding: '0.5rem',
                    border: readOnly ? '1px dashed transparent' : '1px solid hsl(var(--border))',
                    borderRadius: '4px',
                    fontSize: '0.95rem',
                    backgroundColor: readOnly ? 'rgba(0,0,0,0.02)' : 'transparent',
                    color: readOnly ? 'hsl(var(--foreground))' : 'inherit'
                }}
            />
        )}
    </div>
);

const SelectGroup = ({ label, value, onChange, options, width = '100%', readOnly = false }: any) => (
    <div style={{ marginBottom: '1rem', width }}>
        <label style={{ display: 'block', marginBottom: '0.4rem', fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))', fontWeight: 500 }}>{label}</label>
        <select
            value={value || ''}
            onChange={e => !readOnly && onChange(e.target.value)}
            disabled={readOnly}
            style={{
                width: '100%',
                padding: '0.5rem',
                border: readOnly ? '1px dashed transparent' : '1px solid hsl(var(--border))',
                borderRadius: '4px',
                fontSize: '0.95rem',
                backgroundColor: readOnly ? 'rgba(0,0,0,0.02)' : 'transparent',
                color: readOnly ? 'hsl(var(--foreground))' : 'inherit',
                appearance: readOnly ? 'none' : 'auto'
            }}
        >
            {options.map((opt: any) => <option key={opt.val} value={opt.val}>{opt.label}</option>)}
        </select>
    </div>
);

const Pill = ({ status }: { status: string }) => {
    let color = '#374151';
    let bg = '#f3f4f6';

    const good = ['vigente', 'activo', 'completo', 'aprobado'];
    const bad = ['vencido', 'rescindido', 'rechazado'];
    const warn = ['pendiente', 'sin_contrato'];

    if (good.includes(status)) { color = '#166534'; bg = '#dcfce7'; }
    else if (bad.includes(status)) { color = '#991b1b'; bg = '#fee2e2'; }
    else if (status === 'en_revision') { color = '#6b21a8'; bg = '#f3e8ff'; }
    else if (warn.includes(status)) { color = '#b45309'; bg = '#ffedd5'; }

    return (
        <span style={{
            padding: '0.25rem 0.75rem',
            borderRadius: '999px',
            backgroundColor: bg,
            color: color,
            fontSize: '0.75rem',
            textTransform: 'uppercase',
            fontWeight: 700,
            letterSpacing: '0.05em'
        }}>
            {status?.replace('_', ' ') || 'SIN DATOS'}
        </span>
    );
};

// --- INVITE WIDGET COMPONENT ---
// --- INVITE WIDGET COMPONENT ---
// --- INVITE WIDGET COMPONENT ---
const InviteStatusWidget = ({ socioId, socioEmail, mode = 'full' }: { socioId: string, socioEmail: string, mode?: 'inline' | 'full' }) => {
    const { session } = useAuth();
    const [status, setStatus] = useState<any>(null);
    const [loading, setLoading] = useState(false);
    const [sending, setSending] = useState(false);
    const [copying, setCopying] = useState(false);
    const [generatingRecovery, setGeneratingRecovery] = useState(false);
    const [recoveryCopied, setRecoveryCopied] = useState(false);

    const fetchStatus = async () => {
        setLoading(true);
        try {
            const res = await fetch(`/api/admin/socios/${socioId}/invite-status`);
            if (res.ok) {
                setStatus(await res.json());
            } else {
                let errorMsg = `HTTP ${res.status}`;
                try {
                    const errBody = await res.json();
                    errorMsg = errBody.error || errorMsg;
                } catch (e) { /* ignore */ }
                setStatus({ error: errorMsg });
            }
        } catch (e: any) {
            console.error('Widget Fetch Error:', e);
            setStatus({ error: e.message || 'Fetch Error' });
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        fetchStatus();
    }, [socioId]);

    const handleInvite = async () => {
        if (!confirm(`¿Enviar invitación a ${socioEmail}?`)) return;
        setSending(true);
        try {
            // Updated to use the new Generic Invite API
            // Updated to use StoreService which handles Auth Headers
            await StoreService.inviteSocio(socioId);

            alert('Invitación enviada.');
            fetchStatus();
        } catch (e: any) {
            alert('Error: ' + e.message);
        } finally {
            setSending(false);
        }
    };

    const handleCopyLink = () => {
        if (!status?.latestInvite?.token) {
            alert("No hay un token de invitación disponible. Intenta reenviar la invitación.");
            return;
        }
        const baseUrl = window.location.origin;
        const link = `${baseUrl}/activate?token=${status.latestInvite.token}`;
        
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(link).then(() => {
                setCopying(true);
                setTimeout(() => setCopying(false), 2000);
            }).catch(err => {
                console.error('Failed to copy:', err);
                prompt("No se pudo copiar automáticamente. Copiá el link de acá:", link);
            });
        } else {
            prompt("Copiá el link de activación:", link);
        }
    };

    const handleCopyRecoveryLink = async () => {
        if (!socioEmail) {
            alert('El socio no tiene email registrado.');
            return;
        }
        setGeneratingRecovery(true);
        try {
            const headers: Record<string, string> = { 'Content-Type': 'application/json' };
            if (session?.access_token) headers['Authorization'] = `Bearer ${session.access_token}`;
            const res = await fetch(`/api/admin/socios/${socioId}/recovery`, {
                method: 'POST',
                headers,
                credentials: 'include',
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data?.recoveryUrl) {
                throw new Error(data?.error || 'No se pudo generar el enlace de recuperación.');
            }
            if (navigator.clipboard && navigator.clipboard.writeText) {
                try {
                    await navigator.clipboard.writeText(data.recoveryUrl);
                    setRecoveryCopied(true);
                    setTimeout(() => setRecoveryCopied(false), 3000);
                } catch {
                    prompt('Copiá el enlace de recuperación (válido por un uso):', data.recoveryUrl);
                }
            } else {
                prompt('Copiá el enlace de recuperación (válido por un uso):', data.recoveryUrl);
            }
        } catch (e: any) {
            alert(e?.message || 'Error al generar enlace de recuperación.');
        } finally {
            setGeneratingRecovery(false);
        }
    };

    if (loading && !status) return <span style={{ fontSize: '0.8rem', color: 'gray' }}>Cargando estado...</span>;

    if (status?.error) {
        return (
            <div style={{ color: 'red', fontSize: '0.8rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <AlertTriangle size={14} /> <span>{status.error}</span>
                <button onClick={fetchStatus} style={{ marginLeft: '0.5rem', cursor: 'pointer', textDecoration: 'underline' }}>Reintentar</button>
            </div>
        );
    }

    if (!status) return <span style={{ fontSize: '0.8rem', color: 'gray' }}>Sin datos.</span>;

    // Logic
    const latest = status.latestInvite;
    const computed = latest?.computed_status; // sent, consumed, expired
    // If active -> socioActive is true
    const isActive = status.socioActive;
    const isExpired = !isActive && computed === 'expired';
    const isPending = !isActive && (computed === 'sent' || computed === 'created');
    const hasNoInvite = !isActive && !latest;
    const hasToken = !!latest?.token;

    // Label Logic
    let label = 'Desconocido';
    let badgeColor = 'gray'; // default
    let badgeBg = '#f3f4f6';

    if (isActive) {
        label = 'Activa';
        badgeColor = '#166534'; badgeBg = '#dcfce7';
    } else if (isExpired) {
        label = 'Expirada';
        badgeColor = '#991b1b'; badgeBg = '#fee2e2';
    } else if (computed === 'consumed') {
        label = 'Consumida';
        badgeColor = '#166534'; badgeBg = '#dcfce7';
    } else if (isPending) {
        label = computed === 'sent' ? 'Enviada' : 'Pendiente';
        badgeColor = '#b45309'; badgeBg = '#ffedd5';
    } else {
        label = 'Listo para invitar';
        badgeColor = '#2563eb'; badgeBg = '#eff6ff';
    }

    // Date Logic
    const relevantDate = latest ? (latest.sent_at || latest.created_at) : null;

    return (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
                    {isActive ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                            <span style={{ fontWeight: 600, color: '#166534' }}>Cuenta vinculada</span>
                            {status.passwordSet ? <span title="Password set">🔐</span> : <span title="No password">⚠️</span>}
                        </div>
                    ) : (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                            <span style={{
                                padding: '0.25rem 0.75rem',
                                borderRadius: '999px',
                                backgroundColor: badgeBg,
                                color: badgeColor,
                                fontSize: '0.75rem',
                                textTransform: 'uppercase',
                                fontWeight: 700,
                                letterSpacing: '0.05em'
                            }}>
                                {label}
                            </span>
                        </div>
                    )}
                </div>

                {/* Subtext: Date or Details */}
                <div style={{ fontSize: '0.8rem', color: 'hsl(var(--muted-foreground))' }}>
                    {isActive ? (
                        <span>UID: <code style={{ fontSize: '0.75rem', backgroundColor: 'rgba(0,0,0,0.05)', padding: '0.1rem 0.3rem', borderRadius: '3px' }}>{status.socioUserId?.substring(0, 8)}...</code></span>
                    ) : relevantDate ? (
                        <span>{isExpired ? 'Expiró el' : (computed === 'sent' ? 'Enviada el' : 'Creada el')} {formatTimestamp(relevantDate, { includeTime: true })}</span>
                    ) : (
                        <span>Cuenta de acceso pendiente de invitación o creación</span>
                    )}
                </div>
            </div>

            {/* Actions */}
            <div style={{ display: 'flex', gap: '0.5rem' }}>
                {isActive && mode === 'full' && socioEmail && (
                    <button
                        type="button"
                        onClick={handleCopyRecoveryLink}
                        disabled={generatingRecovery}
                        title="Generar enlace de recuperación de contraseña válido en cualquier navegador"
                        style={{
                            padding: '0.4rem 0.8rem',
                            backgroundColor: recoveryCopied ? '#dcfce7' : 'hsl(var(--secondary))',
                            color: recoveryCopied ? '#166534' : 'hsl(var(--secondary-foreground))',
                            border: '1px solid hsl(var(--border))',
                            borderRadius: 'var(--radius)',
                            fontSize: '0.8rem',
                            cursor: generatingRecovery ? 'wait' : 'pointer',
                            opacity: generatingRecovery ? 0.7 : 1,
                            display: 'flex',
                            alignItems: 'center',
                            gap: '0.4rem'
                        }}
                    >
                        {generatingRecovery
                            ? 'Generando...'
                            : recoveryCopied
                            ? 'Enlace de recuperación copiado'
                            : 'Copiar enlace de recuperación'}
                    </button>
                )}
                {!isActive && (
                    <>
                        <button
                            onClick={handleInvite}
                            disabled={sending}
                            style={{
                                padding: '0.4rem 0.8rem',
                                backgroundColor: 'hsl(var(--primary))',
                                color: 'hsl(var(--primary-foreground))',
                                borderRadius: 'var(--radius)',
                                border: 'none',
                                fontSize: '0.8rem',
                                cursor: 'pointer',
                                opacity: sending ? 0.7 : 1,
                                display: 'flex', alignItems: 'center', gap: '0.5rem'
                            }}
                        >
                            {sending ? 'Procesando...' : (hasNoInvite ? 'Enviar invitación' : 'Reenviar')}
                        </button>

                        {hasToken && (
                            <button
                                onClick={handleCopyLink}
                                title="Copiar link de activación"
                                style={{
                                    padding: '0.4rem 0.8rem',
                                    backgroundColor: isExpired ? 'hsl(var(--muted))' : 'hsl(var(--secondary))',
                                    color: 'hsl(var(--secondary-foreground))',
                                    border: '1px solid hsl(var(--border))',
                                    borderRadius: 'var(--radius)',
                                    fontSize: '0.8rem',
                                    cursor: 'pointer',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '0.4rem'
                                }}
                            >
                                <ExternalLink size={14} />
                                {copying ? 'Copiado!' : (isExpired ? 'Link Expirado (Copiar)' : 'Copiar Link')}
                            </button>
                        )}
                    </>
                )}
            </div>
        </div>
    );
};

// --- NEW COMPONENT: DocumentEditModal (Isolated State) ---
const DocumentEditModal = ({ socioId, docKey, docLabel, initialData, config, onClose, onSave, uploading }: any) => {
    // 1. Local State
    const [form, setForm] = useState<DocumentoSocio>(initialData || { verificacion_estado: 'pendiente' } as any);
    const [file, setFile] = useState<File | null>(null);
    const [isEditing, setIsEditing] = useState(true); // START IN EDIT MODE
    const [previewUrl, setPreviewUrl] = useState<string | null>(null);

    // Sync only on mount/key change
    useEffect(() => {
        if (initialData) {
            setForm(initialData);
        }
    }, [initialData]);

    // Handle preview url fetch/creation
    useEffect(() => {
        let active = true;
        if (file) {
            if (file.type.startsWith('image/')) {
                const objectUrl = URL.createObjectURL(file);
                setPreviewUrl(objectUrl);
                return () => URL.revokeObjectURL(objectUrl);
            } else {
                setPreviewUrl(null);
            }
        } else if (form.archivoPath) {
            const isImage = /\.(jpg|jpeg|png|gif|webp)$/i.test(form.archivoPath);
            if (isImage) {
                StorageService.createSignedUrl(form.archivoPath).then(url => {
                    if (active && url) {
                        setPreviewUrl(url);
                    }
                });
            } else {
                setPreviewUrl(null);
            }
        } else {
            setPreviewUrl(null);
        }
        return () => {
            active = false;
        };
    }, [file, form.archivoPath]);

    const handleSave = () => {
        if (docKey === 'reprocann' && form.verificacion_estado === 'aprobado') {
            if ((!file && !form.archivoPath) || !form.fechaEmision || !form.fechaVencimiento || form.fechaVencimiento < form.fechaEmision) {
                alert('Revisá el archivo y completá fechas válidas antes de aprobar.');
                return;
            }
            if (!window.confirm('¿Confirmás que revisaste el certificado y sus fechas? Se actualizará la ficha junto con la aprobación.')) return;
        }
        onSave(form, file);
    };

    const handleClose = () => {
        // Check dirty state
        const isDirty = JSON.stringify(form) !== JSON.stringify(initialData || { verificacion_estado: 'pendiente' }) || !!file;
        if (isEditing && isDirty) {
            if (window.confirm("Tenés cambios sin guardar. ¿Descartar?")) {
                onClose();
            }
        } else {
            onClose();
        }
    };

    const isPdf = file 
        ? file.type === 'application/pdf'
        : form.archivoPath?.toLowerCase().endsWith('.pdf');

    return (
        <div style={{
            position: 'fixed',
            top: 0, left: 0, right: 0, bottom: 0,
            backgroundColor: 'rgba(0,0,0,0.5)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 100
        }}>
            <div 
                className="bg-card w-full max-w-lg rounded-2xl border p-6 shadow-2xl mx-4 overflow-y-auto max-h-[90vh] animate-in zoom-in-95 duration-150"
                onClick={e => e.stopPropagation()}
            >
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '1.5rem' }}>
                    <h3 style={{ fontSize: '1.25rem', fontWeight: 700 }}>Gestionar Documento</h3>
                    <button onClick={handleClose} style={{ background: 'none', border: 'none', cursor: 'pointer' }}><X size={20} /></button>
                </div>

                <div style={{ marginBottom: '1.5rem', fontSize: '0.9rem', color: 'hsl(var(--muted-foreground))' }}>
                    {docLabel}
                </div>


                <DocumentHistory socioId={socioId} tipo={docKey} />

                {/* Verification Status */}
                <div style={{ padding: '1rem', backgroundColor: '#f8fafc', borderRadius: '0.5rem', marginBottom: '1.5rem', border: '1px solid #e2e8f0' }}>
                    <SelectGroup
                        label="Estado de Verificación (Admin)"
                        value={form.verificacion_estado}
                        onChange={(v: any) => setForm({ ...form, verificacion_estado: v })}
                        options={[
                            { val: 'pendiente', label: 'Pendiente' },
                            { val: 'aprobado', label: 'Aprobado' },
                            { val: 'rechazado', label: 'Rechazado' },
                        ]}
                        readOnly={!isEditing}
                    />
                    <InputGroup label="Observaciones de Verificación" value={form.verificacion_obs} onChange={(v: string) => setForm({ ...form, verificacion_obs: v })} placeholder="Ej: Falta firma, fecha ilegible..." readOnly={!isEditing} />
                </div>

                {/* Dates */}
                <div style={{ display: 'flex', gap: '1rem' }}>
                    {config.needsFecha && (
                        <InputGroup label="Fecha Emisión" type="date" value={form.fechaEmision} onChange={(v: string) => setForm({ ...form, fechaEmision: v })} readOnly={!isEditing} />
                    )}
                    {config.hasExpiration && (
                        <InputGroup label="Fecha Vencimiento" type="date" value={form.fechaVencimiento} onChange={(v: string) => setForm({ ...form, fechaVencimiento: v })} readOnly={!isEditing} />
                    )}
                </div>

                {/* Monto */}
                {config.needsMonto && (
                    <InputGroup label="Monto ($)" type="number" value={form.monto} onChange={(v: string) => setForm({ ...form, monto: parseFloat(v) })} readOnly={!isEditing} />
                )}

                {/* File Upload */}
                <div style={{ marginBottom: '1rem' }}>
                    <label style={{ display: 'block', marginBottom: '0.4rem', fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))', fontWeight: 500 }}>Archivo (PDF/Imagen)</label>

                    {isEditing && (
                        <div 
                            onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); }}
                            onDrop={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                const droppedFile = e.dataTransfer.files?.[0];
                                if (droppedFile) setFile(droppedFile);
                            }}
                            style={{
                                border: '2px dashed hsl(var(--border))',
                                borderRadius: 'var(--radius)',
                                padding: '1.5rem',
                                textAlign: 'center',
                                backgroundColor: 'hsl(var(--muted) / 0.1)',
                                cursor: 'pointer',
                                transition: 'all 0.2s ease',
                                display: 'flex',
                                flexDirection: 'column',
                                alignItems: 'center',
                                gap: '0.5rem'
                            }}
                            onClick={() => {
                                const input = document.createElement('input');
                                input.type = 'file';
                                input.accept = 'application/pdf,image/*';
                                input.onchange = (e: any) => setFile(e.target.files?.[0] || null);
                                input.click();
                            }}
                        >
                            <Upload size={24} style={{ color: 'hsl(var(--muted-foreground))' }} />
                            <div style={{ fontSize: '0.85rem' }}>
                                {file ? (
                                    <span style={{ fontWeight: 600, color: 'hsl(var(--primary))' }}>{file.name}</span>
                                ) : (
                                    <>
                                        <span style={{ fontWeight: 600 }}>Click para subir</span> o arrastrá un archivo
                                        <div style={{ fontSize: '0.75rem', opacity: 0.6, marginTop: '0.2rem' }}>PDF o Imágenes</div>
                                    </>
                                )}
                            </div>
                        </div>
                    )}

                    {form.archivoPath && !file && (
                        <p style={{ fontSize: '0.8rem', color: 'hsl(var(--primary))', marginTop: '0.3rem' }}>
                            {isEditing ? 'Documento actual cargado. Subir nuevo para reemplazar.' : 'Documento adjunto presente.'}
                        </p>
                    )}
                </div>

                {/* Document Previews (Responsive & Safe Area) */}
                {previewUrl && (
                    <div className="mb-4">
                        <label style={{ display: 'block', marginBottom: '0.4rem', fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))', fontWeight: 500 }}>Vista Previa</label>
                        <div className="border border-border rounded-xl overflow-hidden bg-muted/30 flex items-center justify-center p-2">
                            <img 
                                src={previewUrl} 
                                alt="Vista previa" 
                                className="object-contain max-h-60 w-full"
                            />
                        </div>
                    </div>
                )}

                {isPdf && (
                    <div className="mb-4 p-4 bg-muted/40 border rounded-xl flex flex-col items-center justify-center gap-2 text-center text-xs">
                        <FileText className="text-primary animate-pulse" size={32} />
                        <span className="font-bold text-foreground">Documento PDF Adjunto</span>
                        <button 
                            type="button"
                            onClick={async () => {
                                if (file) {
                                    window.open(URL.createObjectURL(file), '_blank');
                                } else if (form.archivoPath) {
                                    const url = await StorageService.createSignedUrl(form.archivoPath);
                                    if (url) window.open(url, '_blank');
                                }
                            }}
                            className="text-primary underline font-semibold flex items-center gap-1 mt-1 hover:text-primary/80 transition-colors"
                        >
                            Ver PDF en pestaña nueva <ExternalLink size={12} />
                        </button>
                    </div>
                )}

                {/* General Observaciones */}
                <InputGroup label="Notas Internas" value={form.observaciones} onChange={(v: string) => setForm({ ...form, observaciones: v })} multiline readOnly={!isEditing} />

                {/* Buttons */}
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '1rem', marginTop: '1.5rem' }}>
                    <button
                        onClick={handleClose}
                        style={{
                            padding: '0.75rem 1rem',
                            backgroundColor: 'transparent',
                            border: '1px solid hsl(var(--border))',
                            borderRadius: 'var(--radius)',
                            cursor: 'pointer'
                        }}
                    >
                        {isEditing ? 'Cancelar Edición' : 'Cerrar'}
                    </button>
                    {isEditing && (
                        <button
                            onClick={handleSave}
                            disabled={uploading}
                            style={{
                                padding: '0.75rem 1.5rem',
                                backgroundColor: 'hsl(var(--primary))',
                                color: 'hsl(var(--primary-foreground))',
                                border: 'none',
                                borderRadius: 'var(--radius)',
                                cursor: 'pointer',
                            }}>
                            {uploading ? 'Guardando...' : 'Guardar y Verificar'}
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
};

// --- COMPONENT: UpdateFromDocumentModal (Sprint UX-03C) ---
const UpdateFromDocumentModal = ({ socio, onClose, onUpdated }: { socio: Socio; onClose: () => void; onUpdated: () => void }) => {
    const [file, setFile] = useState<File | null>(null);
    const [docType, setDocType] = useState<string>('reprocann');
    const [isExtracting, setIsExtracting] = useState<boolean>(false);
    const [extraction, setExtraction] = useState<UnifiedDocumentExtraction | null>(null);
    const [identityCheck, setIdentityCheck] = useState<{ matches: boolean; blocked?: boolean; reason?: string; docDni?: string; socioDni?: string; warning?: string } | null>(null);
    const [selectedFields, setSelectedFields] = useState<Record<string, boolean>>({});
    const [verificacionEstado, setVerificacionEstado] = useState<'aprobado' | 'pendiente'>('aprobado');
    const [verificacionObs, setVerificacionObs] = useState<string>('');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const selected = e.target.files?.[0];
        if (!selected) return;
        setFile(selected);
        setError(null);
        setIsExtracting(true);

        try {
            const fd = new FormData();
            fd.append('file', selected);
            if (socio.dni) fd.append('socioDni', socio.dni);

            const res = await fetch('/api/admin/documents/extract', {
                method: 'POST',
                body: fd
            });
            if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(errData.error || 'Error al procesar extracción');
            }
            const data = await res.json();
            const ext: UnifiedDocumentExtraction = data.extraction;
            setExtraction(ext);
            const idCmp = compareIdentityWithTarget(
                { dni: ext.dni, nombre: ext.titular?.nombre, apellido: ext.titular?.apellido },
                { dni: socio.dni, nombre: socio.nombre, apellido: socio.apellido }
            );
            setIdentityCheck(data.identityCheck ? { ...data.identityCheck, blocked: idCmp.blocked, reason: idCmp.reason } : { matches: !idCmp.blocked, blocked: idCmp.blocked, reason: idCmp.reason, docDni: idCmp.docDni, socioDni: idCmp.targetDni });

            if (ext.documentType && ext.documentType !== 'desconocido') {
                setDocType(ext.documentType);
            }

            // Detect field diffs (solo si no hay bloqueo por identidad de otra persona)
            const diffs: Record<string, boolean> = {};
            if (!idCmp.blocked) {
                if (ext.numeroTramite && ext.numeroTramite !== socio.reprocann?.numeroTramite) diffs.numeroTramite = true;
                if (ext.documentType === 'reprocann' && ext.fechaEmision && ext.fechaEmision !== socio.reprocann?.fechaAlta) diffs.fechaAlta = true;
                if (ext.fechaVencimiento && ext.fechaVencimiento !== socio.reprocann?.fechaVencimiento) diffs.fechaVencimiento = true;
                if (ext.medico?.nombre && ext.medico?.nombre !== socio.medicoNombre) diffs.medicoNombre = true;
                if (ext.medico?.matricula && ext.medico?.matricula !== socio.medicoMatricula) diffs.medicoMatricula = true;
                if (ext.diagnostico && ext.diagnostico !== socio.diagnosticoPrincipal) diffs.diagnosticoPrincipal = true;
                if (ext.fechaNacimiento && ext.fechaNacimiento !== socio.fechaNacimiento) diffs.fechaNacimiento = true;
            }

            setSelectedFields(diffs);
        } catch (err: any) {
            setError(err.message || 'Error al procesar documento');
        } finally {
            setIsExtracting(false);
        }
    };

    const toggleField = (key: string) => {
        setSelectedFields(prev => ({ ...prev, [key]: !prev[key] }));
    };

    const handleApply = async () => {
        if (!file) return;
        const freshIdCheck = extraction
            ? compareIdentityWithTarget(
                { dni: extraction.dni, nombre: extraction.titular?.nombre, apellido: extraction.titular?.apellido },
                { dni: socio.dni, nombre: socio.nombre, apellido: socio.apellido }
            )
            : null;
        if (freshIdCheck?.blocked || (identityCheck && (identityCheck.blocked || !identityCheck.matches))) {
            setError(freshIdCheck?.reason || identityCheck?.reason || 'No se pueden aplicar cambios debido a una discrepancia de identidad.');
            return;
        }

        setSaving(true);
        setError(null);

        try {
            // 1. Prepare updates for socio
            const updates: Partial<Socio> = {};
            if (selectedFields.numeroTramite && extraction?.numeroTramite) {
                updates.reprocann = { ...(socio.reprocann || {}), numeroTramite: extraction.numeroTramite } as any;
            }
            if (selectedFields.fechaAlta && extraction?.fechaEmision && extraction.documentType === 'reprocann') {
                updates.reprocann = { ...(updates.reprocann || socio.reprocann || {}), fechaAlta: extraction.fechaEmision } as any;
            }
            if (selectedFields.fechaVencimiento && extraction?.fechaVencimiento) {
                updates.reprocann = { ...(updates.reprocann || socio.reprocann || {}), fechaVencimiento: extraction.fechaVencimiento } as any;
            }
            if (selectedFields.medicoNombre && extraction?.medico?.nombre) {
                updates.medicoNombre = extraction.medico.nombre;
            }
            if (selectedFields.medicoMatricula && extraction?.medico?.matricula) {
                updates.medicoMatricula = extraction.medico.matricula;
            }
            if (selectedFields.diagnosticoPrincipal && extraction?.diagnostico) {
                updates.diagnosticoPrincipal = extraction.diagnostico;
            }
            if (selectedFields.fechaNacimiento && extraction?.fechaNacimiento) {
                updates.fechaNacimiento = extraction.fechaNacimiento;
            }

            if (Object.keys(updates).length > 0) {
                await StoreService.updateSocio(socio.id, updates);
            }

            // 2. Upload document with versioning and immediate verification
            await StorageService.uploadSocioDocument({
                socioId: socio.id,
                docType,
                file,
                fechaEmision: extraction?.fechaEmision || socio.reprocann?.fechaAlta,
                fechaVencimiento: extraction?.fechaVencimiento || socio.reprocann?.fechaVencimiento,
                numeroTramite: extraction?.numeroTramite || socio.reprocann?.numeroTramite,
                verificacionEstado,
                verificacionObs
            });

            await onUpdated();
            onClose();
        } catch (e: any) {
            setError(e.message || 'Error al aplicar cambios');
        } finally {
            setSaving(false);
        }
    };

    const hasIdentityMismatch = Boolean(identityCheck && (identityCheck.blocked || identityCheck.matches === false));

    return (
        <div style={{
            position: 'fixed',
            top: 0, left: 0, right: 0, bottom: 0,
            backgroundColor: 'rgba(0,0,0,0.5)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 100
        }}>
            <div 
                className="bg-card w-full max-w-2xl rounded-2xl border p-6 shadow-2xl mx-4 overflow-y-auto max-h-[90vh] animate-in zoom-in-95 duration-150"
                onClick={e => e.stopPropagation()}
            >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                        <Sparkles size={22} style={{ color: 'hsl(var(--primary))' }} />
                        <div>
                            <h3 style={{ fontSize: '1.2rem', fontWeight: 700 }}>Actualizar datos desde documento</h3>
                            <p style={{ fontSize: '0.8rem', color: 'hsl(var(--muted-foreground))' }}>
                                Socio: <strong>{socio.nombre} {socio.apellido}</strong> (DNI: {socio.dni})
                            </p>
                        </div>
                    </div>
                    <button onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer' }}><X size={20} /></button>
                </div>

                {error && (
                    <div style={{
                        padding: '0.75rem 1rem',
                        marginBottom: '1rem',
                        borderRadius: 'var(--radius)',
                        backgroundColor: 'hsl(var(--destructive) / 0.1)',
                        color: 'hsl(var(--destructive))',
                        border: '1px solid hsl(var(--destructive) / 0.3)',
                        fontSize: '0.85rem'
                    }}>
                        {error}
                    </div>
                )}

                {/* Subida de archivo */}
                <div style={{
                    border: '2px dashed hsl(var(--border))',
                    borderRadius: 'var(--radius)',
                    padding: '1.5rem',
                    textAlign: 'center',
                    backgroundColor: 'hsl(var(--muted) / 0.2)',
                    marginBottom: '1.5rem'
                }}>
                    <input
                        type="file"
                        id="modalDocFile"
                        accept=".pdf,image/jpeg,image/png,image/webp"
                        onChange={handleFileChange}
                        style={{ display: 'none' }}
                    />
                    <label 
                        htmlFor="modalDocFile"
                        style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '0.5rem',
                            padding: '0.6rem 1.2rem',
                            backgroundColor: 'hsl(var(--primary))',
                            color: 'hsl(var(--primary-foreground))',
                            borderRadius: 'var(--radius)',
                            fontWeight: 600,
                            fontSize: '0.85rem',
                            cursor: 'pointer'
                        }}
                    >
                        <FileUp size={16} /> {file ? `Cambiar Archivo (${file.name})` : 'Seleccionar Documento (PDF/Imagen)'}
                    </label>

                    {isExtracting && (
                        <p style={{ marginTop: '0.8rem', fontSize: '0.85rem', color: 'hsl(var(--primary))', fontWeight: 500 }}>
                            Analizando documento y cotejando identidad...
                        </p>
                    )}
                </div>

                {/* Alerta de bloqueo por discrepancia de identidad */}
                {hasIdentityMismatch && (
                    <div style={{
                        padding: '1rem',
                        borderRadius: 'var(--radius)',
                        backgroundColor: 'hsl(var(--destructive) / 0.15)',
                        border: '1px solid hsl(var(--destructive))',
                        color: 'hsl(var(--destructive))',
                        marginBottom: '1.5rem'
                    }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 700, marginBottom: '0.3rem' }}>
                            <AlertCircle size={20} />
                            DISCREPANCIA CRÍTICA DE IDENTIDAD
                        </div>
                        <p style={{ fontSize: '0.85rem', lineHeight: 1.4 }}>
                            El DNI detectado en el documento (<strong>{identityCheck?.docDni}</strong>) no coincide con el DNI del socio actual (<strong>{socio.dni}</strong>).
                            Por seguridad, la aplicación automática de los cambios está <strong>bloqueada</strong> para evitar sobrescribir la ficha con datos de otra persona.
                        </p>
                    </div>
                )}

                {/* Tabla comparativa de cambios */}
                {extraction && !isExtracting && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', marginBottom: '1.5rem' }}>
                        <div style={{
                            fontSize: '0.75rem',
                            color: 'hsl(var(--muted-foreground))',
                            backgroundColor: 'hsl(var(--muted) / 0.3)',
                            padding: '0.5rem 0.75rem',
                            borderRadius: 'var(--radius)'
                        }}>
                            {extraction.sourceDescription} • Tipo detectado: <strong style={{ textTransform: 'capitalize' }}>{extraction.documentType}</strong>
                        </div>

                        <h4 style={{ fontSize: '0.9rem', fontWeight: 600 }}>Cotejo de datos y cambios propuestos:</h4>

                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem' }}>
                            <thead>
                                <tr style={{ borderBottom: '1px solid hsl(var(--border))', textAlign: 'left', color: 'hsl(var(--muted-foreground))' }}>
                                    <th style={{ padding: '0.5rem' }}>Aplicar</th>
                                    <th style={{ padding: '0.5rem' }}>Campo</th>
                                    <th style={{ padding: '0.5rem' }}>Valor Actual</th>
                                    <th style={{ padding: '0.5rem' }}>Nuevo Detectado</th>
                                </tr>
                            </thead>
                            <tbody>
                                {[
                                    { key: 'numeroTramite', label: 'N° Trámite REPROCANN', curr: socio.reprocann?.numeroTramite, next: extraction.numeroTramite },
                                    { key: 'fechaAlta', label: 'Fecha Emisión', curr: socio.reprocann?.fechaAlta ? formatCalendarDate(socio.reprocann.fechaAlta) : null, next: extraction.fechaEmision ? formatCalendarDate(extraction.fechaEmision) : null },
                                    { key: 'fechaVencimiento', label: 'Fecha Vencimiento', curr: socio.reprocann?.fechaVencimiento ? formatCalendarDate(socio.reprocann.fechaVencimiento) : null, next: extraction.fechaVencimiento ? formatCalendarDate(extraction.fechaVencimiento) : null },
                                    { key: 'medicoNombre', label: 'Médico Tratante', curr: socio.medicoNombre, next: extraction.medico?.nombre },
                                    { key: 'medicoMatricula', label: 'Matrícula Profesional', curr: socio.medicoMatricula, next: extraction.medico?.matricula },
                                    { key: 'diagnosticoPrincipal', label: 'Diagnóstico Clínico', curr: socio.diagnosticoPrincipal, next: extraction.diagnostico },
                                    { key: 'fechaNacimiento', label: 'Fecha Nacimiento', curr: socio.fechaNacimiento ? formatCalendarDate(socio.fechaNacimiento) : null, next: extraction.fechaNacimiento ? formatCalendarDate(extraction.fechaNacimiento) : null },
                                ].map(row => {
                                    const hasValue = !!row.next;
                                    const isDiff = row.next && row.next !== row.curr;
                                    return (
                                        <tr key={row.key} style={{
                                            borderBottom: '1px solid hsl(var(--border))',
                                            backgroundColor: isDiff ? 'hsl(var(--primary) / 0.04)' : 'transparent'
                                        }}>
                                            <td style={{ padding: '0.5rem' }}>
                                                <input
                                                    type="checkbox"
                                                    checked={!!selectedFields[row.key]}
                                                    disabled={hasIdentityMismatch || !hasValue}
                                                    onChange={() => toggleField(row.key)}
                                                    style={{ cursor: hasValue && !hasIdentityMismatch ? 'pointer' : 'not-allowed' }}
                                                />
                                            </td>
                                            <td style={{ padding: '0.5rem', fontWeight: 500 }}>{row.label}</td>
                                            <td style={{ padding: '0.5rem', color: 'hsl(var(--muted-foreground))' }}>{row.curr || '-'}</td>
                                            <td style={{ padding: '0.5rem', fontWeight: isDiff ? 600 : 400, color: isDiff ? 'hsl(var(--primary))' : 'inherit' }}>
                                                {row.next || <span style={{ opacity: 0.5 }}>No detectado</span>}
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>

                        {/* Opciones de verificación para la nueva versión documental */}
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem', marginTop: '0.5rem' }}>
                            <div>
                                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 500, marginBottom: '0.3rem' }}>
                                    Tipo Documental
                                </label>
                                <select
                                    value={docType}
                                    onChange={(e) => setDocType(e.target.value)}
                                    style={{
                                        width: '100%',
                                        padding: '0.5rem',
                                        borderRadius: 'var(--radius)',
                                        border: '1px solid hsl(var(--border))',
                                        backgroundColor: 'hsl(var(--background))',
                                        fontSize: '0.85rem'
                                    }}
                                >
                                    <option value="reprocann">Certificado REPROCANN</option>
                                    <option value="consentimiento">Consentimiento Médico</option>
                                    <option value="constancia_tramite">Constancia de Trámite</option>
                                    <option value="declaracion_jurada">Declaración Jurada</option>
                                    <option value="dni">DNI</option>
                                </select>
                            </div>

                            <div>
                                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 500, marginBottom: '0.3rem' }}>
                                    Estado de Verificación
                                </label>
                                <select
                                    value={verificacionEstado}
                                    onChange={(e) => setVerificacionEstado(e.target.value as any)}
                                    style={{
                                        width: '100%',
                                        padding: '0.5rem',
                                        borderRadius: 'var(--radius)',
                                        border: '1px solid hsl(var(--border))',
                                        backgroundColor: 'hsl(var(--background))',
                                        fontSize: '0.85rem'
                                    }}
                                >
                                    <option value="aprobado">Aprobar de inmediato</option>
                                    <option value="pendiente">Dejar pendiente de revisión</option>
                                </select>
                            </div>
                        </div>

                        <div>
                            <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 500, marginBottom: '0.3rem' }}>
                                Observaciones de la actualización
                            </label>
                            <input
                                type="text"
                                value={verificacionObs}
                                onChange={(e) => setVerificacionObs(e.target.value)}
                                placeholder="Ej: Renovación REPROCANN 2026-2029 con nuevo médico"
                                style={{
                                    width: '100%',
                                    padding: '0.5rem 0.8rem',
                                    borderRadius: 'var(--radius)',
                                    border: '1px solid hsl(var(--border))',
                                    backgroundColor: 'hsl(var(--background))',
                                    fontSize: '0.85rem'
                                }}
                            />
                        </div>
                    </div>
                )}

                {/* Acciones */}
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.75rem', marginTop: '1.5rem', borderTop: '1px solid hsl(var(--border))', paddingTop: '1rem' }}>
                    <button
                        onClick={onClose}
                        style={{
                            padding: '0.6rem 1rem',
                            border: '1px solid hsl(var(--border))',
                            borderRadius: 'var(--radius)',
                            background: 'none',
                            cursor: 'pointer',
                            fontSize: '0.85rem'
                        }}
                    >
                        Cancelar
                    </button>

                    <button
                        onClick={handleApply}
                        disabled={saving || !file || hasIdentityMismatch}
                        style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '0.4rem',
                            padding: '0.6rem 1.2rem',
                            backgroundColor: 'hsl(var(--primary))',
                            color: 'hsl(var(--primary-foreground))',
                            border: 'none',
                            borderRadius: 'var(--radius)',
                            fontWeight: 600,
                            fontSize: '0.85rem',
                            cursor: saving || !file || hasIdentityMismatch ? 'not-allowed' : 'pointer',
                            opacity: saving || !file || hasIdentityMismatch ? 0.6 : 1
                        }}
                    >
                        <Save size={16} />
                        {saving ? 'Aplicando y Guardando...' : 'Aplicar Cambios y Guardar Versión'}
                    </button>
                </div>
            </div>
        </div>
    );
};

export default function SocioDetailsPage() {
    const { user, session, loading: authLoading } = useAuth();
    const router = useRouter();
    const params = useParams();
    const id = params?.id as string;

    const searchParams = useSearchParams();
    const pathname = usePathname();

    const [socio, setSocio] = useState<Socio | null>(null);
    const [originalSocio, setOriginalSocio] = useState<Socio | null>(null); // Snapshot for revert
    const [editingSection, setEditingSection] = useState<string | null>(searchParams?.get('section') || null); // 'personal' | 'admin' | 'reprocann' | 'domicilio' | 'medico'

    const [orders, setOrders] = useState<Pedido[]>([]);
    const [pagos, setPagos] = useState<Pago[]>([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [dispensationSummary, setDispensationSummary] = useState<any>(null);

    const refreshDispensationSummary = useCallback(async (socioId: string) => {
        try {
            const { data: { session } } = await supabase.auth.getSession();
            const headers: Record<string, string> = {};
            if (session?.access_token) headers['Authorization'] = `Bearer ${session.access_token}`;
            const res = await fetch(`/api/socios/${socioId}/monthly-dispensation`, {
                headers,
                cache: 'no-store',
                credentials: 'include',
            });
            if (res.ok) {
                const json = await res.json();
                setDispensationSummary(json);
            }
        } catch (e) {
            console.warn('Error fetching monthly dispensation summary:', e);
        }
    }, []);

    useEffect(() => {
        if (id) refreshDispensationSummary(id);
    }, [id, refreshDispensationSummary]);

    // New Payment Form State
    const [showPagoForm, setShowPagoForm] = useState(searchParams?.get('pago') === 'true');
    const [newPago, setNewPago] = useState<Omit<Pago, 'id'>>({
        socioId: id,
        fecha: new Date().toISOString().split('T')[0],
        concepto: 'Cuota Mensual',
        monto: 5000,
        medioDePago: 'Transferencia'
    });
    const [registeringPago, setRegisteringPago] = useState(false);

    const [compliance, setCompliance] = useState<any>(null);
    const [editingDocKey, setEditingDocKey] = useState<keyof DocumentacionSocio | null>(searchParams?.get('doc') as any || null);
    const [uploading, setUploading] = useState(false);
    const [showDocUpdateModal, setShowDocUpdateModal] = useState(false);

    const refreshSocioData = async () => {
        if (!id) return;
        try {
            const [socioData, docsData, complianceData] = await Promise.all([
                StoreService.getSocioById(id),
                StoreService.getDocumentosBySocio(id),
                fetch(`/api/socios/${id}/compliance`).then(res => res.ok ? res.json() : null)
            ]);

            if (socioData) {
                const mappedDocs: Record<string, DocumentoSocio> = {};
                const normalizeTipo = (tipo: string) => {
                    if (!tipo) return 'otro';
                    const t = tipo.toLowerCase().replace(/[\s_]+/g, '');
                    if (t.includes('declaracion') || t.includes('jurada')) return 'declaracionJurada';
                    if (t.includes('consentimiento')) return 'consentimiento';
                    if (t.includes('reprocann')) return 'reprocann';
                    if (t === 'contratoautocultivo') return 'contrato_autocultivo';
                    if (t === 'contratomadre') return 'contrato_madre';
                    if (t === 'contrato') return 'contrato';
                    return tipo;
                };

                docsData.forEach(d => {
                    const normalized = normalizeTipo(d.tipo);
                    mappedDocs[normalized] = {
                        estado: d.estado as EstadoDocumento,
                        archivoPath: d.archivo_path || undefined,
                        fechaEmision: d.fecha_emision ? d.fecha_emision.slice(0, 10) : undefined,
                        fechaVencimiento: d.fecha_vencimiento ? d.fecha_vencimiento.slice(0, 10) : undefined,
                        monto: d.monto || undefined,
                        observaciones: d.observaciones || undefined,
                        verificacion_estado: d.verificacion_estado || 'pendiente',
                        verificacion_obs: d.verificacion_obs || undefined,
                        verificado_at: d.verificado_at || undefined,
                        verificado_por: d.verificado_por || undefined
                    };
                });

                const initialized = {
                    ...socioData,
                    reprocann: socioData.reprocann || { estado: 'pendiente' },
                    documentacion: {
                        ...socioData.documentacion,
                        ...mappedDocs
                    }
                };
                setSocio(initialized);
                setOriginalSocio(JSON.parse(JSON.stringify(initialized)));
                setCompliance(complianceData);
            }
        } catch (e) {
            console.error("Error al refrescar datos del socio:", e);
        }
    };

    // Helper to update URL params
    const updateUrl = (params: Record<string, string | null>) => {
        const current = new URLSearchParams(Array.from(searchParams?.entries() || []));
        Object.entries(params).forEach(([key, value]) => {
            if (value === null) current.delete(key);
            else current.set(key, value);
        });
        const query = current.toString();
        router.push(`${pathname}${query ? `?${query}` : ''}`, { scroll: false });
    };

    const prevUrlParamsRef = useRef<{ doc: string | null; section: string | null; pago: boolean }>({
        doc: searchParams?.get('doc') || null,
        section: searchParams?.get('section') || null,
        pago: searchParams?.get('pago') === 'true',
    });

    // Effect to sync URL -> Local State only when URL params actually change (prevents modal reopening on async router.push)
    useEffect(() => {
        const doc = searchParams?.get('doc') || null;
        const section = searchParams?.get('section') || null;
        const pago = searchParams?.get('pago') === 'true';

        if (doc !== prevUrlParamsRef.current.doc) {
            prevUrlParamsRef.current.doc = doc;
            setEditingDocKey(doc as any);
        }
        if (section !== prevUrlParamsRef.current.section) {
            prevUrlParamsRef.current.section = section;
            setEditingSection(section);
        }
        if (pago !== prevUrlParamsRef.current.pago) {
            prevUrlParamsRef.current.pago = pago;
            setShowPagoForm(pago);
        }
    }, [searchParams]);



    const [docDefinitions, setDocDefinitions] = useState<{ key: string, label: string }[]>([
        { key: 'declaracionJurada', label: 'Declaración Jurada' },
        { key: 'consentimiento', label: 'Consentimiento Informado' },
        { key: 'reprocann', label: 'Certificado de Reprocann' },
    ]);

    // Update docDefinitions when socio changes to include non-standard documents
    useEffect(() => {
        if (!socio?.documentacion) return;
        
        const standardKeys = ['declaracionJurada', 'consentimiento', 'reprocann', 'contrato'];
        const existingDocs = Object.keys(socio.documentacion);
        
        const extraDocs = existingDocs
          .filter(k => !standardKeys.includes(k) && socio.documentacion?.[k])
          .map(k => ({ key: k, label: k.charAt(0).toUpperCase() + k.slice(1).replace(/_/g, ' ') }));

        setDocDefinitions(prev => {
          const base = [
            { key: 'declaracionJurada', label: 'Declaración Jurada' },
            { key: 'consentimiento', label: 'Consentimiento Informado' },
            { key: 'reprocann', label: 'Certificado de Reprocann' },
            { key: 'contrato', label: 'Contrato' },
          ];
          // Merge avoiding duplicates
          const seen = new Set(base.map(b => b.key));
          const filteredExtra = extraDocs.filter(e => !seen.has(e.key));
          return [...base, ...filteredExtra];
        });
    }, [socio?.documentacion]);

    const currentDocConfig = editingDocKey ? (DOC_CONFIG[editingDocKey] || { needsFecha: true, needsMonto: false, hasExpiration: true }) : null;

    useEffect(() => {
        if (!authLoading) {
            if (!user || (user.rol !== 'admin' && user.rol !== 'staff')) {
                router.push('/');
                return;
            }

            Promise.all([
                StoreService.getSocioById(id),
                StoreService.getPedidosBySocio(id),
                StoreService.getPagosBySocio(id),
                StoreService.getDocumentosBySocio(id),
                fetch(`/api/socios/${id}/compliance`).then(res => res.ok ? res.json() : null)
            ]).then(([socioData, ordersData, pagosData, docsData, complianceData]) => {
                if (socioData) {
                    // Map docs from array to Record
                    const mappedDocs: Record<string, DocumentoSocio> = {};
                    
                    const normalizeTipo = (tipo: string) => {
                        if (!tipo) return 'otro';
                        const t = tipo.toLowerCase().replace(/[\\s_]+/g, '');
                        if (t.includes('declaracion') || t.includes('jurada')) return 'declaracionJurada';
                        if (t.includes('consentimiento')) return 'consentimiento';
                        if (t.includes('reprocann')) return 'reprocann';
                        if (t === 'contratoautocultivo') return 'contrato_autocultivo';
                        if (t === 'contratomadre') return 'contrato_madre';
                        if (t === 'contrato') return 'contrato';
                        return tipo;
                    };

                    docsData.forEach(d => {
                      const normalized = normalizeTipo(d.tipo);
                      const existing = mappedDocs[normalized];
                      
                      if (existing) {
                          if (existing.verificacion_estado === 'aprobado' && d.verificacion_estado !== 'aprobado') {
                              return; // keep existing
                          }
                          if (existing.archivoPath && !d.archivo_path) {
                              return; // keep existing
                          }
                      }

                      mappedDocs[normalized] = {
                        estado: d.estado as EstadoDocumento,
                        archivoPath: d.archivo_path || undefined,
                        fechaEmision: d.fecha_emision ? d.fecha_emision.slice(0, 10) : undefined,
                        fechaVencimiento: d.fecha_vencimiento ? d.fecha_vencimiento.slice(0, 10) : undefined,
                        monto: d.monto || undefined,
                        observaciones: d.observaciones || undefined,
                        verificacion_estado: d.verificacion_estado || 'pendiente',
                        verificacion_obs: d.verificacion_obs || undefined,
                        verificado_at: d.verificado_at || undefined,
                        verificado_por: d.verificado_por || undefined
                      };
                    });

                    // Initialize nested objects
                    const initializedSocio = {
                        ...socioData,
                        reprocann: socioData.reprocann || { estado: 'pendiente' },
                        documentacion: {
                            ...socioData.documentacion,
                            ...mappedDocs
                        }
                    };
                    setSocio(initializedSocio);
                    setOriginalSocio(JSON.parse(JSON.stringify(initializedSocio))); // Deep copy for snapshot
                    setOrders(ordersData.sort((a, b) => new Date(b.fechaCreacion).getTime() - new Date(a.fechaCreacion).getTime()));
                    setPagos(pagosData);
                    setCompliance(complianceData);
                }
                setLoading(false);
            });
        }
    }, [user, authLoading, router, id]);

    const handleCancelEdit = () => {
        if (!originalSocio || !editingSection) return;

        // Dirty check before cancel? (Optional, but user requested 'Cancelar revierte todo')
        // For simplicity, we just revert immediately on Cancel.

        setSocio(JSON.parse(JSON.stringify(originalSocio))); // Revert to original
        setEditingSection(null);
        updateUrl({ section: null });
    };

    const handleSaveSection = async () => {
        if (!socio || !editingSection) return;
        setSaving(true);
        try {
            const sectionUpdates: Partial<Socio> & { expected_updated_at?: string } = {
                expected_updated_at: (originalSocio as any)?.updated_at
            };

            if (editingSection === 'personal') {
                sectionUpdates.nombre = socio.nombre;
                sectionUpdates.apellido = socio.apellido;
                sectionUpdates.dni = socio.dni;
                sectionUpdates.telefono = socio.telefono;
                sectionUpdates.email = socio.email;
                sectionUpdates.fechaNacimiento = socio.fechaNacimiento;
            } else if (editingSection === 'medico') {
                sectionUpdates.medicoNombre = socio.medicoNombre;
                sectionUpdates.medicoMatricula = socio.medicoMatricula;
                sectionUpdates.diagnosticoPrincipal = socio.diagnosticoPrincipal;
            } else if (editingSection === 'domicilio') {
                sectionUpdates.direccion = socio.direccion;
                sectionUpdates.localidad = socio.localidad;
            } else if (editingSection === 'admin') {
                sectionUpdates.ordenLibro = socio.ordenLibro;
                sectionUpdates.actaNumero = socio.actaNumero;
                sectionUpdates.fechaIngresoOng = socio.fechaIngresoOng;
                if (user?.rol === 'admin') sectionUpdates.rol = socio.rol;
                sectionUpdates.status = socio.status;
                sectionUpdates.bloqueado = Boolean(socio.bloqueado);
                sectionUpdates.motivo_bloqueo = socio.bloqueado ? (socio.motivo_bloqueo || '') : null as any;
                sectionUpdates.envios_habilitados = Boolean(socio.envios_habilitados);
            } else if (editingSection === 'reprocann') {
                sectionUpdates.reprocann = {
                    numeroTramite: socio.reprocann?.numeroTramite,
                    fechaAlta: socio.reprocann?.fechaAlta,
                    fechaVencimiento: socio.reprocann?.fechaVencimiento,
                    estado: socio.reprocann?.estado,
                };
            } else if (editingSection === 'dispensacion') {
                const mode = ((socio as any).limite_mensual_modo || ((socio as any).limite_mensual_gramos ? 'individual' : 'general')) as 'general' | 'individual';
                (sectionUpdates as any).limite_mensual_modo = mode;
                if (mode === 'general') {
                    (sectionUpdates as any).limite_mensual_gramos = null;
                } else {
                    const parsed = Number((socio as any).limite_mensual_gramos);
                    if (!Number.isFinite(parsed) || parsed <= 0) {
                        alert('La cantidad mensual autorizada debe ser mayor a 0 gramos.');
                        setSaving(false);
                        return;
                    }
                    (sectionUpdates as any).limite_mensual_gramos = parsed;
                }
                (sectionUpdates as any).limite_mensual_motivo = (socio as any).limite_mensual_motivo ?? '';
            }

            const saved = await StoreService.updateSocio(socio.id, sectionUpdates);
            const nextSocio = saved ? { ...socio, ...saved, documentacion: socio.documentacion } : socio;
            setSocio(nextSocio);
            setOriginalSocio(JSON.parse(JSON.stringify(nextSocio))); // Sync snapshot with persisted server response
            if (editingSection === 'dispensacion') {
                await refreshDispensationSummary(socio.id);
            }
            setEditingSection(null);
            updateUrl({ section: null });
            alert('Cambios guardados correctamente');
        } catch (error: any) {
            console.error(error);
            alert(error?.message || 'Error al guardar');
        } finally {
            setSaving(false);
        }
    };

    // --- Section Action Buttons Helper ---
    const SectionEditActions = ({ sectionKey }: { sectionKey: string }) => {
        const isEditingThis = editingSection === sectionKey;
        const isEditingOther = editingSection !== null && editingSection !== sectionKey;

        if (!isEditingThis) {
            return (
                <button
                    onClick={() => {
                        setEditingSection(sectionKey);
                        updateUrl({ section: sectionKey });
                    }}
                    disabled={isEditingOther}
                    style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '0.4rem',
                        fontSize: '0.85rem',
                        color: isEditingOther ? 'hsl(var(--muted-foreground))' : 'hsl(var(--foreground))',
                        backgroundColor: isEditingOther ? 'transparent' : 'hsl(var(--secondary))',
                        border: isEditingOther ? 'none' : '1px solid hsl(var(--border))',
                        padding: '0.35rem 0.8rem',
                        borderRadius: 'var(--radius)',
                        cursor: isEditingOther ? 'not-allowed' : 'pointer',
                        fontWeight: 500,
                        transition: 'all 0.2s',
                        opacity: isEditingOther ? 0.5 : 1
                    }}>
                    <Edit size={14} /> Editar
                </button>
            );
        }

        return (
            <div style={{ display: 'flex', gap: '0.5rem' }}>
                <button
                    onClick={handleCancelEdit}
                    style={{ fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))', background: 'none', border: 'none', cursor: 'pointer', fontWeight: 500, padding: '0.35rem 0.8rem' }}>
                    Cancelar
                </button>
                <button
                    onClick={handleSaveSection}
                    disabled={saving}
                    style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '0.4rem',
                        fontSize: '0.85rem',
                        color: 'hsl(var(--primary-foreground))',
                        backgroundColor: 'hsl(var(--primary))',
                        border: 'none',
                        borderRadius: 'var(--radius)',
                        padding: '0.35rem 0.8rem',
                        fontWeight: 600,
                        cursor: 'pointer'
                    }}>
                    <Save size={14} />
                    {saving ? 'Guardando...' : 'Guardar'}
                </button>
            </div>
        );
    }

    const handleEditDoc = (key: keyof DocumentacionSocio, doc: DocumentoSocio | undefined) => {
        setEditingDocKey(key);
        updateUrl({ doc: key as string });
        // Note: No need to set docForm here anymore, the modal will initialize with `socio.documentacion[key]`
    };

    const handleSaveDoc = async (formData: DocumentoSocio, file: File | null) => {
        if (!socio || !editingDocKey) return;

        const docKeyToTipo: Record<string, string> = {
            'declaracionJurada': 'declaracion_jurada',
            'declaracion_jurada': 'declaracion_jurada',
            'consentimiento': 'consentimiento',
            'reprocann': 'reprocann',
            'contrato_autocultivo': 'contrato_autocultivo',
            'contrato_madre': 'contrato_madre',
            'contrato': 'contrato'
        };

        const tipo = docKeyToTipo[editingDocKey] || editingDocKey;

        setUploading(true);
        try {
            let newPath = formData.archivoPath;

            if (file) {
                const uploadResult = await StorageService.uploadSocioDocument({
                    socioId: socio.id,
                    file: file,
                    docType: String(tipo),
                    storageOnly: true
                });
                newPath = uploadResult.path;
            }

            const newDocData: DocumentoSocio = {
                ...formData,
                archivoPath: newPath
            };

            // 2. Save to Store (DB Persistence via authenticated BFF)
            await StoreService.upsertDocumentoSocio(
             socio.id,
             tipo as TipoDocumento,
             {
               verificacion_estado: formData.verificacion_estado as EstadoVerificacion,
               verificacion_obs: formData.verificacion_obs,
               archivo_path: newPath,
               fecha_emision: formData.fechaEmision || undefined,
               fecha_vencimiento: formData.fechaVencimiento || undefined,
               monto: formData.monto,
               observaciones: formData.observaciones,
               uploaded_by: 'admin',
               numero_tramite: (tipo === 'reprocann' && socio.reprocann?.numeroTramite) ? socio.reprocann.numeroTramite : undefined
             }
            );

            setEditingDocKey(null);
            prevUrlParamsRef.current.doc = null;
            updateUrl({ doc: null });

            await refreshSocioData();

        } catch (e: any) {
            console.error(e);
            alert("Error al guardar documento: " + (e.message || e));
        } finally {
            setUploading(false);
        }
    };

    const handleViewPdf = async (path: string) => {
        if (!path) return;
        const url = await StorageService.createSignedUrl(path);
        if (url) {
            window.open(url, '_blank');
        } else {
            alert('No se pudo generar el enlace seguro.');
        }
    };

    const handleRegisterPago = async () => {
        if (!user || (user.rol !== 'admin' && user.rol !== 'staff')) {
            alert('No tenés permisos para registrar aportes.');
            return;
        }
        const actorAuthUserId = session?.user?.id || user.auth_user_id;
        if (!actorAuthUserId) {
            alert('No se pudo verificar la identidad autenticada del operador.');
            return;
        }
        setRegisteringPago(true);
        try {
            const result = await StoreService.createPago(newPago, actorAuthUserId);
            setPagos([result, ...pagos]);
            setShowPagoForm(false);
            updateUrl({ pago: null });
            alert('Pago registrado con éxito');
            // Reset form
            setNewPago({
                socioId: id,
                fecha: new Date().toISOString().split('T')[0],
                concepto: 'Cuota Mensual',
                monto: 5000,
                medioDePago: 'Transferencia'
            });
        } catch (e: any) {
            alert('Error al registrar pago: ' + e.message);
        } finally {
            setRegisteringPago(false);
        }
    };

    if (loading || authLoading) return <div style={{ padding: '2rem' }}>Cargando ficha...</div>;
    if (!socio) return <div style={{ padding: '2rem' }}>Socio no encontrado.</div>;

    return (
        <div className="w-full max-w-5xl mx-auto px-4 pb-16 overflow-x-hidden">

            {/* Header Sticky Bar */}
            <div style={{
                position: 'sticky',
                top: 0,
                zIndex: 10,
                backgroundColor: 'hsl(var(--background))',
                padding: '1rem 0',
                borderBottom: '1px solid hsl(var(--border))',
                marginBottom: '2rem',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center'
            }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
                    <button onClick={() => router.back()} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: '36px', height: '36px', borderRadius: '50%', border: '1px solid hsl(var(--border))', background: 'hsl(var(--card))', cursor: 'pointer' }}>
                        <ArrowLeft size={18} />
                    </button>
                    <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                            <h1 style={{ fontSize: '1.5rem', fontWeight: 700, lineHeight: 1, margin: 0 }}>{socio.apellido}, {socio.nombre}</h1>
                            {/* Badges de Estado Institucional, Bloqueo Preventivo y Cumplimiento Documental */}
                            <span style={{
                                fontSize: '0.75rem',
                                padding: '0.2rem 0.5rem',
                                borderRadius: '999px',
                                fontWeight: 600,
                                backgroundColor: socio.status === 'suspended' ? '#fee2e2' : (socio.status === 'active' ? '#dcfce7' : '#e0f2fe'),
                                color: socio.status === 'suspended' ? '#991b1b' : (socio.status === 'active' ? '#166534' : '#0369a1')
                            }}>
                                {socio.status === 'suspended'
                                    ? 'Socio Suspendido'
                                    : (socio.status === 'active'
                                        ? (socio.actaNumero ? `Socio Activo (Acta N° ${socio.actaNumero})` : 'Socio Activo')
                                        : 'Alta Administrativa (Borrador)')
                                }
                            </span>

                            <span style={{
                                fontSize: '0.75rem',
                                padding: '0.2rem 0.5rem',
                                borderRadius: '999px',
                                fontWeight: 600,
                                backgroundColor: socio.bloqueado ? '#fee2e2' : '#f0fdf4',
                                color: socio.bloqueado ? '#991b1b' : '#166534',
                                border: socio.bloqueado ? '1px solid #fca5a5' : '1px solid #86efac'
                            }}>
                                {socio.bloqueado ? 'Bloqueo Preventivo Activo' : 'Sin Bloqueo Preventivo'}
                            </span>

                            {(() => {
                                const reproDoc = socio.documentacion?.reprocann;
                                const reproDays = reproDoc?.fechaVencimiento ? calculateDaysRemaining(reproDoc.fechaVencimiento) : null;
                                const isReproVencido = reproDays !== null && reproDays <= 0;
                                const isReproApproved = reproDoc?.verificacion_estado === 'aprobado';
                                const isComplianceComplete = compliance?.completo === true;

                                let docText = 'Documentación Completa';
                                let docBg = '#f0fdf4';
                                let docColor = '#166534';
                                let docBorder = '#86efac';

                                if (socio.status === 'draft') {
                                    docText = 'Alta preliminar (Pendiente admisión)';
                                    docBg = '#e0f2fe';
                                    docColor = '#0369a1';
                                    docBorder = '#7dd3fc';
                                } else if (isReproVencido) {
                                    docText = 'REPROCANN Vencido';
                                    docBg = '#fee2e2';
                                    docColor = '#991b1b';
                                    docBorder = '#fca5a5';
                                } else if (reproDoc && !isReproApproved) {
                                    docText = 'REPROCANN en Revisión';
                                    docBg = '#fef3c7';
                                    docColor = '#92400e';
                                    docBorder = '#fcd34d';
                                } else if (compliance && !isComplianceComplete) {
                                    docText = `Documentación Incompleta (${compliance.faltantes?.length || 0} pendientes)`;
                                    docBg = '#fef3c7';
                                    docColor = '#92400e';
                                    docBorder = '#fcd34d';
                                }

                                return (
                                    <span style={{
                                        fontSize: '0.75rem',
                                        padding: '0.2rem 0.5rem',
                                        borderRadius: '999px',
                                        fontWeight: 600,
                                        backgroundColor: docBg,
                                        color: docColor,
                                        border: `1px solid ${docBorder}`
                                    }}>
                                        {docText}
                                    </span>
                                );
                            })()}
                        </div>
                        <div style={{ fontSize: '0.9rem', color: 'hsl(var(--muted-foreground))', marginTop: '0.35rem', display: 'flex', gap: '1rem', alignItems: 'center', flexWrap: 'wrap' }}>
                            <span>DNI {socio.dni}</span>
                            {socio.actaNumero && (
                                <span>• Admisión CD: Acta N° {socio.actaNumero}{socio.ordenLibro ? ` (Libro N° ${socio.ordenLibro})` : ''}</span>
                            )}
                        </div>
                    </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>

                    {user?.rol === 'admin' && (
                        <button
                            onClick={async () => {
                                if (!confirm("PELIGRO: ¿Estás seguro de ELIMINAR este socio definitivamente? Se borrará su usuario y datos. Esta acción no se puede deshacer.")) return;

                                const promptEmail = prompt("Para confirmar, escribí el EMAIL del socio a eliminar:");
                                if (promptEmail !== socio.email) {
                                    alert("Email incorrecto. Cancelando.");
                                    return;
                                }

                                try {
                                    const { data: { session } } = await import('@/services/supabaseClient').then(m => m.supabase!.auth.getSession());
                                    if (!session) throw new Error("No session");

                                    const res = await fetch(`/api/admin/socios/${socio.id}`, {
                                        method: 'DELETE',
                                        headers: {
                                            'Authorization': `Bearer ${session.access_token}`
                                        }
                                    });

                                    if (res.ok) {
                                        alert("Socio eliminado correctamente.");
                                        router.replace('/admin/socios');
                                    } else {
                                        const err = await res.json();
                                        throw new Error(err.error || "Error desconocido");
                                    }
                                } catch (e: any) {
                                    alert("Error al eliminar: " + e.message);
                                }
                            }}
                            style={{
                                backgroundColor: '#fee2e2',
                                color: '#991b1b',
                                border: '1px solid #f87171',
                                padding: '0.4rem 0.8rem',
                                borderRadius: 'var(--radius)',
                                fontSize: '0.85rem',
                                cursor: 'pointer',
                                fontWeight: 600
                            }}
                        >
                            Eliminar Socio
                        </button>
                    )}

                    <button
                        onClick={() => setShowDocUpdateModal(true)}
                        style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '0.4rem',
                            backgroundColor: 'hsl(var(--primary))',
                            color: 'hsl(var(--primary-foreground))',
                            border: 'none',
                            padding: '0.4rem 0.9rem',
                            borderRadius: 'var(--radius)',
                            fontSize: '0.85rem',
                            cursor: 'pointer',
                            fontWeight: 600
                        }}
                    >
                        <Sparkles size={15} /> Actualizar datos desde documento
                    </button>

                    <div style={{ fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))' }}>
                        {editingSection ? 'Modo Edición Activo' : 'Modo Lectura'}
                    </div>
                </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 w-full max-w-full overflow-x-hidden">

                {/* Left Column (Main Info) */}
                <div className="col-span-1 lg:col-span-8 flex flex-col gap-6">

                    <Section title="Cuenta de Usuario">
                        <InviteStatusWidget socioId={socio.id} socioEmail={socio.email} mode="full" />
                    </Section>


                    {/* SECCION B: Datos Personales */}
                    <Section title="Datos Personales" actions={<SectionEditActions sectionKey="personal" />}>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <InputGroup label="Nombre" value={socio.nombre} onChange={(v: string) => setSocio({ ...socio, nombre: v })} readOnly={editingSection !== 'personal'} />
                            <InputGroup label="Apellido" value={socio.apellido} onChange={(v: string) => setSocio({ ...socio, apellido: v })} readOnly={editingSection !== 'personal'} />
                            <InputGroup label="DNI" value={socio.dni} onChange={(v: string) => setSocio({ ...socio, dni: v })} readOnly={editingSection !== 'personal'} />
                            <InputGroup label="Fecha Nacimiento" type="date" value={socio.fechaNacimiento} onChange={(v: string) => setSocio({ ...socio, fechaNacimiento: v })} readOnly={editingSection !== 'personal'} />
                            <InputGroup label="Teléfono" value={socio.telefono} onChange={(v: string) => setSocio({ ...socio, telefono: v })} readOnly={editingSection !== 'personal'} />
                            <InputGroup label="Email" value={socio.email} onChange={(v: string) => setSocio({ ...socio, email: v })} readOnly={editingSection !== 'personal'} />
                        </div>
                    </Section>

                    {/* SECCION Docs: Documentación */}

                    {/* NEW Compliance Section */}
                    {compliance && (
                        <div style={{
                            backgroundColor: 'hsl(var(--card))',
                            borderRadius: 'var(--radius)',
                            border: '1px solid hsl(var(--border))',
                            marginBottom: '1.5rem',
                            padding: '1rem 1.5rem',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '1rem'
                        }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                <h3 style={{ fontSize: '1.1rem', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                    <FileText size={18} /> Compliance Status
                                </h3>
                                <div>
                                    {compliance.completo ? (
                                        <span style={{ backgroundColor: '#dcfce7', color: '#166534', padding: '0.3rem 0.8rem', borderRadius: '99px', fontSize: '0.8rem', fontWeight: 700 }}>
                                            COMPLETO
                                        </span>
                                    ) : (
                                        <span style={{ backgroundColor: '#ffedd5', color: '#b45309', padding: '0.3rem 0.8rem', borderRadius: '99px', fontSize: '0.8rem', fontWeight: 700 }}>
                                            INCOMPLETO ({compliance.faltantes.length})
                                        </span>
                                    )}
                                </div>
                            </div>

                            <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: '0.6rem' }}>
                                {compliance.documentos_requeridos.map((req: string) => {
                                    const item = compliance.detalle?.[req];
                                    const estado = item?.estado || (compliance.documentos_aprobados?.includes(req) ? 'aprobado' : (compliance.documentos_presentes?.includes(req) ? 'presentado_pendiente' : 'no_presentado'));

                                    let icon = <X size={16} color="#ef4444" />;
                                    let badgeText = 'No presentado';
                                    let badgeStyle: React.CSSProperties = { color: 'hsl(var(--muted-foreground))', backgroundColor: 'hsl(var(--muted))', fontSize: '0.75rem', fontWeight: 500, padding: '0.15rem 0.5rem', borderRadius: '4px' };

                                    if (estado === 'aprobado') {
                                        icon = <CheckCircle size={16} color="#16a34a" />;
                                        badgeText = 'Aprobado';
                                        badgeStyle = { color: '#166534', backgroundColor: '#dcfce7', fontSize: '0.75rem', fontWeight: 600, padding: '0.15rem 0.5rem', borderRadius: '4px' };
                                    } else if (estado === 'presentado_pendiente' || estado === 'en_revision') {
                                        icon = <Clock size={16} color="#d97706" />;
                                        badgeText = estado === 'en_revision' ? 'En revisión' : 'Pendiente de verificación';
                                        badgeStyle = { color: '#92400e', backgroundColor: '#fef3c7', fontSize: '0.75rem', fontWeight: 600, padding: '0.15rem 0.5rem', borderRadius: '4px' };
                                    } else if (estado === 'vencido') {
                                        icon = <AlertCircle size={16} color="#dc2626" />;
                                        badgeText = 'Vencido';
                                        badgeStyle = { color: '#991b1b', backgroundColor: '#fee2e2', fontSize: '0.75rem', fontWeight: 600, padding: '0.15rem 0.5rem', borderRadius: '4px' };
                                    } else if (estado === 'rechazado') {
                                        icon = <XCircle size={16} color="#dc2626" />;
                                        badgeText = 'Rechazado';
                                        badgeStyle = { color: '#991b1b', backgroundColor: '#fee2e2', fontSize: '0.75rem', fontWeight: 600, padding: '0.15rem 0.5rem', borderRadius: '4px' };
                                    }

                                    return (
                                        <div key={req} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.25rem 0', fontSize: '0.9rem' }}>
                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                                                {icon}
                                                <span style={{ fontWeight: 500, color: estado === 'no_presentado' ? 'hsl(var(--muted-foreground))' : 'hsl(var(--foreground))' }}>
                                                    {req.replace('_', ' ').toUpperCase()}
                                                </span>
                                            </div>
                                            <span style={badgeStyle}>{badgeText}</span>
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    )}

                    <Section 
                        title="Documentación Presentada" 
                        icon={FileText}
                        actions={
                            <button
                                onClick={() => {
                                    const name = window.prompt("Nombre del nuevo tipo de documento:");
                                    if (name) {
                                        const key = name.toLowerCase().replace(/\s+/g, '_');
                                        handleEditDoc(key, { verificacion_estado: 'pendiente' } as any);
                                    }
                                }}
                                style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '0.4rem',
                                    fontSize: '0.85rem',
                                    color: 'hsl(var(--foreground))',
                                    backgroundColor: 'hsl(var(--secondary))',
                                    border: '1px solid hsl(var(--border))',
                                    padding: '0.35rem 0.8rem',
                                    borderRadius: 'var(--radius)',
                                    cursor: 'pointer',
                                    fontWeight: 500
                                }}>
                                <Plus size={14} /> Agregar Documento
                            </button>
                        }
                    >
                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.9rem' }}>
                            <thead>
                                <tr style={{ borderBottom: '1px solid hsl(var(--border))', textAlign: 'left', color: 'hsl(var(--muted-foreground))' }}>
                                    <th style={{ padding: '0.75rem' }}>Documento</th>
                                    <th style={{ padding: '0.75rem' }}>Adjunto</th>
                                    <th style={{ padding: '0.75rem' }}>Verificación</th>
                                    <th style={{ padding: '0.75rem' }}>Vencimiento</th>
                                    <th style={{ padding: '0.75rem', textAlign: 'right' }}>Acciones</th>
                                </tr>
                            </thead>
                            <tbody>
                                {docDefinitions.map(def => {
                                    const doc = socio.documentacion?.[def.key];
                                    const hasFile = !!doc?.archivoPath;
                                    const docConf = DOC_CONFIG[def.key] || { hasExpiration: false };
                                    const hasExpiration = docConf.hasExpiration;

                                    let expirationContent: React.ReactNode = '-';
                                    if (!hasExpiration) {
                                        expirationContent = <span style={{ color: 'hsl(var(--muted-foreground))' }}>No aplica</span>;
                                    } else if (!doc?.fechaVencimiento) {
                                        if (def.key === 'reprocann' && socio.reprocann?.fechaVencimiento) {
                                            expirationContent = (
                                                <span title="Fecha registrada en perfil regulatorio, pendiente de cotejo en archivo adjunto" style={{ color: '#d97706', fontSize: '0.85rem' }}>
                                                    {formatCalendarDate(socio.reprocann.fechaVencimiento)}
                                                    <span style={{ display: 'block', fontSize: '0.7rem', color: 'hsl(var(--muted-foreground))' }}>(Perfil regulatorio)</span>
                                                </span>
                                            );
                                        } else {
                                            expirationContent = <span style={{ color: 'hsl(var(--muted-foreground))' }}>Fecha no informada</span>;
                                        }
                                    } else {
                                        const days = calculateDaysRemaining(doc.fechaVencimiento);
                                        const formattedDate = formatCalendarDate(doc.fechaVencimiento);
                                        if (days === null) {
                                            expirationContent = <span>{formattedDate}</span>;
                                        } else if (days <= 0) {
                                            expirationContent = (
                                                <span>
                                                    {formattedDate}
                                                    <span style={{ color: '#ef4444', marginLeft: '0.5rem', fontSize: '0.75rem', fontWeight: 600 }}>(Vencido)</span>
                                                </span>
                                            );
                                        } else if (days <= 30) {
                                            expirationContent = (
                                                <span>
                                                    {formattedDate}
                                                    <span style={{ color: '#d97706', marginLeft: '0.5rem', fontSize: '0.75rem', fontWeight: 600 }}>(Por vencer)</span>
                                                </span>
                                            );
                                        } else {
                                            expirationContent = (
                                                <span>
                                                    {formattedDate}
                                                    <span style={{ color: '#16a34a', marginLeft: '0.5rem', fontSize: '0.75rem', fontWeight: 600 }}>(Vigente)</span>
                                                </span>
                                            );
                                        }
                                    }

                                    return (
                                        <tr key={def.key} style={{ borderBottom: '1px solid hsl(var(--border))' }}>
                                            <td style={{ padding: '0.75rem', fontWeight: 500 }}>{def.label}</td>
                                            <td style={{ padding: '0.75rem' }}>
                                                {hasFile ? <CheckCircle size={18} color="#22c55e" /> : <X size={18} color="#9ca3af" />}
                                            </td>
                                            <td style={{ padding: '0.75rem' }}>
                                                <Pill status={doc?.verificacion_estado || 'pendiente'} />
                                            </td>
                                            <td style={{ padding: '0.75rem', fontSize: '0.85rem' }}>
                                                {expirationContent}
                                            </td>
                                            <td style={{ padding: '0.75rem', textAlign: 'right', display: 'flex', gap: '0.5rem', justifyContent: 'flex-end' }}>
                                                {doc?.archivoPath && (
                                                    <button
                                                        onClick={() => handleViewPdf(doc.archivoPath!)}
                                                        style={{
                                                            padding: '0.4rem',
                                                            borderRadius: '4px',
                                                            backgroundColor: 'hsl(var(--muted))',
                                                            color: 'hsl(var(--foreground))',
                                                            display: 'flex',
                                                            alignItems: 'center',
                                                            border: 'none',
                                                            cursor: 'pointer'
                                                        }}
                                                        title="Ver PDF"
                                                    >
                                                        <ExternalLink size={16} />
                                                    </button>
                                                )}
                                                <button
                                                    onClick={() => handleEditDoc(def.key, doc)}
                                                    style={{
                                                        padding: '0.4rem',
                                                        borderRadius: '4px',
                                                        backgroundColor: 'hsl(var(--primary))',
                                                        color: 'hsl(var(--primary-foreground))',
                                                        border: 'none',
                                                        cursor: 'pointer',
                                                        display: 'flex',
                                                        alignItems: 'center'
                                                    }}
                                                    title="Gestionar"
                                                >
                                                    <Edit size={16} />
                                                </button>
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </Section>

                    {/* SECCION G: Médico y Diagnóstico */}
                    <Section title="Médico Tratante y Diagnóstico" icon={Activity} actions={<SectionEditActions sectionKey="medico" />}>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <InputGroup label="Nombre del Médico" value={socio.medicoNombre} onChange={(v: string) => setSocio({ ...socio, medicoNombre: v })} readOnly={editingSection !== 'medico'} />
                            <InputGroup label="Matrícula" value={socio.medicoMatricula} onChange={(v: string) => setSocio({ ...socio, medicoMatricula: v })} readOnly={editingSection !== 'medico'} />
                        </div>
                        <InputGroup label="Diagnóstico Principal" value={socio.diagnosticoPrincipal} onChange={(v: string) => setSocio({ ...socio, diagnosticoPrincipal: v })} multiline readOnly={editingSection !== 'medico'} />
                    </Section>

                    {/* SECCION D: Domicilio */}
                    <Section title="Domicilio" actions={<SectionEditActions sectionKey="domicilio" />}>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <InputGroup label="Calle y Número" value={socio.direccion} onChange={(v: string) => setSocio({ ...socio, direccion: v })} readOnly={editingSection !== 'domicilio'} />
                            <InputGroup label="Localidad" value={socio.localidad} onChange={(v: string) => setSocio({ ...socio, localidad: v })} readOnly={editingSection !== 'domicilio'} />
                            {/* <InputGroup label="Provincia" value={socio.provincia} onChange={(v: string) => setSocio({ ...socio, provincia: v })} readOnly={editingSection !== 'domicilio'} /> */}
                        </div>
                    </Section>

                    <Section
                        title={`Pedidos Asociados (${orders.length})`}
                        actions={
                            <button
                                onClick={() => router.push(`/admin/orders/new?socioId=${socio.id}`)}
                                style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '0.4rem',
                                    fontSize: '0.85rem',
                                    color: 'hsl(var(--primary-foreground))',
                                    backgroundColor: 'hsl(var(--primary))',
                                    border: 'none',
                                    borderRadius: 'var(--radius)',
                                    padding: '0.35rem 0.8rem',
                                    fontWeight: 600,
                                    cursor: 'pointer'
                                }}>
                                <Plus size={14} /> Nueva Dispensa
                            </button>
                        }
                    >
                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.9rem' }}>
                            {/* ... existing orders table content or simple placeholder as it was ... */}
                            <tbody>
                                {orders.length === 0 ? (
                                    <tr><td style={{ padding: '1rem', color: 'hsl(var(--muted-foreground))' }}>Sin pedidos recientes</td></tr>
                                ) : (
                                    orders.map(order => (
                                        <tr key={order.id} style={{ borderBottom: '1px dashed hsl(var(--border))' }}>
                                            <td style={{ padding: '0.75rem 0' }}>#{order.id.slice(-6)}</td>
                                            <td style={{ padding: '0.75rem 0' }}>{formatTimestamp(order.fechaCreacion)}</td>
                                            <td style={{ padding: '0.75rem 0' }}>{order.tipoPedido}</td>
                                            <td style={{ padding: '0.75rem 0', fontWeight: 600 }}>{order.estado}</td>
                                            <td style={{ padding: '0.75rem 0', textAlign: 'right' }}><a href="#" style={{ color: 'hsl(var(--primary))' }}>Ver</a></td>
                                        </tr>
                                    ))
                                )}
                            </tbody>
                        </table>
                    </Section>

                    <Section
                        title={`Historial de Pagos (${pagos.length})`}
                        icon={CreditCard}
                        actions={
                            <button
                                onClick={() => {
                                    const next = !showPagoForm;
                                    setShowPagoForm(next);
                                    updateUrl({ pago: next ? 'true' : null });
                                }}
                                style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '0.4rem',
                                    fontSize: '0.85rem',
                                    color: 'hsl(var(--primary-foreground))',
                                    backgroundColor: 'hsl(var(--primary))',
                                    border: 'none',
                                    borderRadius: 'var(--radius)',
                                    padding: '0.35rem 0.8rem',
                                    fontWeight: 600,
                                    cursor: 'pointer'
                                }}>
                                <Plus size={14} /> Registrar Pago
                            </button>
                        }
                    >
                        {showPagoForm && (
                            <div style={{
                                marginBottom: '1.5rem',
                                padding: '1rem',
                                backgroundColor: 'hsl(var(--muted) / 0.5)',
                                borderRadius: 'var(--radius)',
                                border: '1px solid hsl(var(--border))'
                            }}>
                                <h4 style={{ fontSize: '0.9rem', fontWeight: 600, marginBottom: '1rem' }}>Saldar Cuota / Registrar nuevo pago</h4>
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                    <InputGroup label="Fecha" type="date" value={newPago.fecha} onChange={(v: string) => setNewPago({ ...newPago, fecha: v })} />
                                    <InputGroup label="Concepto" value={newPago.concepto} onChange={(v: string) => setNewPago({ ...newPago, concepto: v })} />
                                    <InputGroup label="Monto ($)" type="number" value={newPago.monto} onChange={(v: string) => setNewPago({ ...newPago, monto: parseFloat(v) })} />
                                    <SelectGroup
                                        label="Medio de Pago"
                                        value={newPago.medioDePago}
                                        onChange={(v: string) => setNewPago({ ...newPago, medioDePago: v })}
                                        options={[
                                            { val: 'Transferencia', label: 'Transferencia' },
                                            { val: 'Efectivo', label: 'Efectivo' },
                                            { val: 'Mercado Pago', label: 'Mercado Pago' },
                                            { val: 'Otro', label: 'Otro' },
                                        ]}
                                    />
                                </div>
                                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '1rem', marginTop: '1rem' }}>
                                    <button onClick={() => {
                                        setShowPagoForm(false);
                                        updateUrl({ pago: null });
                                    }} style={{ fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))', background: 'none', border: 'none', cursor: 'pointer' }}>Cancelar</button>
                                    <button
                                        onClick={handleRegisterPago}
                                        disabled={registeringPago}
                                        style={{
                                            padding: '0.5rem 1rem',
                                            backgroundColor: 'hsl(var(--primary))',
                                            color: 'hsl(var(--primary-foreground))',
                                            border: 'none',
                                            borderRadius: 'var(--radius)',
                                            fontSize: '0.85rem',
                                            fontWeight: 600,
                                            cursor: 'pointer'
                                        }}
                                    >
                                        {registeringPago ? 'Registrando...' : 'Confirmar Pago'}
                                    </button>
                                </div>
                            </div>
                        )}

                        <HistorialPagosSocio pagos={pagos} />
                    </Section>
                </div>

                {/* Right Column (Admin & Status) */}
                <div className="col-span-1 lg:col-span-4 flex flex-col gap-6">

                    {/* SECCION C: Datos Administrativos */}
                    <Section title="Administración" icon={Activity} actions={<SectionEditActions sectionKey="admin" />}>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <InputGroup
                                label="Nº Orden Libro"
                                type="number"
                                value={socio.ordenLibro}
                                onChange={(v: string) => setSocio({ ...socio, ordenLibro: parseInt(v) })}
                                readOnly={editingSection !== 'admin'}
                            />
                            <InputGroup
                                label="Nº Acta"
                                type="number"
                                value={socio.actaNumero}
                                onChange={(v: string) => setSocio({ ...socio, actaNumero: parseInt(v) })}
                                readOnly={editingSection !== 'admin'}
                            />
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <InputGroup
                                label="Fecha Ingreso"
                                type="date"
                                value={socio.fechaIngresoOng}
                                onChange={(v: string) => setSocio({ ...socio, fechaIngresoOng: v })}
                                readOnly={editingSection !== 'admin'}
                            />
                            {user?.rol === 'admin' && (
                                <SelectGroup
                                    label="Rol del Usuario"
                                    value={socio.rol}
                                    onChange={(v: any) => setSocio({ ...socio, rol: v })}
                                    options={[
                                        { val: 'socio', label: 'Socio (Cliente)' },
                                        { val: 'staff', label: 'Staff' },
                                        { val: 'admin', label: 'Administrador' }
                                    ]}
                                    readOnly={editingSection !== 'admin'}
                                />
                            )}
                            <SelectGroup
                                label="Estado Institucional"
                                value={socio.status || 'draft'}
                                onChange={(v: any) => setSocio({ ...socio, status: v })}
                                options={[
                                    { val: 'draft', label: 'Borrador / Alta Administrativa' },
                                    { val: 'ready_to_invite', label: 'Listo para invitar' },
                                    { val: 'invited', label: 'Invitado' },
                                    { val: 'active', label: 'Activo (Aprobado CD)' },
                                    { val: 'suspended', label: 'Suspendido (SU)' }
                                ]}
                                readOnly={editingSection !== 'admin'}
                            />
                            <SelectGroup
                                label="Activo"
                                value={socio.activo ? 'si' : 'no'}
                                onChange={(v: string) => setSocio({ ...socio, activo: v === 'si' })}
                                options={[{ val: 'si', label: 'Sí' }, { val: 'no', label: 'No' }]}
                                readOnly={editingSection !== 'admin'}
                            />
                        </div>

                        {/* BLOQUEO MANUAL Y CONTROL DE DISPENSAS */}
                        <div style={{ 
                            marginTop: '1rem', 
                            padding: '1rem', 
                            backgroundColor: socio.bloqueado ? '#fef2f2' : '#f0fdf4', 
                            border: socio.bloqueado ? '1px solid #fecaca' : '1px solid #bbf7d0', 
                            borderRadius: 'var(--radius)' 
                        }}>
                            <label style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', cursor: editingSection === 'admin' ? 'pointer' : 'default' }}>
                                <input
                                    type="checkbox"
                                    checked={socio.bloqueado || false}
                                    onChange={(e) => setSocio({ ...socio, bloqueado: e.target.checked })}
                                    disabled={editingSection !== 'admin'}
                                    style={{ transform: 'scale(1.2)' }}
                                />
                                <div>
                                    <span style={{ display: 'block', fontWeight: 600, color: socio.bloqueado ? '#991b1b' : '#166534' }}>
                                        {socio.bloqueado ? 'BLOQUEO PREVENTIVO ACTIVO' : 'Sin bloqueo preventivo'}
                                    </span>
                                    <span style={{ fontSize: '0.75rem', opacity: 0.8 }}>
                                        {socio.bloqueado 
                                            ? 'El socio tiene impedido el acceso a pedidos, catálogo y dispensas.' 
                                            : 'Marcar para suspender preventivamente el acceso a dispensas y pedidos.'}
                                    </span>
                                </div>
                            </label>
                            {socio.bloqueado && (
                                <div style={{ marginTop: '0.75rem' }}>
                                    <InputGroup 
                                        label="Motivo del Bloqueo" 
                                        value={socio.motivo_bloqueo} 
                                        onChange={(v: string) => setSocio({ ...socio, motivo_bloqueo: v })} 
                                        placeholder="Ej: Documentación vencida, cuota social, etc." 
                                        readOnly={editingSection !== 'admin'} 
                                    />
                                </div>
                            )}
                        </div>

                        {/* Delivery Toggle */}
                        <div style={{ marginTop: '1rem', padding: '1rem', backgroundColor: editingSection === 'admin' ? 'hsl(var(--background))' : 'transparent', border: editingSection === 'admin' ? '1px solid hsl(var(--border))' : 'none', borderRadius: 'var(--radius)' }}>
                            <label style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', cursor: editingSection === 'admin' ? 'pointer' : 'default' }}>
                                <input
                                    type="checkbox"
                                    checked={socio.envios_habilitados || false}
                                    onChange={(e) => setSocio({ ...socio, envios_habilitados: e.target.checked })}
                                    disabled={editingSection !== 'admin'}
                                    style={{ transform: 'scale(1.2)' }}
                                />
                                <div>
                                    <span style={{ display: 'block', fontWeight: 600 }}>Habilitar Envíos a Domicilio</span>
                                    <span style={{ fontSize: '0.8rem', color: 'hsl(var(--muted-foreground))' }}>
                                        Permite al socio solicitar delivery (costo a cargo del socio).
                                    </span>
                                </div>
                            </label>
                        </div>
                    </Section>

                    {/* SECCION D2: CONFIGURACIÓN DE DISPENSACIÓN (MEJ-06) */}
                    <Section title="Configuración de dispensación" icon={Shield} actions={<SectionEditActions sectionKey="dispensacion" />}>
                        {(() => {
                            const currentMode: 'general' | 'individual' =
                                ((socio as any).limite_mensual_modo === 'individual' ||
                                    (!(socio as any).limite_mensual_modo && Number((socio as any).limite_mensual_gramos) > 0))
                                    ? 'individual'
                                    : 'general';
                            const effLimit = dispensationSummary?.limitGrams ?? (currentMode === 'individual' ? Number((socio as any).limite_mensual_gramos || 0) : 40);
                            const dispensed = Number(dispensationSummary?.dispensedGrams ?? 0);
                            const pending = Number(dispensationSummary?.pendingGrams ?? 0);
                            const remaining = Number(dispensationSummary?.remainingAfterDispensedGrams ?? Math.max(0, effLimit - dispensed));
                            const availableWithPending = Number(dispensationSummary?.availableAfterPendingGrams ?? Math.max(0, effLimit - dispensed - pending));
                            const isEditingDisp = editingSection === 'dispensacion';

                            return (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                                    <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
                                        <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: isEditingDisp ? 'pointer' : 'default', fontSize: '0.9rem' }}>
                                            <input
                                                type="radio"
                                                name="socioLimiteModo"
                                                checked={currentMode === 'general'}
                                                disabled={!isEditingDisp}
                                                onChange={() => setSocio({ ...socio, limite_mensual_modo: 'general', limite_mensual_gramos: null } as any)}
                                            />
                                            Utilizar límite general ({dispensationSummary?.limitResolution?.generalLimitGrams ?? 40}g)
                                        </label>
                                        <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: isEditingDisp ? 'pointer' : 'default', fontSize: '0.9rem' }}>
                                            <input
                                                type="radio"
                                                name="socioLimiteModo"
                                                checked={currentMode === 'individual'}
                                                disabled={!isEditingDisp}
                                                onChange={() => setSocio({
                                                    ...socio,
                                                    limite_mensual_modo: 'individual',
                                                    limite_mensual_gramos: (socio as any).limite_mensual_gramos || 20,
                                                } as any)}
                                            />
                                            Utilizar límite individual personalizado
                                        </label>
                                    </div>

                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                        {currentMode === 'individual' && (
                                            <InputGroup
                                                label="Cantidad mensual autorizada internamente (g)"
                                                type="number"
                                                value={(socio as any).limite_mensual_gramos ?? ''}
                                                onChange={(v: string) => setSocio({ ...socio, limite_mensual_gramos: v === '' ? null : Number(v) } as any)}
                                                readOnly={!isEditingDisp}
                                            />
                                        )}
                                        <InputGroup
                                            label="Motivo de asignación o modificación"
                                            value={(socio as any).limite_mensual_motivo ?? ''}
                                            onChange={(v: string) => setSocio({ ...socio, limite_mensual_motivo: v } as any)}
                                            placeholder="Ej: Indicación médica / Política de incorporación"
                                            readOnly={!isEditingDisp}
                                        />
                                    </div>

                                    <div style={{
                                        display: 'grid',
                                        gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
                                        gap: '0.75rem',
                                        padding: '0.9rem',
                                        borderRadius: 'var(--radius)',
                                        backgroundColor: 'hsl(var(--muted) / 0.15)',
                                        border: '1px solid hsl(var(--border))'
                                    }}>
                                        <div>
                                            <div style={{ fontSize: '0.75rem', color: 'hsl(var(--muted-foreground))' }}>Límite efectivo actual</div>
                                            <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>{effLimit} g</div>
                                        </div>
                                        <div>
                                            <div style={{ fontSize: '0.75rem', color: 'hsl(var(--muted-foreground))' }}>Dispensado en el mes</div>
                                            <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>{dispensed} g</div>
                                        </div>
                                        <div>
                                            <div style={{ fontSize: '0.75rem', color: 'hsl(var(--muted-foreground))' }}>Pendiente de entrega</div>
                                            <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>{pending} g</div>
                                        </div>
                                        <div>
                                            <div style={{ fontSize: '0.75rem', color: 'hsl(var(--muted-foreground))' }}>Saldo restante</div>
                                            <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>{remaining} g</div>
                                        </div>
                                        <div>
                                            <div style={{ fontSize: '0.75rem', color: 'hsl(var(--muted-foreground))' }}>Disponible (con pendientes)</div>
                                            <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>{availableWithPending} g</div>
                                        </div>
                                    </div>

                                    {dispensationSummary?.limitResolution?.transitory?.inEffect && (
                                        <p style={{ fontSize: '0.8rem', color: '#b45309', margin: 0 }}>
                                            Límite transitorio institucional vigente ({dispensationSummary.limitResolution.transitory.grams}g) actúa como techo común.
                                        </p>
                                    )}
                                    {dispensed > effLimit && (
                                        <p style={{ fontSize: '0.8rem', color: '#b91c1c', margin: 0 }}>
                                            El consumo acumulado ({dispensed}g) supera el límite efectivo ({effLimit}g). Se conservan las entregas históricas y quedan restringidas nuevas entregas este mes.
                                        </p>
                                    )}
                                </div>
                            );
                        })()}
                    </Section>

                    {/* SECCION E: REPROCANN */}
                    <div style={{
                        backgroundColor: '#fff',
                        border: '1px solid #22c55e',
                        borderRadius: 'var(--radius)',
                        padding: '1.5rem',
                        boxShadow: '0 4px 6px -1px rgba(34, 197, 94, 0.1)'
                    }}>
                        <h3 style={{ fontSize: '1.1rem', fontWeight: 600, color: '#15803d', display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: 0 }}>
                            <CheckCircle size={18} /> REPROCANN
                        </h3>
                        <div style={{ marginLeft: 'auto' }}>
                            {editingSection !== 'reprocann' ? (
                                <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                                    <button
                                        onClick={() => setShowDocUpdateModal(true)}
                                        style={{
                                            display: 'flex',
                                            alignItems: 'center',
                                            gap: '0.4rem',
                                            fontSize: '0.85rem',
                                            color: 'hsl(var(--primary-foreground))',
                                            backgroundColor: 'hsl(var(--primary))',
                                            border: 'none',
                                            padding: '0.35rem 0.8rem',
                                            borderRadius: 'var(--radius)',
                                            cursor: 'pointer',
                                            fontWeight: 600
                                        }}>
                                        <Sparkles size={14} /> Actualizar desde documento
                                    </button>
                                    <button
                                        onClick={() => {
                                            setEditingSection('reprocann');
                                            updateUrl({ section: 'reprocann' });
                                        }}
                                        disabled={editingSection !== null}
                                        style={{ fontSize: '0.85rem', color: editingSection ? 'hsl(var(--muted-foreground))' : 'hsl(var(--primary))', background: 'none', border: 'none', cursor: editingSection ? 'not-allowed' : 'pointer', fontWeight: 500 }}>
                                        Editar
                                    </button>
                                </div>
                            ) : (
                                <div style={{ display: 'flex', gap: '0.5rem' }}>
                                    <button onClick={handleCancelEdit} style={{ fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))', background: 'none', border: 'none', cursor: 'pointer' }}>Cancelar</button>
                                    <button onClick={handleSaveSection} style={{ fontSize: '0.85rem', color: 'hsl(var(--primary))', fontWeight: 700, background: 'none', border: 'none', cursor: 'pointer' }}>Guardar</button>
                                </div>
                            )}
                        </div>
                    </div>

                    <div style={{ marginTop: '1rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                        <InputGroup label="Nº Trámite" value={socio.reprocann?.numeroTramite} onChange={(v: string) => setSocio({ ...socio, reprocann: { ...socio.reprocann, numeroTramite: v } })} readOnly={editingSection !== 'reprocann'} />
                        <InputGroup label="Fecha Alta" type="date" value={socio.reprocann?.fechaAlta} onChange={(v: string) => setSocio({ ...socio, reprocann: { ...socio.reprocann, fechaAlta: v } })} readOnly={editingSection !== 'reprocann'} />
                        <InputGroup label="Fecha Vencimiento" type="date" value={socio.reprocann?.fechaVencimiento} onChange={(v: string) => setSocio({ ...socio, reprocann: { ...socio.reprocann, fechaVencimiento: v } })} readOnly={editingSection !== 'reprocann'} />
                        <SelectGroup
                            label="Estado"
                            value={socio.reprocann?.estado}
                            onChange={(v: any) => setSocio({ ...socio, reprocann: { ...socio.reprocann, estado: v } })}
                            options={[
                                { val: 'pendiente', label: 'Pendiente' },
                                { val: 'vigente', label: 'Vigente' },
                                { val: 'vencido', label: 'Vencido' },
                                { val: 'rechazado', label: 'Rechazado' },
                            ]}
                            readOnly={editingSection !== 'reprocann'}
                        />
                    </div>
                </div>
            </div>

            {/* EDIT MODAL */}
            {
                editingDocKey && currentDocConfig && (
                    <DocumentEditModal
                        socioId={socio.id}
                        docKey={editingDocKey}
                        docLabel={docDefinitions.find(d => d.key === editingDocKey)?.label}
                        initialData={socio.documentacion?.[editingDocKey]}
                        config={currentDocConfig}
                        onClose={() => {
                            setEditingDocKey(null);
                            updateUrl({ doc: null });
                        }}
                        onSave={handleSaveDoc}
                        uploading={uploading}
                    />
                )
            }

            {/* MODAL ACTUALIZAR DATOS DESDE DOCUMENTO (UX-03C) */}
            {
                showDocUpdateModal && socio && (
                    <UpdateFromDocumentModal
                        socio={socio}
                        onClose={() => setShowDocUpdateModal(false)}
                        onUpdated={refreshSocioData}
                    />
                )
            }

            {socio && (
                <SocioEstadoCuentaSection
                    socioId={socio.id}
                    canOperate={user?.rol === 'admin' || user?.rol === 'staff'}
                    isAdmin={user?.rol === 'admin'}
                />
            )}
        </div >
    );
}

function SocioEstadoCuentaSection({ socioId, canOperate, isAdmin }: { socioId: string; canOperate: boolean; isAdmin: boolean }) {
    const [ccEnabled, setCcEnabled] = React.useState(false);
    const [periodoCorte, setPeriodoCorte] = React.useState<string | null>(null);
    const [summary, setSummary] = React.useState<CuentaSocioSummary | null>(null);
    const [ccError, setCcError] = React.useState('');
    const gateway = React.useMemo(
        () => createAportesGateway((name, params) => (supabase as any).rpc(name, params)),
        []
    );

    React.useEffect(() => {
        if (!supabase || !socioId) return;
        Promise.all([
            gateway.estadoConfig().catch(() => ({ enabled: false, periodoCorte: null })),
            gateway.consultar(socioId).catch(err => {
                setCcError(err instanceof Error ? err.message : 'Cuenta corriente aún no disponible.');
                return null;
            }),
        ]).then(([cfg, data]) => {
            setCcEnabled(Boolean(cfg?.enabled));
            setPeriodoCorte(cfg?.periodoCorte ?? null);
            if (data) setSummary(data);
        });
    }, [socioId, gateway]);

    return (
        <section className="mt-6 rounded-lg border border-border bg-card p-6">
            {!ccEnabled ? (
                <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3.5 text-sm text-amber-950">
                    <strong>Cuenta corriente en preparación.</strong> Las operaciones financieras permanecerán deshabilitadas hasta que la administración habilite la fecha de corte.
                </div>
            ) : null}
            {ccError ? <p className="text-xs text-muted-foreground">{ccError}</p> : null}
            {summary ? (
                <CuentaCorrienteSocio
                    initial={summary}
                    gateway={gateway}
                    puedeRegistrar={ccEnabled && canOperate}
                    isAdmin={ccEnabled && isAdmin}
                    ccEnabled={ccEnabled}
                    periodoCorte={periodoCorte}
                />
            ) : !ccError ? (
                <p className="text-sm text-muted-foreground">Cargando estado de cuenta corriente...</p>
            ) : null}
        </section>
    );
}
