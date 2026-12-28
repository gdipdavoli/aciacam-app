"use client";

import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, ClipboardCheck, Plus, Trash2, X } from 'lucide-react';
import { StoreService } from '@/services/storeService';
import { useAuth } from '@/context/AuthContext';
import { Producto, Socio } from '@/types';

function getUnitAporte(prod: Producto): number {
    return Number(prod.aporte_unidad ?? prod.precio ?? 0);
}

interface RegularizeWithoutOrderModalProps {
    isOpen: boolean;
    onClose: () => void;
    onSuccess: () => Promise<void> | void;
}

interface SelectedItemRow {
    productoId: string;
    cantidad: number;
}

interface PaymentRow {
    monto: string;
    medio_de_pago: string;
    referencia: string;
}

function getDefaultLocalDateTimeInput(): string {
    const now = new Date(Date.now() - 60_000);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

export function RegularizeWithoutOrderModal({ isOpen, onClose, onSuccess }: RegularizeWithoutOrderModalProps) {
    const { session } = useAuth();
    const [socios, setSocios] = useState<Socio[]>([]);
    const [products, setProducts] = useState<Producto[]>([]);
    const [loadingCatalog, setLoadingCatalog] = useState(false);

    const [socioSearch, setSocioSearch] = useState('');
    const [socioId, setSocioId] = useState('');
    const [tipoPedido, setTipoPedido] = useState<'retiro_sede' | 'delivery'>('retiro_sede');
    const [physicalDeliveredAt, setPhysicalDeliveredAt] = useState(getDefaultLocalDateTimeInput);
    const [items, setItems] = useState<SelectedItemRow[]>([{ productoId: '', cantidad: 1 }]);
    const [payments, setPayments] = useState<PaymentRow[]>([]);
    const [reason, setReason] = useState('');
    const [evidenceRef, setEvidenceRef] = useState('');
    const [notas, setNotas] = useState('');
    const [confirmOccurred, setConfirmOccurred] = useState(false);
    const [duplicateReviewed, setDuplicateReviewed] = useState(false);

    const [commandId, setCommandId] = useState(() => crypto.randomUUID());
    const [quotaSummary, setQuotaSummary] = useState<{
        monthLabel?: string;
        effectiveLimitGrams: number;
        dispensedGrams: number;
        pendingGrams: number;
        totalCommittedGrams: number;
        availableGrams: number;
    } | null>(null);
    const [duplicateWarnings, setDuplicateWarnings] = useState<any[]>([]);
    const [checkingContext, setCheckingContext] = useState(false);

    const [submitting, setSubmitting] = useState(false);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);

    useEffect(() => {
        if (!isOpen) return;
        setCommandId(crypto.randomUUID());
        setErrorMsg(null);
        setConfirmOccurred(false);
        setDuplicateReviewed(false);
        setPhysicalDeliveredAt(getDefaultLocalDateTimeInput());

        let cancelled = false;
        (async () => {
            setLoadingCatalog(true);
            try {
                const [sList, pList] = await Promise.all([
                    StoreService.getSocios(),
                    StoreService.getProductos(true),
                ]);
                if (cancelled) return;
                setSocios(sList.filter((s: Socio) => s.rol === 'socio' || !s.rol));
                setProducts(pList);
            } catch (e: any) {
                if (!cancelled) setErrorMsg(e?.message || 'No se pudo cargar socios y productos.');
            } finally {
                if (!cancelled) setLoadingCatalog(false);
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [isOpen]);

    const filteredSocios = useMemo(() => {
        const q = socioSearch.trim().toLowerCase();
        if (!q) return socios.slice(0, 60);
        return socios
            .filter((s) =>
                `${s.nombre || ''} ${s.apellido || ''} ${s.dni || ''} ${s.email || ''}`
                    .toLowerCase()
                    .includes(q)
            )
            .slice(0, 60);
    }, [socios, socioSearch]);

    const productMap = useMemo(() => {
        const m = new Map<string, Producto>();
        products.forEach((p) => m.set(p.id, p));
        return m;
    }, [products]);

    const selectedSummary = useMemo(() => {
        let totalGrams = 0;
        let totalAporte = 0;
        for (const row of items) {
            if (!row.productoId || row.cantidad <= 0) continue;
            const prod = productMap.get(row.productoId);
            if (!prod) continue;
            const unitAporte = getUnitAporte(prod);
            const isFlower = String(prod.tipo || '').toLowerCase() === 'flor';
            if (isFlower) {
                totalGrams += Number(prod.peso_gramos || 0) * row.cantidad;
            }
            totalAporte += unitAporte * row.cantidad;
        }
        return { totalGrams, totalAporte };
    }, [items, productMap]);

    useEffect(() => {
        if (!isOpen || !socioId || !physicalDeliveredAt) {
            setQuotaSummary(null);
            setDuplicateWarnings([]);
            return;
        }
        let cancelled = false;
        (async () => {
            setCheckingContext(true);
            try {
                const token = session?.access_token;
                if (!token) return;
                const iso = new Date(physicalDeliveredAt).toISOString();
                const res = await fetch(
                    `/api/admin/pedidos/regularize-physical-delivery?socio_id=${encodeURIComponent(socioId)}&physical_delivered_at=${encodeURIComponent(iso)}`,
                    { headers: { Authorization: `Bearer ${token}` } }
                );
                if (!res.ok || cancelled) return;
                const data = await res.json();
                if (!cancelled) {
                    setQuotaSummary(data.quota_summary || null);
                    setDuplicateWarnings(Array.isArray(data.duplicate_warnings) ? data.duplicate_warnings : []);
                }
            } catch {
                // ignore preview errors
            } finally {
                if (!cancelled) setCheckingContext(false);
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [isOpen, socioId, physicalDeliveredAt]);

    if (!isOpen) return null;

    const exceedsQuota =
        quotaSummary !== null &&
        selectedSummary.totalGrams > 0 &&
        quotaSummary.totalCommittedGrams + selectedSummary.totalGrams > quotaSummary.effectiveLimitGrams;

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setErrorMsg(null);

        const validItems = items.filter((i) => i.productoId && i.cantidad > 0);
        if (!socioId) {
            setErrorMsg('Seleccioná un socio.');
            return;
        }
        if (validItems.length === 0) {
            setErrorMsg('Agregá al menos un producto entregado.');
            return;
        }
        if (!confirmOccurred) {
            setErrorMsg('Debés confirmar expresamente que la entrega física efectivamente ocurrió.');
            return;
        }
        if (reason.trim().length < 5) {
            setErrorMsg('El motivo o justificación es obligatorio (mínimo 5 caracteres).');
            return;
        }
        if (evidenceRef.trim().length < 3) {
            setErrorMsg('La referencia documental o evidencia es obligatoria (mínimo 3 caracteres).');
            return;
        }
        if (duplicateWarnings.length > 0 && !duplicateReviewed) {
            setErrorMsg('Confirmá que revisaste las entregas coincidentes en ±24 horas.');
            return;
        }

        setSubmitting(true);
        try {
            const token = session?.access_token;
            if (!token) throw new Error('Sesión expirada. Volvé a iniciar sesión.');

            const payload = {
                socio_id: socioId,
                tipo_pedido: tipoPedido,
                target_status: tipoPedido === 'delivery' ? 'entregado' : 'retirado',
                items: validItems,
                physical_delivered_at: new Date(physicalDeliveredAt).toISOString(),
                reason: reason.trim(),
                evidence_ref: evidenceRef.trim(),
                confirm_occurred: true,
                command_id: commandId,
                duplicate_reviewed: duplicateReviewed,
                notas: notas.trim() || null,
                payments: payments
                    .filter((p) => Number(p.monto) > 0)
                    .map((p) => ({
                        monto: Number(p.monto),
                        medio_de_pago: p.medio_de_pago,
                        referencia: p.referencia.trim() || null,
                    })),
            };

            const res = await fetch('/api/admin/pedidos/regularize-physical-delivery', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                },
                body: JSON.stringify(payload),
            });

            const json = await res.json().catch(() => ({}));
            if (!res.ok) {
                throw new Error(json.error || 'No se pudo registrar la entrega sin pedido previo.');
            }

            await onSuccess();
            onClose();
        } catch (err: any) {
            setErrorMsg(err?.message || 'Error al registrar la entrega.');
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto">
            <div className="bg-card border border-border rounded-2xl w-full max-w-2xl shadow-2xl my-8 overflow-hidden">
                <div className="flex items-center justify-between px-6 py-4 border-b border-border bg-amber-500/10">
                    <div className="flex items-center gap-2.5">
                        <ClipboardCheck className="text-amber-600 dark:text-amber-400" size={20} />
                        <div>
                            <h2 className="text-base font-bold text-foreground">
                                Registrar entrega ya realizada sin pedido previo
                            </h2>
                            <p className="text-xs text-muted-foreground">
                                Excepción administrativa auditada. Descuenta stock y registra aportes en una sola transacción.
                            </p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="p-1.5 rounded-lg hover:bg-muted text-muted-foreground hover:text-foreground"
                    >
                        <X size={18} />
                    </button>
                </div>

                <form onSubmit={handleSubmit} className="p-6 space-y-4 max-h-[80vh] overflow-y-auto">
                    {errorMsg && (
                        <div className="p-3 rounded-xl border border-destructive/40 bg-destructive/10 text-destructive text-xs font-medium">
                            {errorMsg}
                        </div>
                    )}

                    {/* Socio */}
                    <div className="space-y-1.5">
                        <label className="block text-xs font-semibold text-foreground">Socio *</label>
                        <input
                            type="text"
                            placeholder="Buscar socio por nombre, DNI o email..."
                            value={socioSearch}
                            onChange={(e) => setSocioSearch(e.target.value)}
                            className="w-full px-3 py-2 rounded-xl border border-input bg-background text-sm"
                        />
                        <select
                            value={socioId}
                            onChange={(e) => setSocioId(e.target.value)}
                            disabled={loadingCatalog}
                            className="w-full px-3 py-2 rounded-xl border border-input bg-background text-sm"
                            required
                        >
                            <option value="">-- Seleccionar socio --</option>
                            {filteredSocios.map((s) => (
                                <option key={s.id} value={s.id}>
                                    {s.nombre} {s.apellido} {s.dni ? `(DNI ${s.dni})` : ''}
                                </option>
                            ))}
                        </select>
                    </div>

                    {/* Modalidad y Fecha */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                            <label className="block text-xs font-semibold text-foreground mb-1">Modalidad de entrega *</label>
                            <select
                                value={tipoPedido}
                                onChange={(e) => setTipoPedido(e.target.value as 'retiro_sede' | 'delivery')}
                                className="w-full px-3 py-2 rounded-xl border border-input bg-background text-sm"
                            >
                                <option value="retiro_sede">Retiro en sede (Retirado)</option>
                                <option value="delivery">Envío a domicilio (Entregado)</option>
                            </select>
                        </div>
                        <div>
                            <label className="block text-xs font-semibold text-foreground mb-1">Fecha y hora real de entrega *</label>
                            <input
                                type="datetime-local"
                                value={physicalDeliveredAt}
                                onChange={(e) => setPhysicalDeliveredAt(e.target.value)}
                                className="w-full px-3 py-2 rounded-xl border border-input bg-background text-sm"
                                required
                            />
                        </div>
                    </div>

                    {/* Productos */}
                    <div className="space-y-2">
                        <div className="flex items-center justify-between">
                            <label className="text-xs font-semibold text-foreground">Productos entregados *</label>
                            <button
                                type="button"
                                onClick={() => setItems((prev) => [...prev, { productoId: '', cantidad: 1 }])}
                                className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
                            >
                                <Plus size={14} /> Agregar producto
                            </button>
                        </div>
                        {items.map((row, idx) => (
                            <div key={idx} className="flex items-center gap-2">
                                <select
                                    value={row.productoId}
                                    onChange={(e) =>
                                        setItems((prev) =>
                                            prev.map((r, i) => (i === idx ? { ...r, productoId: e.target.value } : r))
                                        )
                                    }
                                    className="flex-1 px-3 py-2 rounded-xl border border-input bg-background text-sm"
                                    required
                                >
                                    <option value="">-- Seleccionar producto --</option>
                                    {products.map((p) => (
                                        <option key={p.id} value={p.id}>
                                            {p.nombre} (Stock: {p.stockDisponible}, Aporte: ${getUnitAporte(p).toLocaleString('es-AR')})
                                        </option>
                                    ))}
                                </select>
                                <input
                                    type="number"
                                    min={1}
                                    value={row.cantidad}
                                    onChange={(e) =>
                                        setItems((prev) =>
                                            prev.map((r, i) =>
                                                i === idx ? { ...r, cantidad: Math.max(1, Number(e.target.value || 1)) } : r
                                            )
                                        )
                                    }
                                    className="w-20 px-3 py-2 rounded-xl border border-input bg-background text-sm text-center"
                                    required
                                />
                                {items.length > 1 && (
                                    <button
                                        type="button"
                                        onClick={() => setItems((prev) => prev.filter((_, i) => i !== idx))}
                                        className="p-2 text-muted-foreground hover:text-destructive"
                                    >
                                        <Trash2 size={15} />
                                    </button>
                                )}
                            </div>
                        ))}
                        <div className="text-xs text-muted-foreground flex justify-between pt-1">
                            <span>Flores seleccionadas: <strong>{selectedSummary.totalGrams}g</strong></span>
                            <span>Aporte total calculado: <strong>${selectedSummary.totalAporte.toLocaleString('es-AR')}</strong></span>
                        </div>
                    </div>

                    {/* Advertencia de límite mensual */}
                    {quotaSummary && (
                        <div
                            className={`p-3 rounded-xl border text-xs space-y-1 ${
                                exceedsQuota
                                    ? 'border-amber-500/50 bg-amber-500/10 text-amber-900 dark:text-amber-200'
                                    : 'border-border bg-muted/40 text-muted-foreground'
                            }`}
                        >
                            <div className="flex items-center gap-1.5 font-semibold">
                                {exceedsQuota ? <AlertTriangle size={15} className="text-amber-600" /> : <CheckCircle2 size={15} className="text-emerald-600" />}
                                <span>
                                    Cupo del período ({quotaSummary.monthLabel || 'mes'}): {quotaSummary.totalCommittedGrams}/{quotaSummary.effectiveLimitGrams}g · Disponible: {quotaSummary.availableGrams}g
                                </span>
                            </div>
                            {exceedsQuota && (
                                <p>
                                    Esta entrega supera el límite mensual vigente en{' '}
                                    <strong>
                                        {quotaSummary.totalCommittedGrams + selectedSummary.totalGrams - quotaSummary.effectiveLimitGrams}g
                                    </strong>
                                    . Solo debe registrarse con motivo y evidencia documental verificable.
                                </p>
                            )}
                            {checkingContext && <p className="opacity-70">Verificando cupo y duplicados...</p>}
                        </div>
                    )}

                    {/* Advertencia de duplicados +-24h */}
                    {duplicateWarnings.length > 0 && (
                        <div className="p-3 rounded-xl border border-amber-500/50 bg-amber-500/10 text-xs space-y-2">
                            <p className="font-semibold text-amber-800 dark:text-amber-200">
                                Atención: existen {duplicateWarnings.length} entrega(s) registrada(s) en ±24 horas para este socio.
                            </p>
                            <label className="flex items-center gap-2 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={duplicateReviewed}
                                    onChange={(e) => setDuplicateReviewed(e.target.checked)}
                                />
                                <span>Confirmo que revisé las entregas coincidentes y no se trata de un duplicado.</span>
                            </label>
                        </div>
                    )}

                    {/* Pagos / Aportes */}
                    <div className="space-y-2">
                        <div className="flex items-center justify-between">
                            <label className="text-xs font-semibold text-foreground">Aportes recibidos (opcional)</label>
                            <button
                                type="button"
                                onClick={() =>
                                    setPayments((prev) => [
                                        ...prev,
                                        {
                                            monto: prev.length === 0 && selectedSummary.totalAporte > 0 ? String(selectedSummary.totalAporte) : '',
                                            medio_de_pago: 'efectivo',
                                            referencia: '',
                                        },
                                    ])
                                }
                                className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
                            >
                                <Plus size={14} /> Agregar aporte
                            </button>
                        </div>
                        {payments.map((pay, idx) => (
                            <div key={idx} className="grid grid-cols-1 sm:grid-cols-4 gap-2 items-center">
                                <input
                                    type="number"
                                    min={1}
                                    placeholder="Importe"
                                    value={pay.monto}
                                    onChange={(e) =>
                                        setPayments((prev) => prev.map((r, i) => (i === idx ? { ...r, monto: e.target.value } : r)))
                                    }
                                    className="px-3 py-2 rounded-xl border border-input bg-background text-sm"
                                />
                                <select
                                    value={pay.medio_de_pago}
                                    onChange={(e) =>
                                        setPayments((prev) => prev.map((r, i) => (i === idx ? { ...r, medio_de_pago: e.target.value } : r)))
                                    }
                                    className="px-3 py-2 rounded-xl border border-input bg-background text-sm"
                                >
                                    <option value="efectivo">Efectivo</option>
                                    <option value="transferencia_galicia">Transferencia Galicia</option>
                                    <option value="transferencia_mercadopago">Mercado Pago</option>
                                    <option value="otro">Otro</option>
                                </select>
                                <input
                                    type="text"
                                    placeholder="Referencia"
                                    value={pay.referencia}
                                    onChange={(e) =>
                                        setPayments((prev) => prev.map((r, i) => (i === idx ? { ...r, referencia: e.target.value } : r)))
                                    }
                                    className="px-3 py-2 rounded-xl border border-input bg-background text-sm"
                                />
                                <button
                                    type="button"
                                    onClick={() => setPayments((prev) => prev.filter((_, i) => i !== idx))}
                                    className="p-2 text-muted-foreground hover:text-destructive justify-self-start"
                                >
                                    <Trash2 size={15} />
                                </button>
                            </div>
                        ))}
                    </div>

                    {/* Justificación y Evidencia */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                            <label className="block text-xs font-semibold text-foreground mb-1">Motivo / Justificación *</label>
                            <textarea
                                rows={2}
                                value={reason}
                                onChange={(e) => setReason(e.target.value)}
                                placeholder="Ej: Entrega presencial registrada en cuaderno físico..."
                                className="w-full px-3 py-2 rounded-xl border border-input bg-background text-sm"
                                required
                            />
                        </div>
                        <div>
                            <label className="block text-xs font-semibold text-foreground mb-1">Referencia documental / Evidencia *</label>
                            <input
                                type="text"
                                value={evidenceRef}
                                onChange={(e) => setEvidenceRef(e.target.value)}
                                placeholder="Ej: Cuaderno pág. 42 / Comprobante #..."
                                className="w-full px-3 py-2 rounded-xl border border-input bg-background text-sm"
                                required
                            />
                            <input
                                type="text"
                                value={notas}
                                onChange={(e) => setNotas(e.target.value)}
                                placeholder="Notas internas opcionales"
                                className="w-full mt-2 px-3 py-1.5 rounded-xl border border-input bg-background text-xs"
                            />
                        </div>
                    </div>

                    {/* Confirmación explícita */}
                    <label className="flex items-start gap-2.5 p-3 rounded-xl border border-border bg-muted/30 cursor-pointer text-xs">
                        <input
                            type="checkbox"
                            checked={confirmOccurred}
                            onChange={(e) => setConfirmOccurred(e.target.checked)}
                            className="mt-0.5"
                            required
                        />
                        <span className="font-medium text-foreground">
                            Confirmo expresamente que la entrega física ya ocurrió en la realidad y autorizo el registro auditado con descuento de stock.
                        </span>
                    </label>

                    <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-border">
                        <button
                            type="button"
                            disabled={submitting}
                            onClick={onClose}
                            className="px-4 py-2 rounded-xl text-sm font-semibold border border-border hover:bg-muted text-muted-foreground"
                        >
                            Cancelar
                        </button>
                        <button
                            type="submit"
                            disabled={submitting || !confirmOccurred}
                            className="px-4 py-2 rounded-xl text-sm font-semibold bg-amber-600 hover:bg-amber-700 text-white disabled:opacity-50"
                        >
                            {submitting ? 'Registrando...' : 'Confirmar entrega regularizada'}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}
