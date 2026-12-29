import React, { useState, useEffect, useRef } from 'react';
import { StoreService } from '@/services/storeService';
import { useAuth } from '@/context/AuthContext';
import { OrderItem, OrderStatus, OrderType, Producto, PagoConcepto } from '@/types';
import { isOilProduct, resolveOrderTotal } from '@/app/lib/order-pricing';
import { isOrderStateConflictError } from '@/app/lib/order-state-errors';
import { parseMonthlyLimitExceededMessage } from '@/app/lib/monthly-dispensation';
import { X, Plus, Trash2, ShieldAlert, Loader2, Landmark, CreditCard, Coins, Gift, AlertTriangle, CheckCircle2 } from 'lucide-react';

interface LimitExceededDetails {
    effectiveLimitGrams: number;
    dispensedGrams: number;
    orderFlowerGrams: number;
    projectedDispensedGrams: number;
    excessGrams: number;
    availableGrams: number;
    monthLabel?: string;
}

interface PaymentLine {
    id: string;
    amount: number;
    method: 'transferencia_galicia' | 'mercadopago' | 'efectivo' | string;
    reference: string;
    concepto: PagoConcepto;
}

interface PaymentRegistrationModalProps {
    isOpen: boolean;
    onClose: () => void;
    onConfirm: (
        payments: Array<{ amount: number, method: string, reference?: string, concepto: string }>,
        isDonation: boolean,
        donationReason?: string,
        commandId?: string
    ) => Promise<void>;
    onOrderStateConflict?: () => Promise<void> | void;
    onRegularized?: () => Promise<void> | void;
    orderId?: string;
    socioId?: string;
    targetStatus?: 'entregado' | 'retirado';
    orderItems: OrderItem[];
    socioName: string;
    orderSummary?: {
        estado?: OrderStatus;
        tipoPedido?: OrderType;
        fechaRetiroPreferida?: string;
        franjaHoraria?: string;
        entrega_estimada?: string;
        direccionEntrega?: string;
        localidad?: string;
        total?: number;
    };
}

const parsePaymentAmount = (rawValue: string): number => {
    const value = rawValue.trim().replace(/[^\d,.-]/g, '');
    if (!value) return 0;

    const lastComma = value.lastIndexOf(',');
    const lastDot = value.lastIndexOf('.');
    const lastSeparator = Math.max(lastComma, lastDot);
    const separator = lastSeparator === -1 ? '' : value[lastSeparator];
    const digitsAfterSeparator = lastSeparator === -1 ? 0 : value.length - lastSeparator - 1;
    const decimalSeparator = digitsAfterSeparator > 0 && digitsAfterSeparator <= 2 ? separator : '';

    const normalized = decimalSeparator === ','
        ? value.replace(/\./g, '').replace(',', '.')
        : decimalSeparator === '.'
            ? value.replace(/,/g, '')
            : value.replace(/[.,]/g, '');

    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
};

export default function PaymentRegistrationModal({
    isOpen,
    onClose,
    onConfirm,
    onRegularized,
    orderId,
    socioId,
    targetStatus,
    orderItems,
    socioName,
    orderSummary,
    onOrderStateConflict
}: PaymentRegistrationModalProps) {
    const { user, session } = useAuth();
    const isAdmin = String(user?.rol || '').trim().toLowerCase() === 'admin';
    const [products, setProducts] = useState<Producto[]>([]);
    const [loadingProducts, setLoadingProducts] = useState(true);
    const [submitting, setSubmitting] = useState(false);
    const attemptCommandIdsRef = useRef<Map<string, string>>(new Map());
    const [limitExceeded, setLimitExceeded] = useState<LimitExceededDetails | null>(null);
    const [limitDetailsError, setLimitDetailsError] = useState<string | null>(null);
    const [showRegularizeForm, setShowRegularizeForm] = useState(false);
    const [regConfirmed, setRegConfirmed] = useState(false);
    const [regDate, setRegDate] = useState('');
    const [regReason, setRegReason] = useState('');
    const [regEvidence, setRegEvidence] = useState('');
    const [regPaymentsPayload, setRegPaymentsPayload] = useState<Array<{ amount: number; method: string; reference?: string; concepto: string }>>([]);
    const [regIsBonificado, setRegIsBonificado] = useState(false);
    const [regError, setRegError] = useState<string | null>(null);
    const [regDupWarnings, setRegDupWarnings] = useState<Array<{ order_id: string; estado: string; fecha_entrega_efectiva: string; total?: number }>>([]);
    const [regDupReviewed, setRegDupReviewed] = useState(false);

    useEffect(() => {
        if (!showRegularizeForm || (!orderId && !socioId) || !regDate) {
            setRegDupWarnings([]);
            setRegDupReviewed(false);
            return;
        }
        const dt = new Date(regDate);
        if (Number.isNaN(dt.getTime())) return;
        let cancelled = false;
        const headers: Record<string, string> = {};
        if (session?.access_token) headers['Authorization'] = `Bearer ${session.access_token}`;
        const dupUrl = orderId
            ? `/api/admin/pedidos/${orderId}/regularize-physical-delivery?mode=check_duplicates&physical_delivered_at=${encodeURIComponent(dt.toISOString())}`
            : `/api/admin/pedidos/regularize-physical-delivery?socio_id=${encodeURIComponent(socioId!)}&physical_delivered_at=${encodeURIComponent(dt.toISOString())}`;
        fetch(dupUrl, {
            headers,
            credentials: 'include',
        })
            .then((r) => (r.ok ? r.json() : { duplicate_warnings: [] }))
            .then((d) => {
                if (!cancelled) {
                    setRegDupWarnings(Array.isArray(d?.duplicate_warnings) ? d.duplicate_warnings : []);
                    setRegDupReviewed(false);
                }
            })
            .catch(() => {});
        return () => { cancelled = true; };
    }, [showRegularizeForm, orderId, socioId, regDate, session?.access_token]);
    
    // Limits
    const [exceedsFlowers, setExceedsFlowers] = useState(false);
    const [exceedsGoteros, setExceedsGoteros] = useState(false);
    const [totalFlowersGrams, setTotalFlowersGrams] = useState(0);
    const [totalGoterosUnits, setTotalGoterosUnits] = useState(0);

    // Payments Form
    const [paymentMode, setPaymentMode] = useState<'aporte' | 'pendiente' | 'bonificado'>('aporte');
    const [bonificadoReason, setBonificadoReason] = useState('');
    const [paymentLines, setPaymentLines] = useState<PaymentLine[]>([
        {
            id: '1',
            amount: 0,
            method: 'transferencia_galicia',
            reference: '',
            concepto: 'aporte_sostenimiento'
        }
    ]);

    useEffect(() => {
        if (isOpen) {
            setLoadingProducts(true);
            StoreService.getProductos(true)
                .then((prods) => {
                    setProducts(prods);
                })
                .catch(err => console.error("Error loading products:", err))
                .finally(() => setLoadingProducts(false));
        } else {
            attemptCommandIdsRef.current.clear();
            setPaymentMode('aporte');
            setBonificadoReason('');
            setLimitExceeded(null);
            setLimitDetailsError(null);
            setShowRegularizeForm(false);
            setRegConfirmed(false);
            setRegReason('');
            setRegEvidence('');
            setRegError(null);
            setRegDupWarnings([]);
            setRegDupReviewed(false);
        }
    }, [isOpen]);

    useEffect(() => {
        if (products.length > 0 && orderItems.length > 0) {
            let flowers = 0;
            let goteros = 0;

            orderItems.forEach(item => {
                const prod = products.find(p => p.id === item.productoId);
                if (prod) {
                    if (isOilProduct(prod.tipo)) {
                        goteros += item.cantidad;
                    } else if (prod.tipo === 'flor') {
                        flowers += item.cantidad * (prod.peso_gramos || 1);
                    }
                }
            });

            setTotalFlowersGrams(flowers);
            setTotalGoterosUnits(goteros);
            setExceedsFlowers(flowers > 40);
            setExceedsGoteros(goteros > 6);
        }
    }, [products, orderItems]);

    if (!isOpen) return null;

    const addPaymentLine = () => {
        setPaymentLines(prev => [
            ...prev,
            {
                id: Date.now().toString(),
                amount: 0,
                method: 'transferencia_galicia',
                reference: '',
                concepto: 'aporte_sostenimiento'
            }
        ]);
    };

    const removePaymentLine = (id: string) => {
        if (paymentLines.length === 1) return;
        setPaymentLines(prev => prev.filter(line => line.id !== id));
    };

    const updateLine = (id: string, field: keyof PaymentLine, value: any) => {
        setPaymentLines(prev =>
            prev.map(line => (line.id === id ? { ...line, [field]: value } : line))
        );
    };

    const getStableCommandId = (signature: string): string => {
        const existing = attemptCommandIdsRef.current.get(signature);
        if (existing) return existing;
        const nextId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `${Date.now()}-0000-4000-8000-000000000000`;
        attemptCommandIdsRef.current.set(signature, nextId);
        return nextId;
    };

    const handleConfirm = async () => {
        if (submitting || exceedsFlowers || exceedsGoteros) return; // Prevent double-click & invalid limits
        
        setSubmitting(true);
        try {
            if (paymentMode === 'bonificado') {
                if (!bonificadoReason.trim()) {
                    alert("Por favor, ingresá el motivo del aporte bonificado.");
                    setSubmitting(false);
                    return;
                }
                const signature = JSON.stringify({ paymentMode: 'bonificado', bonificadoReason: bonificadoReason.trim() });
                const commandId = getStableCommandId(signature);
                // Donación / Bonificación expresamente autorizada
                await onConfirm([], true, bonificadoReason.trim(), commandId);
            } else if (paymentMode === 'pendiente') {
                const signature = JSON.stringify({ paymentMode: 'pendiente' });
                const commandId = getStableCommandId(signature);
                // Entrega sin aporte inicial: p_payments = [], sin bonificación ni cancelación automática
                await onConfirm([], false, undefined, commandId);
            } else {
                // Regular payment lines (completo o parcial)
                const validLines = paymentLines.filter(l => l.amount > 0);
                if (validLines.length === 0) {
                    alert("Por favor, cargá al menos un medio de pago con un monto mayor a cero.");
                    setSubmitting(false);
                    return;
                }
                const formatted = validLines.map(l => ({
                    amount: l.amount,
                    method: l.method,
                    reference: l.reference ? l.reference.trim() : undefined,
                    concepto: l.concepto
                }));
                const signature = JSON.stringify({ paymentMode: 'aporte', formatted });
                const commandId = getStableCommandId(signature);
                await onConfirm(formatted, false, undefined, commandId);
            }
            attemptCommandIdsRef.current.clear();
            setLimitExceeded(null);
            setShowRegularizeForm(false);
            onClose();
        } catch (error: any) {
            console.error("Error in PaymentRegistrationModal confirm:", error);
            if (error?.code === 'MONTHLY_LIMIT_EXCEEDED' || /MONTHLY_LIMIT_EXCEEDED/i.test(error?.message || '')) {
                let det: LimitExceededDetails | null =
                    error?.limitDetails || parseMonthlyLimitExceededMessage(error?.message);

                if (!det && socioId) {
                    try {
                        const headers: Record<string, string> = {};
                        if (session?.access_token) headers['Authorization'] = `Bearer ${session.access_token}`;
                        const res = await fetch(`/api/socios/${socioId}/monthly-dispensation`, {
                            headers,
                            credentials: 'include',
                        });
                        const summary = await res.json().catch(() => null);
                        if (!res.ok || !summary || typeof summary.limitGrams !== 'number' || typeof summary.dispensedGrams !== 'number') {
                            throw new Error(summary?.error || `Error ${res.status} al consultar el consumo mensual.`);
                        }
                        const effectiveLimitGrams = Number(summary.limitGrams);
                        const dispensedGrams = Number(summary.dispensedGrams);
                        const orderFlowerGrams = Number(totalFlowersGrams.toFixed(2));
                        const projectedDispensedGrams = Number((dispensedGrams + orderFlowerGrams).toFixed(2));
                        det = {
                            effectiveLimitGrams,
                            dispensedGrams,
                            orderFlowerGrams,
                            projectedDispensedGrams,
                            excessGrams: Number(Math.max(0, projectedDispensedGrams - effectiveLimitGrams).toFixed(2)),
                            availableGrams: Number(Math.max(0, effectiveLimitGrams - dispensedGrams).toFixed(2)),
                            monthLabel: summary.monthLabel,
                        };
                    } catch (fetchErr: any) {
                        setLimitDetailsError(
                            fetchErr?.message || 'No se pudo obtener el detalle real del consumo mensual del socio.'
                        );
                    }
                } else if (!det) {
                    setLimitDetailsError(
                        'No se pudo obtener el detalle real del consumo mensual del socio. Recargá el pedido o verificá tu sesión.'
                    );
                }

                if (det) {
                    setLimitDetailsError(null);
                }
                setLimitExceeded(det);
                setRegPaymentsPayload(
                    paymentMode === 'aporte'
                        ? paymentLines.filter(l => l.amount > 0).map(l => ({ amount: l.amount, method: l.method, reference: l.reference?.trim() || undefined, concepto: l.concepto }))
                        : []
                );
                setRegIsBonificado(paymentMode === 'bonificado');
                const nowLocal = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
                setRegDate(nowLocal);
                setRegError(null);
                return;
            }
            alert(error?.message || "Hubo un error al confirmar la entrega.");
            if (isOrderStateConflictError(error)) {
                attemptCommandIdsRef.current.clear();
                try {
                    await onOrderStateConflict?.();
                } finally {
                    onClose();
                }
            }
        } finally {
            setSubmitting(false);
        }
    };

    const totalAporte = paymentLines.reduce((acc, l) => acc + (l.amount || 0), 0);

    const handleRegularizeSubmit = async () => {
        if ((!orderId && !socioId) || !isAdmin || submitting) return;
        setRegError(null);
        if (!regConfirmed) {
            setRegError('Debe confirmar expresamente que la entrega física ya ocurrió.');
            return;
        }
        if (!regDate || new Date(regDate).getTime() > Date.now()) {
            setRegError('Debe ingresar una fecha real de entrega válida y no futura.');
            return;
        }
        if (regReason.trim().length < 5) {
            setRegError('El motivo de regularización es obligatorio (mínimo 5 caracteres).');
            return;
        }
        if (regEvidence.trim().length < 3) {
            setRegError('La referencia documental o evidencia es obligatoria.');
            return;
        }
        if (regDupWarnings.length > 0 && !regDupReviewed) {
            setRegError('Se detectaron entregas coincidentes; debe confirmar expresamente que revisó y no es duplicado.');
            return;
        }

        setSubmitting(true);
        try {
            const headers: Record<string, string> = { 'Content-Type': 'application/json' };
            if (session?.access_token) headers['Authorization'] = `Bearer ${session.access_token}`;

            const resolvedTarget = orderSummary?.tipoPedido === 'retiro_sede'
                ? 'retirado'
                : orderSummary?.tipoPedido === 'delivery'
                ? 'entregado'
                : (targetStatus || 'entregado');
            const resolvedTipoPedido = orderSummary?.tipoPedido || (resolvedTarget === 'retirado' ? 'retiro_sede' : 'delivery');
            const cmdId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
                ? crypto.randomUUID()
                : `${Date.now()}-0000-4000-8000-000000000000`;

            const endpoint = orderId
                ? `/api/admin/pedidos/${orderId}/regularize-physical-delivery`
                : `/api/admin/pedidos/regularize-physical-delivery`;

            const bodyPayload = orderId
                ? {
                      confirm_occurred: true,
                      target_status: resolvedTarget,
                      physical_delivered_at: new Date(regDate).toISOString(),
                      reason: regReason.trim(),
                      evidence_ref: regEvidence.trim(),
                      command_id: cmdId,
                      payments: regPaymentsPayload,
                      is_bonificado: regIsBonificado,
                      duplicate_reviewed: regDupReviewed,
                  }
                : {
                      socio_id: socioId,
                      tipo_pedido: resolvedTipoPedido,
                      target_status: resolvedTarget,
                      items: orderItems.map((it) => ({
                          productoId: it.productoId,
                          cantidad: Number(it.cantidad || 1),
                      })),
                      physical_delivered_at: new Date(regDate).toISOString(),
                      reason: regReason.trim(),
                      evidence_ref: regEvidence.trim(),
                      confirm_occurred: true,
                      command_id: cmdId,
                      payments: regIsBonificado ? [] : regPaymentsPayload,
                      duplicate_reviewed: regDupReviewed,
                  };

            const res = await fetch(endpoint, {
                method: 'POST',
                headers,
                credentials: 'include',
                body: JSON.stringify(bodyPayload),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                setRegError(data.error || 'No se pudo registrar la entrega realizada.');
                return;
            }
            setLimitExceeded(null);
            setShowRegularizeForm(false);
            await onRegularized?.();
            onClose();
        } catch (err: any) {
            setRegError(err?.message || 'Error al registrar regularización.');
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[150] flex items-center justify-center p-4">
            <div className="bg-card w-full max-w-xl rounded-2xl shadow-2xl border border-border overflow-hidden flex flex-col max-h-[90vh]">
                
                {/* Header */}
                <div className="bg-muted/40 p-5 border-b border-border flex justify-between items-center">
                    <div>
                        <h3 className="text-lg font-black text-foreground">Registrar Entrega y Aportes</h3>
                        <p className="text-xs text-muted-foreground mt-0.5">Socio: <strong className="text-primary font-bold">{socioName}</strong></p>
                    </div>
                    <button onClick={onClose} disabled={submitting} className="p-1.5 hover:bg-muted rounded-lg text-muted-foreground transition-colors">
                        <X size={18} />
                    </button>
                </div>

                {/* Content */}
                <div className="p-6 overflow-y-auto space-y-6 flex-1">
                    {(limitExceeded || limitDetailsError) && (
                        <div className="bg-amber-50 dark:bg-amber-950/25 border border-amber-300 dark:border-amber-800 p-4 rounded-xl space-y-4">
                            <div className="flex gap-3 items-start">
                                <AlertTriangle className="shrink-0 text-amber-600 dark:text-amber-400 mt-0.5" size={22} />
                                <div className="space-y-1 flex-1">
                                    <h4 className="text-sm font-black text-amber-900 dark:text-amber-200">
                                        Límite mensual interno superado
                                    </h4>
                                    <p className="text-xs text-amber-800 dark:text-amber-300 leading-relaxed">
                                        No es posible autorizar una nueva entrega porque excede el límite mensual vigente. Si esta entrega física <strong>ya ocurrió realmente</strong>, podés documentarla abajo.
                                    </p>
                                </div>
                            </div>

                            {limitExceeded ? (
                                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 bg-background/80 p-3 rounded-lg border border-amber-200 dark:border-amber-900/60 text-xs">
                                    <div>
                                        <div className="text-[11px] text-muted-foreground">Límite efectivo</div>
                                        <div className="font-bold text-foreground">{limitExceeded.effectiveLimitGrams} g</div>
                                    </div>
                                    <div>
                                        <div className="text-[11px] text-muted-foreground">Dispensado en el mes</div>
                                        <div className="font-bold text-foreground">{limitExceeded.dispensedGrams} g</div>
                                    </div>
                                    <div>
                                        <div className="text-[11px] text-muted-foreground">Cantidad del pedido</div>
                                        <div className="font-bold text-foreground">{limitExceeded.orderFlowerGrams} g</div>
                                    </div>
                                    <div>
                                        <div className="text-[11px] text-muted-foreground">Total resultante</div>
                                        <div className="font-bold text-amber-700 dark:text-amber-300">{limitExceeded.projectedDispensedGrams} g</div>
                                    </div>
                                    <div>
                                        <div className="text-[11px] text-muted-foreground">Exceso sobre límite</div>
                                        <div className="font-bold text-red-600 dark:text-red-400">+{limitExceeded.excessGrams} g</div>
                                    </div>
                                    <div>
                                        <div className="text-[11px] text-muted-foreground">Saldo disponible</div>
                                        <div className="font-bold text-foreground">{limitExceeded.availableGrams} g</div>
                                    </div>
                                </div>
                            ) : (
                                <div className="bg-red-50 dark:bg-red-950/30 border border-red-300 dark:border-red-800 p-3 rounded-lg text-xs text-red-800 dark:text-red-200 font-medium">
                                    {limitDetailsError}
                                </div>
                            )}

                            {!isAdmin && (
                                <div className="text-xs text-amber-900 dark:text-amber-200 bg-background/70 border border-amber-200 dark:border-amber-900/60 p-2.5 rounded-lg">
                                    Solo un administrador activo puede registrar la regularización de una entrega física ya realizada.
                                </div>
                            )}

                            {isAdmin && !orderId && !socioId && (
                                <div className="text-xs text-amber-900 dark:text-amber-200 bg-background/70 border border-amber-200 dark:border-amber-900/60 p-2.5 rounded-lg">
                                    El pedido aún no tiene socio ni identificador asignado para regularizar.
                                </div>
                            )}

                            {isAdmin && (orderId || socioId) && (
                                <div className="pt-1 space-y-3">
                                    {!showRegularizeForm ? (
                                        <button
                                            type="button"
                                            onClick={() => setShowRegularizeForm(true)}
                                            className="w-full py-2.5 px-4 rounded-xl border border-amber-500/60 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold transition-colors"
                                        >
                                            Registrar entrega ya realizada
                                        </button>
                                    ) : (
                                        <div className="space-y-3 bg-background p-4 rounded-xl border border-border">
                                            <div className="text-xs font-bold text-foreground">
                                                Regularización documental de entrega física ya realizada
                                            </div>
                                            <label className="flex items-start gap-2 text-xs cursor-pointer">
                                                <input
                                                    type="checkbox"
                                                    checked={regConfirmed}
                                                    onChange={(e) => setRegConfirmed(e.target.checked)}
                                                    className="mt-0.5"
                                                />
                                                <span>Confirmo expresamente que la entrega física de este pedido ya ocurrió y no autoriza entregas futuras.</span>
                                            </label>
                                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                                <div>
                                                    <label className="block text-[11px] font-semibold text-muted-foreground mb-1">Fecha real de entrega</label>
                                                    <input
                                                        type="datetime-local"
                                                        value={regDate}
                                                        max={new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16)}
                                                        onChange={(e) => setRegDate(e.target.value)}
                                                        className="w-full px-3 py-1.5 text-xs rounded-lg border border-border bg-background"
                                                    />
                                                </div>
                                                <div>
                                                    <label className="block text-[11px] font-semibold text-muted-foreground mb-1">Administrador responsable</label>
                                                    <input
                                                        type="text"
                                                        readOnly
                                                        value={`${user?.nombre || ''} ${user?.apellido || ''}`.trim() || 'Administrador'}
                                                        className="w-full px-3 py-1.5 text-xs rounded-lg border border-border bg-muted/40 text-muted-foreground"
                                                    />
                                                </div>
                                            </div>
                                            <div>
                                                <label className="block text-[11px] font-semibold text-muted-foreground mb-1">Referencia documental / evidencia *</label>
                                                <input
                                                    type="text"
                                                    value={regEvidence}
                                                    onChange={(e) => setRegEvidence(e.target.value)}
                                                    placeholder="Ej: Cuaderno físico pág. 42 / Remito firmado #108"
                                                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-border bg-background"
                                                />
                                            </div>
                                            <div>
                                                <label className="block text-[11px] font-semibold text-muted-foreground mb-1">Motivo de regularización *</label>
                                                <textarea
                                                    rows={2}
                                                    value={regReason}
                                                    onChange={(e) => setRegReason(e.target.value)}
                                                    placeholder="Describí por qué se registra esta entrega realizada..."
                                                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-border bg-background"
                                                />
                                            </div>
                                            {regDupWarnings.length > 0 && (
                                                <div className="bg-red-50 dark:bg-red-950/30 border border-red-300 dark:border-red-800 p-3 rounded-lg space-y-2 text-xs text-red-900 dark:text-red-200">
                                                    <div className="font-bold">Posible entrega duplicada detectada (±24 h):</div>
                                                    <ul className="list-disc pl-4 space-y-0.5 text-[11px]">
                                                        {regDupWarnings.map((w) => (
                                                            <li key={w.order_id}>
                                                                Pedido {w.order_id.slice(0, 8)}… ({w.estado}) — {new Date(w.fecha_entrega_efectiva).toLocaleString('es-AR')}
                                                            </li>
                                                        ))}
                                                    </ul>
                                                    <label className="flex items-start gap-2 cursor-pointer font-semibold">
                                                        <input
                                                            type="checkbox"
                                                            checked={regDupReviewed}
                                                            onChange={(e) => setRegDupReviewed(e.target.checked)}
                                                            className="mt-0.5"
                                                        />
                                                        <span>Revisé las entregas coincidentes y confirmo que corresponden a entregas distintas.</span>
                                                    </label>
                                                </div>
                                            )}
                                            {regError && (
                                                <div className="text-xs text-red-600 dark:text-red-400 font-medium">{regError}</div>
                                            )}
                                            <div className="flex gap-2 justify-end">
                                                <button
                                                    type="button"
                                                    onClick={() => setShowRegularizeForm(false)}
                                                    disabled={submitting}
                                                    className="px-3 py-1.5 text-xs rounded-lg border border-border hover:bg-muted"
                                                >
                                                    Cancelar
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={handleRegularizeSubmit}
                                                    disabled={submitting}
                                                    className="px-4 py-1.5 text-xs rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-bold flex items-center gap-1.5"
                                                >
                                                    {submitting ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                                                    Confirmar regularización
                                                </button>
                                            </div>
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    )}
                    
                    {/* Legal limits check */}
                    {loadingProducts ? (
                        <div className="text-center py-4 text-xs text-muted-foreground">Validando límites legales de transporte...</div>
                    ) : (
                        (exceedsFlowers || exceedsGoteros) && (
                            <div className="bg-red-50 dark:bg-red-950/20 border border-red-200 dark:border-red-900/50 p-4 rounded-xl flex gap-3 text-red-800 dark:text-red-300">
                                <ShieldAlert className="shrink-0 text-red-600 dark:text-red-400" size={24} />
                                <div className="space-y-1">
                                    <h4 className="text-xs font-black uppercase tracking-wider">Límite Legal de Transporte Excedido</h4>
                                    <p className="text-xs leading-relaxed">
                                        De acuerdo a la Res. 800/2021, el porte individual no puede superar los **40 g de flores secas** o **6 goteros de 30 ml** por remito.
                                    </p>
                                    <div className="text-xs mt-1.5 bg-red-100/50 dark:bg-red-950/50 p-2 rounded-lg font-medium space-y-0.5">
                                        {exceedsFlowers && <div> Flores en pedido: <span className="font-bold">{totalFlowersGrams} g</span> (Límite: 40 g)</div>}
                                        {exceedsGoteros && <div> Goteros en pedido: <span className="font-bold">{totalGoterosUnits} u</span> (Límite: 6 u)</div>}
                                    </div>
                                    <p className="text-[11px] mt-2 italic font-semibold">
                                        Acción Requerida: Por favor, cancelá la confirmación y utilizá las funciones de edición/duplicación para dividir esta entrega en remitos/pedidos independientes.
                                    </p>
                                </div>
                            </div>
                        )
                    )}

                    {/* Order summary box */}
                    {(() => {
                        const productsById = new Map(products.map(p => [p.id, p]));
                        const expectedAporte = resolveOrderTotal(
                            { total: orderSummary?.total, items: orderItems },
                            productsById
                        );
                        return (
                            <div className="bg-muted/30 p-4 rounded-xl border border-border/80 space-y-3">
                                {orderSummary && (
                                    <div className="grid grid-cols-2 gap-2 pb-2.5 border-b border-border/60 text-xs">
                                        <div>
                                            <span className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground block">Modalidad</span>
                                            <span className="font-semibold text-foreground">
                                                {orderSummary.tipoPedido === 'retiro_sede' ? 'Retiro en Sede' : 'Delivery'}
                                            </span>
                                        </div>
                                        <div>
                                            <span className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground block">Fecha y Horario</span>
                                            <span className="font-semibold text-foreground">
                                                {orderSummary.tipoPedido === 'retiro_sede'
                                                    ? `${orderSummary.fechaRetiroPreferida || 'A coordinar'}${orderSummary.franjaHoraria ? ` · ${orderSummary.franjaHoraria}` : ''}`
                                                    : (orderSummary.entrega_estimada || orderSummary.localidad || 'A coordinar')}
                                            </span>
                                        </div>
                                    </div>
                                )}
                                {(orderSummary?.estado === 'pendiente' || orderSummary?.estado === 'en_preparacion') && (
                                    <div className="text-[11px] bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/50 text-amber-900 dark:text-amber-200 px-3 py-2 rounded-lg font-medium">
                                        Entrega directa desde estado <strong>{orderSummary.estado === 'pendiente' ? 'Pendiente' : 'En preparación'}</strong>: al confirmar se aprobará y finalizará el pedido de forma atómica.
                                    </div>
                                )}
                                <div>
                                    <span className="text-[10px] font-black text-muted-foreground uppercase tracking-wider block mb-2">Detalle de Dispensas del Pedido</span>
                                    <div className="text-xs font-semibold text-foreground space-y-1.5">
                                        {orderItems.map((item, idx) => (
                                            <div key={idx} className="flex justify-between">
                                                <span>{item.productoNombre || (item as any).nombre || (item.productoId ? `Producto no identificado (${item.productoId.slice(0, 8)})` : 'Producto no identificado')}</span>
                                                <span className="text-muted-foreground">x{item.cantidad}</span>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                                <div className="flex items-center justify-between pt-2.5 border-t border-border/60 text-xs">
                                    <span className="font-bold text-muted-foreground uppercase tracking-wider">Aporte correspondiente</span>
                                    <span className="text-sm font-black text-primary">
                                        {expectedAporte > 0 ? `$${expectedAporte.toLocaleString('es-AR')}` : 'A definir'}
                                    </span>
                                </div>
                            </div>
                        );
                    })()}

                    {/* Payment/Pending/Bonification Option Select */}
                    {!(exceedsFlowers || exceedsGoteros) && (
                        <div className="space-y-4">
                            <div className="grid grid-cols-1 gap-2">
                                <label className={`flex items-start gap-2.5 cursor-pointer p-3 rounded-xl border transition-colors ${paymentMode === 'aporte' ? 'bg-primary/5 border-primary/40' : 'bg-muted/20 hover:bg-muted/40'}`}>
                                    <input
                                        type="radio"
                                        name="paymentResolutionMode"
                                        className="mt-0.5 w-4 h-4 text-primary focus:ring-primary"
                                        checked={paymentMode === 'aporte'}
                                        onChange={() => setPaymentMode('aporte')}
                                    />
                                    <div className="text-xs">
                                        <strong className="text-foreground font-black block">Registrar aporte ahora (completo o parcial)</strong>
                                        <span className="text-muted-foreground block text-[11px] mt-0.5">Carga uno o más medios de pago recibidos en el acto de entrega.</span>
                                    </div>
                                </label>

                                <label className={`flex items-start gap-2.5 cursor-pointer p-3 rounded-xl border transition-colors ${paymentMode === 'pendiente' ? 'bg-amber-500/10 border-amber-500/40' : 'bg-muted/20 hover:bg-muted/40'}`}>
                                    <input
                                        type="radio"
                                        name="paymentResolutionMode"
                                        className="mt-0.5 w-4 h-4 text-amber-600 focus:ring-amber-600"
                                        checked={paymentMode === 'pendiente'}
                                        onChange={() => setPaymentMode('pendiente')}
                                    />
                                    <div className="text-xs">
                                        <strong className="text-foreground font-black block">Entregar sin aporte inicial (Pendiente de cobro posterior)</strong>
                                        <span className="text-muted-foreground block text-[11px] mt-0.5">Confirma la entrega sin registrar pagos ni bonificación; el aporte queda pendiente para registro posterior.</span>
                                    </div>
                                </label>

                                <label className={`flex items-start gap-2.5 cursor-pointer p-3 rounded-xl border transition-colors ${paymentMode === 'bonificado' ? 'bg-primary/5 border-primary/40' : 'bg-muted/20 hover:bg-muted/40'}`}>
                                    <input
                                        type="radio"
                                        name="paymentResolutionMode"
                                        className="mt-0.5 w-4 h-4 text-primary focus:ring-primary"
                                        checked={paymentMode === 'bonificado'}
                                        onChange={() => setPaymentMode('bonificado')}
                                    />
                                    <div className="text-xs">
                                        <strong className="text-foreground font-black block">Aporte institucional bonificado (Sin cargo)</strong>
                                        <span className="text-muted-foreground block text-[11px] mt-0.5">Marcar únicamente si esta entrega cuenta con autorización expresa de bonificación por razones extraordinarias.</span>
                                    </div>
                                </label>
                            </div>

                            {paymentMode === 'bonificado' ? (
                                /* Bonificación Reason */
                                <div className="space-y-1.5 animate-in fade-in duration-200">
                                    <label className="text-xs font-bold text-muted-foreground uppercase tracking-wider block flex items-center gap-1.5">
                                        <Gift size={14} className="text-primary" />
                                        Motivo del aporte bonificado (Requerido)
                                    </label>
                                    <textarea
                                        placeholder="Ej: Paciente bajo tratamiento médico prioritario autorizado por Comisión Directiva."
                                        required
                                        value={bonificadoReason}
                                        onChange={e => setBonificadoReason(e.target.value)}
                                        rows={3}
                                        className="w-full p-3 rounded-xl border border-input bg-background text-sm focus:ring-2 focus:ring-primary focus:outline-none"
                                    />
                                </div>
                            ) : paymentMode === 'pendiente' ? (
                                /* Entrega sin aporte inicial */
                                <div className="p-4 rounded-xl border border-amber-200 dark:border-amber-900/50 bg-amber-50/70 dark:bg-amber-950/20 text-xs text-amber-900 dark:text-amber-200 space-y-1 animate-in fade-in duration-200">
                                    <strong className="font-black block">Entrega sin aporte inicial</strong>
                                    <p>No se creará ningún registro de pago ni se marcará bonificación. El saldo no se considera cancelado y el aporte deberá registrarse posteriormente.</p>
                                </div>
                            ) : (
                                /* Regular Payment lines */
                                <div className="space-y-4 animate-in fade-in duration-200">
                                    <div className="flex justify-between items-center">
                                        <span className="text-xs font-black text-muted-foreground uppercase tracking-wider block">Desglose de Aportes</span>
                                        <button
                                            type="button"
                                            onClick={addPaymentLine}
                                            className="text-xs font-bold text-primary hover:text-primary/95 flex items-center gap-1"
                                        >
                                            <Plus size={14} />
                                            Añadir medio de pago
                                        </button>
                                    </div>

                                    <div className="space-y-3">
                                        {paymentLines.map((line, idx) => (
                                            <div key={line.id} className="p-4 bg-muted/20 border rounded-xl flex flex-col md:flex-row gap-3 items-start md:items-center relative">
                                                {paymentLines.length > 1 && (
                                                    <button
                                                        type="button"
                                                        onClick={() => removePaymentLine(line.id)}
                                                        className="absolute top-2 right-2 md:relative md:top-0 md:right-0 p-1.5 text-red-500 hover:bg-red-50 rounded-lg"
                                                    >
                                                        <Trash2 size={16} />
                                                    </button>
                                                )}

                                                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 w-full flex-1">
                                                    {/* Concept */}
                                                    <div className="col-span-2 md:col-span-1">
                                                        <label className="text-[10px] font-bold text-muted-foreground block mb-1">Concepto</label>
                                                        <select
                                                            value={line.concepto}
                                                            onChange={e => updateLine(line.id, 'concepto', e.target.value)}
                                                            className="w-full p-2 text-xs border rounded-lg bg-background text-foreground"
                                                        >
                                                            <option value="aporte_sostenimiento">Aporte Cultivo</option>
                                                            <option value="cuota_social">Cuota Social</option>
                                                            <option value="donacion">Donación Extra</option>
                                                            <option value="otro">Otro</option>
                                                        </select>
                                                    </div>

                                                    {/* Method */}
                                                    <div className="col-span-2 md:col-span-1">
                                                        <label className="text-[10px] font-bold text-muted-foreground block mb-1">Medio de Pago</label>
                                                        <select
                                                            value={line.method}
                                                            onChange={e => updateLine(line.id, 'method', e.target.value)}
                                                            className="w-full p-2 text-xs border rounded-lg bg-background text-foreground"
                                                        >
                                                            <option value="transferencia_galicia">Galicia (Transf.)</option>
                                                            <option value="mercadopago">MercadoPago</option>
                                                            <option value="efectivo">Efectivo</option>
                                                        </select>
                                                    </div>

                                                    {/* Amount */}
                                                    <div>
                                                        <label className="text-[10px] font-bold text-muted-foreground block mb-1">Monto ($)</label>
                                                        <input
                                                            type="text"
                                                            inputMode="decimal"
                                                            min="1"
                                                            placeholder="0"
                                                            value={line.amount || ''}
                                                            onChange={e => updateLine(line.id, 'amount', parsePaymentAmount(e.target.value))}
                                                            className="w-full p-2 text-xs border rounded-lg bg-background text-foreground"
                                                        />
                                                    </div>

                                                    {/* Reference */}
                                                    <div>
                                                        <label className="text-[10px] font-bold text-muted-foreground block mb-1">Referencia / Comprobante</label>
                                                        <input
                                                            type="text"
                                                            placeholder="Ej: Galicia 124"
                                                            value={line.reference}
                                                            onChange={e => updateLine(line.id, 'reference', e.target.value)}
                                                            className="w-full p-2 text-xs border rounded-lg bg-background text-foreground"
                                                        />
                                                    </div>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                    
                                    {/* Total Box */}
                                    <div className="bg-primary/5 p-4 rounded-xl border border-primary/20 flex justify-between items-center text-sm font-bold text-primary">
                                        <span>Total Aportes a Registrar:</span>
                                        <span className="text-base font-black">${totalAporte.toLocaleString('es-AR')}</span>
                                    </div>
                                </div>
                            )}
                        </div>
                    )}
                </div>

                {/* Footer Buttons */}
                <div className="bg-muted/40 p-4 border-t border-border flex justify-end gap-3">
                    <button
                        type="button"
                        onClick={onClose}
                        disabled={submitting}
                        className="px-4 py-2 bg-transparent hover:bg-muted text-muted-foreground rounded-xl text-sm font-bold transition-colors disabled:opacity-50"
                    >
                        Cancelar
                    </button>
                    <button
                        type="button"
                        onClick={handleConfirm}
                        disabled={submitting || exceedsFlowers || exceedsGoteros}
                        className="btn-forest px-5 py-2 rounded-xl text-sm font-black transition-all shadow-md flex items-center justify-center gap-2"
                    >
                        {submitting ? (
                            <>
                                <Loader2 className="animate-spin" size={16} />
                                Procesando...
                            </>
                        ) : (
                            'Confirmar Entrega'
                        )}
                    </button>
                </div>

            </div>
        </div>
    );
}
