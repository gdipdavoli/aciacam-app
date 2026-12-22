"use client";

import React, { useEffect, useState } from 'react';
import { useRouter, useParams, useSearchParams, usePathname } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';
import { StoreService } from '@/services/storeService';
import { Pedido, Socio, OrderType } from '@/types';
import { ArrowLeft, CheckCircle, Clock, Package, ExternalLink, Send, Calendar, Bell } from 'lucide-react';

import { getStatusLabel, getNextStatusOptions, isFinalStatus, getQuickDeliveryTarget } from '@/helpers/orderHelpers';
import { NotificationService } from '@/services/notificationService';
import PaymentRegistrationModal from '@/app/components/admin/PaymentRegistrationModal';
import { isOilProduct, resolveOrderTotal } from '@/app/lib/order-pricing';
import { extractOrderDispensationUnits, MonthlyDispensationSummary } from '@/app/lib/monthly-dispensation';

export default function OrderDetailsPage() {
    const { user, session, loading: authLoading } = useAuth();
    const router = useRouter();
    const params = useParams();
    const id = params?.id as string;

    const searchParams = useSearchParams();
    const pathname = usePathname();

    const [order, setOrder] = useState<Pedido | null>(null);
    const [socio, setSocio] = useState<Socio | null>(null);
    const [loading, setLoading] = useState(true);
    const [isEditing, setIsEditing] = useState(searchParams?.get('edit') === 'true');
    const [editedItems, setEditedItems] = useState<any[]>([]);
    const [allProducts, setAllProducts] = useState<any[]>([]);
    const [showAddProduct, setShowAddProduct] = useState(searchParams?.get('addProduct') === 'true');

    // Confirmation State
    const [pendingStatus, setPendingStatus] = useState<string | null>(searchParams?.get('pendingStatus') || null);
    const [regDetails, setRegDetails] = useState<any>(null);
    const [monthlySummary, setMonthlySummary] = useState<MonthlyDispensationSummary | null>(null);
    const [monthlySummaryError, setMonthlySummaryError] = useState<string | null>(null);

    useEffect(() => {
        if (!order?.socioId || !session?.access_token) return;
        let cancelled = false;
        fetch(`/api/socios/${order.socioId}/monthly-dispensation`, {
            headers: { Authorization: `Bearer ${session.access_token}` },
            credentials: 'include',
        })
            .then(async (r) => {
                const d = await r.json().catch(() => null);
                if (!r.ok || !d) throw new Error(d?.error || 'Error al consultar consumo mensual.');
                return d as MonthlyDispensationSummary;
            })
            .then((d) => {
                if (!cancelled) {
                    setMonthlySummary(d);
                    setMonthlySummaryError(null);
                }
            })
            .catch((e: any) => {
                if (!cancelled) setMonthlySummaryError(e?.message || 'Error al consultar consumo mensual.');
            });
        return () => { cancelled = true; };
    }, [order?.socioId, session?.access_token]);

    useEffect(() => {
        if (!order?.id || !(order as any).regularizado_fisicamente || String(user?.rol || '').toLowerCase() !== 'admin') {
            setRegDetails(null);
            return;
        }
        const headers: Record<string, string> = {};
        if (session?.access_token) headers['Authorization'] = `Bearer ${session.access_token}`;
        fetch(`/api/admin/pedidos/${order.id}/regularize-physical-delivery`, { headers, credentials: 'include' })
            .then((r) => (r.ok ? r.json() : null))
            .then((d) => { if (d?.regularization) setRegDetails(d.regularization); })
            .catch(() => {});
    }, [order?.id, (order as any)?.regularizado_fisicamente, user?.rol, session?.access_token]);
    const [showStatusConfirm, setShowStatusConfirm] = useState(searchParams?.get('statusConfirm') === 'true');
    const [showSaveConfirm, setShowSaveConfirm] = useState(searchParams?.get('saveConfirm') === 'true');
    const [showPaymentModal, setShowPaymentModal] = useState(false);

    // Delivery Assignment State
    const [isUpdatingDelivery, setIsUpdatingDelivery] = useState(false);
    const [editedEntregaEstimada, setEditedEntregaEstimada] = useState('');
    const [isSendingAppNotification, setIsSendingAppNotification] = useState(false);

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

    // Sync URL -> State on refresh/back
    useEffect(() => {
        const edit = searchParams?.get('edit') === 'true';
        const addProduct = searchParams?.get('addProduct') === 'true';
        const statusConfirm = searchParams?.get('statusConfirm') === 'true';
        const saveConfirm = searchParams?.get('saveConfirm') === 'true';
        const status = searchParams?.get('pendingStatus');

        if (edit !== isEditing) setIsEditing(edit);
        if (addProduct !== showAddProduct) setShowAddProduct(addProduct);
        if (statusConfirm !== showStatusConfirm) setShowStatusConfirm(statusConfirm);
        if (saveConfirm !== showSaveConfirm) setShowSaveConfirm(saveConfirm);
        if (status !== pendingStatus) setPendingStatus(status);
    }, [searchParams]);

    useEffect(() => {
        if (!authLoading) {
            if (!user || (user.rol !== 'admin' && user.rol !== 'staff')) {
                router.push('/');
                return;
            }

            // Load Order
            StoreService.getAllPedidos().then(async (allOrders) => {
                const foundOrder = allOrders.find(o => o.id === id);
                if (foundOrder) {
                    setOrder(foundOrder);
                    setEditedItems(foundOrder.items); // Init edit state
                    setEditedEntregaEstimada(foundOrder.entrega_estimada || '');
                    // Load Socio
                    const allSocios = await StoreService.getAllSocios();
                    const foundSocio = allSocios.find(s => s.id === foundOrder.socioId);
                    setSocio(foundSocio || null);
                }
                setLoading(false);
            });

            // Load Products for Editing
            StoreService.getProductos(true).then(setAllProducts);
        }
    }, [user, authLoading, router, id]);
    const handleStatusChangeRequest = (newStatus: string) => {
        if (order && isFinalStatus(order.estado)) {
            alert(`El pedido ya se encuentra en estado terminal '${order.estado}' y no admite modificaciones.`);
            return;
        }
        setPendingStatus(newStatus);
        setShowStatusConfirm(true);
        updateUrl({ statusConfirm: 'true', pendingStatus: newStatus });
    };

    const confirmStatusChange = async () => {
        if (order && pendingStatus) {
            if (pendingStatus === 'entregado' || pendingStatus === 'retirado') {
                const check = await StoreService.checkOrderBeforeDeliveryModal(order.id, order.estado);
                if (!check.ok) {
                    alert(check.reason);
                    setShowStatusConfirm(false);
                    setPendingStatus(null);
                    updateUrl({ statusConfirm: null, pendingStatus: null });
                    if (check.freshOrder) setOrder(check.freshOrder);
                    return;
                }
                if (check.statusChanged && check.message) {
                    alert(check.message);
                }
                setOrder(check.freshOrder);
                setShowPaymentModal(true);
                setShowStatusConfirm(false);
                updateUrl({ statusConfirm: null });
                return;
            }

            try {
                await StoreService.updatePedidoStatus(order.id, pendingStatus as any);
                setShowStatusConfirm(false);
                setPendingStatus(null);
                updateUrl({ statusConfirm: null, pendingStatus: null });
                router.push('/admin'); // Redirect to list
            } catch (error: any) {
                console.error("Error updating order status:", error);
                alert(error.message || "Hubo un error al cambiar el estado.");
                setShowStatusConfirm(false);
                setPendingStatus(null);
                updateUrl({ statusConfirm: null, pendingStatus: null });
            }
        }
    };

    const handlePaymentConfirm = async (
        payments: Array<{ amount: number, method: string, reference?: string, concepto: string }>,
        isDonation: boolean,
        donationReason?: string,
        commandId?: string
    ) => {
        if (!order || !pendingStatus || !user) return;

        const orderId = order.id;
        const actorId = session?.user?.id || user.auth_user_id || user.id;

        await StoreService.confirmOrderAndPayments(
            orderId,
            pendingStatus,
            payments,
            isDonation,
            donationReason,
            actorId,
            commandId
        );

        setShowPaymentModal(false);
        setPendingStatus(null);
        updateUrl({ statusConfirm: null, pendingStatus: null });
        router.push('/admin'); // Redirect to list
    };

    // Edit Logic
    const deleteItem = (idx: number) => {
        const newItems = [...editedItems];
        newItems.splice(idx, 1);
        setEditedItems(newItems);
    };

    const updateItemQuantity = (idx: number, change: number) => {
        const newItems = [...editedItems];
        const item = { ...newItems[idx] };
        item.cantidad = Math.max(1, item.cantidad + change);
        newItems[idx] = item;
        setEditedItems(newItems);
    };

    const addItemToOrder = (productId: string) => {
        const product = allProducts.find(p => p.id === productId);
        if (product) {
            setEditedItems([...editedItems, {
                productoId: product.id,
                productoNombre: product.nombre,
                cantidad: 1,
                precioUnitario: product.precio
            }]);
            setShowAddProduct(false);
            updateUrl({ addProduct: null });
        }
    };

    const saveOrderChanges = async () => {
        if (!order) return;
        try {
            const res = await StoreService.updatePedidoItems(order.id, editedItems);
            setOrder({ ...order, items: res.items, total: res.total });
            setEditedItems(res.items);
            setIsEditing(false);
            setShowSaveConfirm(false);
            updateUrl({ edit: null, saveConfirm: null });
        } catch (err: any) {
            alert(err?.message || 'Error al guardar cambios del pedido.');
        }
    };

    const handleUpdateDelivery = async () => {
        if (order) {
            setIsUpdatingDelivery(true);
            try {
                await StoreService.updatePedidoDelivery(order.id, {
                    entrega_estimada: editedEntregaEstimada
                });
                setOrder({ ...order, entrega_estimada: editedEntregaEstimada });
                alert("Programación de entrega actualizada");
            } catch (error) {
                console.error("Failed to update delivery", error);
                alert("Error al actualizar la entrega");
            } finally {
                setIsUpdatingDelivery(false);
            }
        }
    };

    const sendWhatsAppNotification = () => {
        if (!socio || !order) return;
        
        const message = `Hola ${socio.nombre}! Te informamos que tu pedido #${order.id.slice(-6)} de ACIACAM tiene una visita programada para el día/horario: ${editedEntregaEstimada || order.entrega_estimada}. ¡Muchas gracias!`;
        const encodedMessage = encodeURIComponent(message);
        const url = `https://wa.me/${socio.telefono.replace(/\D/g, '')}?text=${encodedMessage}`;
        window.open(url, '_blank');
    };

    const sendAppNotification = async () => {
        if (!socio || !order) return;
        setIsSendingAppNotification(true);
        try {
            await NotificationService.sendNotification({
                socioId: socio.id,
                titulo: "Entrega Programada",
                mensaje: `Tu pedido #${order.id.slice(-6)} tiene una visita programada para: ${editedEntregaEstimada || order.entrega_estimada}.`,
                tipo: 'delivery',
                metadata: { pedidoId: order.id },
                remitenteId: (user as any)?.socioId
            });
            alert("Notificación enviada a la App del socio");
        } catch (error) {
            console.error("Failed to send app notification", error);
            alert("Error al enviar notificación a la App");
        } finally {
            setIsSendingAppNotification(false);
        }
    };

    if (loading || authLoading) return <div style={{ padding: '2rem' }}>Cargando detalle...</div>;
    if (!order) return <div style={{ padding: '2rem' }}>Pedido no encontrado.</div>;

    const productsById = new Map(allProducts.map(p => [p.id, p]));
    const orderTotalAporte = resolveOrderTotal(order, productsById, 10000);

    return (
        <div className="max-w-4xl mx-auto pb-10 space-y-6">
            <button
                onClick={() => router.back()}
                className="inline-flex items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground transition-colors"
            >
                <ArrowLeft size={18} />
                Volver al listado
            </button>

            <div className="bg-card border border-border rounded-2xl p-6 shadow-sm">
                <div className="flex flex-col md:flex-row md:items-start justify-between gap-4">
                    <div>
                        <div className="flex items-center gap-2.5 flex-wrap">
                            <h1 className="text-2xl font-bold tracking-tight">Pedido #{order.id.slice(-6)}</h1>
                            <span className={`text-xs font-bold uppercase px-2.5 py-1 rounded-full ${
                                order.tipoPedido === 'retiro_sede'
                                    ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300'
                                    : 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300'
                            }`}>
                                {order.tipoPedido === 'retiro_sede' ? 'Retiro en Sede' : 'Delivery'}
                            </span>
                        </div>
                        <p className="text-sm text-muted-foreground mt-1">
                            Realizado el {new Date(order.fechaCreacion).toLocaleDateString()} a las {new Date(order.fechaCreacion).toLocaleTimeString()}
                        </p>
                    </div>

                    <div className="md:text-right">
                        <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-1.5">Estado Actual</div>
                        <div className="flex items-center gap-2 md:justify-end flex-wrap">
                            {(() => {
                                const quickTarget = getQuickDeliveryTarget(order.tipoPedido, order.estado);
                                if (!quickTarget) return null;
                                return (
                                    <button
                                        type="button"
                                        disabled={showPaymentModal}
                                        onClick={() => {
                                            setPendingStatus(quickTarget);
                                            setShowPaymentModal(true);
                                        }}
                                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-sm font-bold bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50 transition-colors shadow-xs"
                                        title={order.tipoPedido === 'retiro_sede' ? 'Registrar retiro y aporte' : 'Registrar entrega y aporte'}
                                    >
                                        <CheckCircle size={16} />
                                        <span>Entregar</span>
                                    </button>
                                );
                            })()}
                            <div className="relative inline-block w-full max-w-[200px]">
                        <select
                            value={order.estado}
                            onChange={(e) => handleStatusChangeRequest(e.target.value)}
                            disabled={isFinalStatus(order.estado)}
                            title={isFinalStatus(order.estado) ? "Los pedidos finalizados o cancelados no admiten cambios de estado" : undefined}
                            className={`w-full appearance-none px-4 py-2 pr-10 rounded-lg border border-input text-base font-medium focus:outline-none focus:ring-2 focus:ring-ring transition-colors ${
                                isFinalStatus(order.estado)
                                    ? 'opacity-60 cursor-not-allowed bg-muted/50 text-muted-foreground'
                                    : pendingStatus
                                    ? 'bg-amber-100 text-amber-900 border-amber-300 dark:bg-amber-900/30 dark:text-amber-100 dark:border-amber-700 cursor-pointer'
                                    : 'bg-background text-foreground cursor-pointer'
                                }`}
                        >
                            <option value="" disabled>{isFinalStatus(order.estado) ? 'Inmutable' : 'Cambiar...'}</option>
                            {getNextStatusOptions(order.tipoPedido, order.estado).map(opt => (
                                <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                </option>
                            ))}
                        </select>
                        <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center px-2 text-muted-foreground">
                            <svg className="fill-current h-4 w-4" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">
                                <path d="M9.293 12.95l.707.707L15.657 8l-1.414-1.414L10 10.828 5.757 6.586 4.343 8z" />
                            </svg>
                        </div>
                    </div>
                </div>
                </div>
                </div>

                {/* Resumen Prioritario UX-02: Socio, Modalidad, Horario y Aporte */}
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3 mt-5 pt-5 border-t border-border/60">
                    <div className="rounded-xl bg-muted/30 p-3">
                        <div className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">Socio</div>
                        <div className="font-semibold text-sm mt-0.5">{socio ? `${socio.nombre} ${socio.apellido}` : 'No disponible'}</div>
                        {socio?.dni && <div className="text-xs text-muted-foreground">DNI {socio.dni}</div>}
                    </div>
                    <div className="rounded-xl bg-muted/30 p-3">
                        <div className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">Modalidad</div>
                        <div className="font-semibold text-sm mt-0.5">{order.tipoPedido === 'retiro_sede' ? 'Retiro en Sede' : 'Delivery'}</div>
                        {order.tipoPedido === 'delivery' && order.localidad && (
                            <div className="text-xs text-muted-foreground truncate">{order.localidad}</div>
                        )}
                    </div>
                    <div className="rounded-xl bg-muted/30 p-3">
                        <div className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">Fecha y Horario</div>
                        {order.tipoPedido === 'retiro_sede' ? (
                            <>
                                <div className="font-semibold text-sm mt-0.5">{order.fechaRetiroPreferida || 'A coordinar'}</div>
                                <div className="text-xs text-muted-foreground">{order.franjaHoraria || 'Sin franja'}</div>
                            </>
                        ) : (
                            <div className="font-semibold text-sm mt-0.5">{order.entrega_estimada || 'Pendiente de programar'}</div>
                        )}
                    </div>
                    <div className="rounded-xl bg-muted/30 p-3">
                        <div className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">Aporte</div>
                        <div className="font-bold text-sm mt-0.5 text-primary">
                            {orderTotalAporte > 0 ? `$${orderTotalAporte.toLocaleString('es-AR')}` : 'A calcular'}
                        </div>
                        <div className="text-xs text-muted-foreground">{order.items.length} {order.items.length === 1 ? 'ítem' : 'ítems'}</div>
                    </div>
                </div>
            </div>

            {/* ... (sections same) ... */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: '1.5rem' }}>

                {(order as any).regularizado_fisicamente && (
                    <section style={{
                        backgroundColor: 'rgba(245, 158, 11, 0.08)',
                        borderRadius: 'var(--radius)',
                        border: '1px solid rgba(245, 158, 11, 0.45)',
                        padding: '1.25rem',
                        marginBottom: '1.25rem'
                    }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.75rem' }}>
                            <h3 style={{ fontWeight: 700, fontSize: '0.95rem', color: '#92400e', margin: 0 }}>
                                Regularización documental de entrega física
                            </h3>
                            <span style={{ fontSize: '0.75rem', fontWeight: 700, padding: '0.2rem 0.6rem', borderRadius: '9999px', backgroundColor: 'rgba(245, 158, 11, 0.18)', color: '#92400e' }}>
                                {regDetails?.con_incidencia_regulatoria ? 'Con incidencia regulatoria (revisión pendiente)' : 'Pendiente de conciliación física'}
                            </span>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.75rem', fontSize: '0.82rem' }}>
                            <div>
                                <div style={{ color: 'hsl(var(--muted-foreground))', fontSize: '0.72rem' }}>Fecha real de entrega</div>
                                <div style={{ fontWeight: 600 }}>{(regDetails?.physical_delivered_at || (order as any).fecha_entrega_efectiva) ? new Date(regDetails?.physical_delivered_at || (order as any).fecha_entrega_efectiva).toLocaleString('es-AR') : '—'}</div>
                            </div>
                            <div>
                                <div style={{ color: 'hsl(var(--muted-foreground))', fontSize: '0.72rem' }}>Fecha de registración</div>
                                <div style={{ fontWeight: 600 }}>{(regDetails?.registered_at || (order as any).regularizado_at) ? new Date(regDetails?.registered_at || (order as any).regularizado_at).toLocaleString('es-AR') : '—'}</div>
                            </div>
                            <div>
                                <div style={{ color: 'hsl(var(--muted-foreground))', fontSize: '0.72rem' }}>Responsable</div>
                                <div style={{ fontWeight: 600 }}>{regDetails?.authorizing_admin_name || 'Administrador'}</div>
                            </div>
                            <div>
                                <div style={{ color: 'hsl(var(--muted-foreground))', fontSize: '0.72rem' }}>Referencia documental</div>
                                <div style={{ fontWeight: 600 }}>{regDetails?.evidence_ref || '—'}</div>
                            </div>
                            <div>
                                <div style={{ color: 'hsl(var(--muted-foreground))', fontSize: '0.72rem' }}>Motivo</div>
                                <div style={{ fontWeight: 600 }}>{regDetails?.reason || '—'}</div>
                            </div>
                        </div>
                    </section>
                )}

                {/* Datos del Pedido */}
                <section style={{
                    backgroundColor: 'hsl(var(--card))',
                    borderRadius: 'var(--radius)',
                    border: '1px solid hsl(var(--border))',
                    padding: '1.5rem'
                }}>
                    <h3 style={{ marginBottom: '1rem', borderBottom: '1px solid hsl(var(--border))', paddingBottom: '0.5rem' }}>
                        Detalles de Entrega
                    </h3>

                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
                        <div>
                            <span style={{ display: 'block', fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))' }}>Tipo</span>
                            <span style={{ fontWeight: 500 }}>{order.tipoPedido === 'retiro_sede' ? 'Retiro en Sede' : 'Delivery'}</span>
                        </div>

                        {order.tipoPedido === 'retiro_sede' ? (
                            <>
                                <div>
                                    <span style={{ display: 'block', fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))' }}>Fecha Preferida</span>
                                    <span>{order.fechaRetiroPreferida || '-'}</span>
                                </div>
                                <div>
                                    <span style={{ display: 'block', fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))' }}>Franja Horaria</span>
                                    <span>{order.franjaHoraria || '-'}</span>
                                </div>
                            </>
                        ) : (
                            <>
                                <div>
                                    <span style={{ display: 'block', fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))' }}>Dirección</span>
                                    <span>{order.direccionEntrega || '-'}</span>
                                </div>
                                <div>
                                    <span style={{ display: 'block', fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))' }}>Localidad</span>
                                    <span>{order.localidad || '-'}</span>
                                </div>

                                {order.ubicacion_gps && (
                                    <div style={{ gridColumn: 'span 2' }}>
                                        <span style={{ display: 'block', fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))' }}>Ubicación exacta (GPS)</span>
                                        <a 
                                            href={order.ubicacion_gps} 
                                            target="_blank" 
                                            rel="noopener noreferrer"
                                            className="inline-flex items-center gap-2 text-primary hover:underline font-semibold mt-1"
                                        >
                                            Ver en Google Maps <ExternalLink size={14} />
                                        </a>
                                    </div>
                                )}
                            </>
                        )}

                        <div style={{ gridColumn: 'span 2' }}>
                            <span style={{ display: 'block', fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))' }}>Observaciones / Disponibilidad</span>
                            <span style={{ fontStyle: 'italic' }}>{order.observaciones || 'Sin observaciones'}</span>
                        </div>
                    </div>

                    {order.tipoPedido === 'delivery' && (
                        <div style={{ marginTop: '1.5rem', paddingTop: '1.5rem', borderTop: '1px dashed hsl(var(--border))' }}>
                            <h4 style={{ marginBottom: '1rem', fontSize: '0.95rem', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                <Calendar size={18} className="text-primary" />
                                Programación de Entrega
                            </h4>
                            <div style={{ display: 'flex', gap: '1rem', alignItems: 'end' }}>
                                <div style={{ flex: 1 }}>
                                    <label style={{ display: 'block', fontSize: '0.8rem', color: 'hsl(var(--muted-foreground))', marginBottom: '0.25rem' }}>Día y Horario Estimado</label>
                                    <input 
                                        type="text"
                                        value={editedEntregaEstimada}
                                        onChange={(e) => setEditedEntregaEstimada(e.target.value)}
                                        placeholder="Ej: Lunes de 10 a 14hs"
                                        className="w-full p-2 rounded-md border border-input bg-background"
                                    />
                                </div>
                                <button 
                                    onClick={handleUpdateDelivery}
                                    disabled={isUpdatingDelivery || editedEntregaEstimada === order.entrega_estimada}
                                    className="px-4 py-2 bg-primary text-primary-foreground rounded-lg font-medium hover:opacity-90 disabled:opacity-50 transition-all"
                                >
                                    {isUpdatingDelivery ? 'Guardando...' : 'Guardar'}
                                </button>
                                <button 
                                    onClick={sendWhatsAppNotification}
                                    disabled={!order.entrega_estimada && !editedEntregaEstimada}
                                    className="px-4 py-2 bg-green-600 text-white rounded-lg font-medium hover:bg-green-700 disabled:opacity-50 transition-all flex items-center gap-2"
                                    title="Notificar por WhatsApp"
                                >
                                    <Send size={16} /> WhatsApp
                                </button>
                                <button 
                                    onClick={sendAppNotification}
                                    disabled={isSendingAppNotification || (!order.entrega_estimada && !editedEntregaEstimada)}
                                    className="px-4 py-2 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700 disabled:opacity-50 transition-all flex items-center gap-2"
                                    title="Notificar por App"
                                >
                                    <Bell size={16} /> {isSendingAppNotification ? 'Enviando...' : 'App'}
                                </button>
                            </div>
                        </div>
                    )}
                </section>

                {/* Datos del Socio */}
                <section style={{
                    backgroundColor: 'hsl(var(--card))',
                    borderRadius: 'var(--radius)',
                    border: '1px solid hsl(var(--border))',
                    padding: '1.5rem'
                }}>
                    <h3 style={{ marginBottom: '1rem', borderBottom: '1px solid hsl(var(--border))', paddingBottom: '0.5rem' }}>
                        Datos del Socio
                    </h3>
                    {socio ? (
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
                            <div>
                                <span style={{ display: 'block', fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))' }}>Nombre Completo</span>
                                <span>{socio.nombre} {socio.apellido}</span>
                            </div>
                            <div>
                                <span style={{ display: 'block', fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))' }}>Email</span>
                                <span>{socio.email}</span>
                            </div>
                            <div>
                                <span style={{ display: 'block', fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))' }}>Teléfono</span>
                                <span>{socio.telefono}</span>
                            </div>
                            <div>
                                <span style={{ display: 'block', fontSize: '0.85rem', color: 'hsl(var(--muted-foreground))' }}>DNI</span>
                                <span>{socio.dni}</span>
                            </div>
                        </div>
                    ) : (
                        <p>Información del socio no disponible.</p>
                    )}
                </section>

                {/* Items */}
                <section style={{
                    backgroundColor: 'hsl(var(--card))',
                    borderRadius: 'var(--radius)',
                    border: '1px solid hsl(var(--border))',
                    padding: '1.5rem'
                }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', borderBottom: '1px solid hsl(var(--border))', paddingBottom: '0.5rem' }}>
                        <h3 style={{ margin: 0 }}>
                            Productos ({isEditing ? editedItems.length : order.items.length})
                        </h3>
                        {!isEditing ? (
                            <button
                                onClick={() => {
                                    setIsEditing(true);
                                    updateUrl({ edit: 'true' });
                                }}
                                style={{
                                    fontSize: '0.85rem',
                                    padding: '0.25rem 0.5rem',
                                    backgroundColor: 'hsl(var(--secondary))',
                                    border: 'none',
                                    borderRadius: '4px',
                                    cursor: 'pointer'
                                }}
                            >
                                Modificar
                            </button>
                        ) : (
                            <div style={{ display: 'flex', gap: '0.5rem' }}>
                                <button
                                    onClick={() => {
                                        setEditedItems(order.items);
                                        setIsEditing(false);
                                        updateUrl({ edit: null });
                                    }}
                                    style={{
                                        fontSize: '0.85rem',
                                        padding: '0.25rem 0.5rem',
                                        background: 'none',
                                        border: '1px solid hsl(var(--border))',
                                        borderRadius: '4px',
                                        cursor: 'pointer'
                                    }}
                                >
                                    Cancelar
                                </button>
                                <button
                                    onClick={() => {
                                        setShowSaveConfirm(true);
                                        updateUrl({ saveConfirm: 'true' });
                                    }}
                                    style={{
                                        fontSize: '0.85rem',
                                        padding: '0.25rem 0.5rem',
                                        backgroundColor: 'hsl(var(--primary))',
                                        color: 'white',
                                        border: 'none',
                                        borderRadius: '4px',
                                        cursor: 'pointer'
                                    }}
                                >
                                    Guardar
                                </button>
                            </div>
                        )}
                    </div>

                    <ul style={{ listStyle: 'none', padding: 0 }}>
                        {(isEditing ? editedItems : order.items).map((item, idx) => (
                            <li key={idx} style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                borderBottom: '1px solid hsl(var(--border))',
                                padding: '0.75rem 0'
                            }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                    <div style={{ marginTop: '0.75rem', paddingTop: '0.75rem', borderTop: '1px solid hsl(var(--border))', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.95rem' }}>
                        <span style={{ color: 'hsl(var(--muted-foreground))', fontWeight: 500 }}>Aporte total del pedido:</span>
                        <strong style={{ fontSize: '1.05rem', color: 'hsl(var(--primary))' }}>
                            ${Number(order.total || 0).toLocaleString('es-AR')}
                        </strong>
                    </div>

                    {monthlySummary && (() => {
                        const prodMap = new Map(allProducts.map(p => [p.id, p]));
                        const currentOrderGrams = extractOrderDispensationUnits(order.items, prodMap).flowerGrams;
                        const editedOrderGrams = extractOrderDispensationUnits(isEditing ? editedItems : order.items, prodMap).flowerGrams;
                        const isTerminalOrder = isFinalStatus(order.estado);
                        const otherPendingGrams = isTerminalOrder
                            ? monthlySummary.pendingGrams
                            : Math.max(0, Number((monthlySummary.pendingGrams - currentOrderGrams).toFixed(2)));
                        const netAvailable = Math.max(
                            0,
                            Number((monthlySummary.limitGrams - monthlySummary.dispensedGrams - otherPendingGrams - (isTerminalOrder ? 0 : editedOrderGrams)).toFixed(2))
                        );
                        return (
                            <div style={{ marginTop: '0.75rem', padding: '0.75rem', borderRadius: 'var(--radius)', backgroundColor: 'hsl(var(--muted) / 0.45)', border: '1px solid hsl(var(--border))', fontSize: '0.8rem', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '0.5rem' }}>
                                <div><span style={{ color: 'hsl(var(--muted-foreground))', display: 'block' }}>Límite efectivo</span><strong>{monthlySummary.limitGrams} g</strong></div>
                                <div><span style={{ color: 'hsl(var(--muted-foreground))', display: 'block' }}>Dispensado mes</span><strong>{monthlySummary.dispensedGrams} g</strong></div>
                                <div><span style={{ color: 'hsl(var(--muted-foreground))', display: 'block' }}>Otros pendientes</span><strong>{otherPendingGrams} g</strong></div>
                                <div><span style={{ color: 'hsl(var(--muted-foreground))', display: 'block' }}>Este pedido</span><strong>{editedOrderGrams} g</strong></div>
                                <div><span style={{ color: 'hsl(var(--muted-foreground))', display: 'block' }}>Disponible neto</span><strong>{netAvailable} g</strong></div>
                            </div>
                        );
                    })()}
                    {monthlySummaryError && (
                        <div style={{ marginTop: '0.5rem', fontSize: '0.78rem', color: '#b91c1c' }}>
                            {monthlySummaryError}
                        </div>
                    )}

                    {isEditing && (
                                        <button
                                            onClick={() => deleteItem(idx)}
                                            style={{ color: 'red', background: 'none', border: 'none', cursor: 'pointer', padding: '0 0.5rem' }}
                                            title="Eliminar"
                                        >x</button>
                                    )}
                                    <span style={{ fontWeight: 500 }}>
                                        {item.productoNombre || (item as any).nombre || (item.productoId ? `Producto no identificado (${item.productoId.slice(0, 8)})` : 'Producto no identificado')}
                                    </span>
                                </div>

                                <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
                                    {isEditing ? (
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', backgroundColor: 'hsl(var(--muted))', borderRadius: '4px', padding: '2px' }}>
                                            <button onClick={() => updateItemQuantity(idx, -1)} style={{ width: '24px', border: 'none', background: 'none', cursor: 'pointer' }}>-</button>
                                            <span style={{ fontWeight: 600, minWidth: '20px', textAlign: 'center' }}>{item.cantidad}</span>
                                            <button onClick={() => updateItemQuantity(idx, 1)} style={{ width: '24px', border: 'none', background: 'none', cursor: 'pointer' }}>+</button>
                                        </div>
                                    ) : (
                                        <span style={{ fontWeight: 600 }}>x{item.cantidad}</span>
                                    )}
                                </div>
                            </li>
                        ))}
                    </ul>

                    <div style={{ marginTop: '0.75rem', paddingTop: '0.75rem', borderTop: '1px solid hsl(var(--border))', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.95rem' }}>
                        <span style={{ color: 'hsl(var(--muted-foreground))', fontWeight: 500 }}>Aporte total del pedido:</span>
                        <strong style={{ fontSize: '1.05rem', color: 'hsl(var(--primary))' }}>
                            ${Number(order.total || 0).toLocaleString('es-AR')}
                        </strong>
                    </div>

                    {monthlySummary && (() => {
                        const prodMap = new Map(allProducts.map(p => [p.id, p]));
                        const currentOrderGrams = extractOrderDispensationUnits(order.items, prodMap).flowerGrams;
                        const editedOrderGrams = extractOrderDispensationUnits(isEditing ? editedItems : order.items, prodMap).flowerGrams;
                        const isTerminalOrder = isFinalStatus(order.estado);
                        const otherPendingGrams = isTerminalOrder
                            ? monthlySummary.pendingGrams
                            : Math.max(0, Number((monthlySummary.pendingGrams - currentOrderGrams).toFixed(2)));
                        const netAvailable = Math.max(
                            0,
                            Number((monthlySummary.limitGrams - monthlySummary.dispensedGrams - otherPendingGrams - (isTerminalOrder ? 0 : editedOrderGrams)).toFixed(2))
                        );
                        return (
                            <div style={{ marginTop: '0.75rem', padding: '0.75rem', borderRadius: 'var(--radius)', backgroundColor: 'hsl(var(--muted) / 0.45)', border: '1px solid hsl(var(--border))', fontSize: '0.8rem', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '0.5rem' }}>
                                <div><span style={{ color: 'hsl(var(--muted-foreground))', display: 'block' }}>Límite efectivo</span><strong>{monthlySummary.limitGrams} g</strong></div>
                                <div><span style={{ color: 'hsl(var(--muted-foreground))', display: 'block' }}>Dispensado mes</span><strong>{monthlySummary.dispensedGrams} g</strong></div>
                                <div><span style={{ color: 'hsl(var(--muted-foreground))', display: 'block' }}>Otros pendientes</span><strong>{otherPendingGrams} g</strong></div>
                                <div><span style={{ color: 'hsl(var(--muted-foreground))', display: 'block' }}>Este pedido</span><strong>{editedOrderGrams} g</strong></div>
                                <div><span style={{ color: 'hsl(var(--muted-foreground))', display: 'block' }}>Disponible neto</span><strong>{netAvailable} g</strong></div>
                            </div>
                        );
                    })()}
                    {monthlySummaryError && (
                        <div style={{ marginTop: '0.5rem', fontSize: '0.78rem', color: '#b91c1c' }}>
                            {monthlySummaryError}
                        </div>
                    )}

                    {isEditing && (
                        <div style={{ marginTop: '1rem', borderTop: '1px dashed hsl(var(--border))', paddingTop: '1rem' }}>
                            {!showAddProduct ? (
                                <button
                                    onClick={() => {
                                        setShowAddProduct(true);
                                        updateUrl({ addProduct: 'true' });
                                    }}
                                    style={{
                                        width: '100%',
                                        padding: '0.5rem',
                                        border: '1px dashed hsl(var(--muted-foreground))',
                                        background: 'hsl(var(--muted) / 0.3)',
                                        color: 'hsl(var(--muted-foreground))',
                                        cursor: 'pointer',
                                        borderRadius: 'var(--radius)'
                                    }}
                                >
                                    + Agregar Producto
                                </button>
                            ) : (
                                <div style={{ display: 'flex', gap: '0.5rem' }}>
                                    <select
                                        onChange={(e) => addItemToOrder(e.target.value)}
                                        defaultValue=""
                                        style={{ flex: 1, padding: '0.5rem', borderRadius: '4px', border: '1px solid hsl(var(--input))' }}
                                    >
                                        <option value="" disabled>Seleccionar producto...</option>
                                        {allProducts.map(p => (
                                            <option key={p.id} value={p.id}>{p.nombre} ({p.stockDisponible})</option>
                                        ))}
                                    </select>
                                    <button onClick={() => {
                                        setShowAddProduct(false);
                                        updateUrl({ addProduct: null });
                                    }} style={{ padding: '0.5rem', cursor: 'pointer' }}>Cancelar</button>
                                </div>
                            )}
                        </div>
                    )}
                </section>

                {/* Confirm Modals (Simple Inline Overlays) */}
                {showStatusConfirm && (
                    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
                        <div className="bg-card p-8 rounded-xl max-w-md w-full border border-border shadow-xl">
                            <h3 className="text-xl font-bold mb-4">¿Confirmar cambio de estado?</h3>
                            <p className="text-muted-foreground mb-6">
                                El pedido pasará a <strong className="text-foreground">{getStatusLabel(pendingStatus as any, order.tipoPedido)}</strong>.
                            </p>
                            <div className="flex justify-end gap-3">
                                <button
                                    onClick={() => {
                                        setShowStatusConfirm(false);
                                        updateUrl({ statusConfirm: null, pendingStatus: null });
                                    }}
                                    className="px-4 py-2 rounded-lg hover:bg-muted transition-colors font-medium"
                                >
                                    Cancelar
                                </button>
                                <button
                                    onClick={confirmStatusChange}
                                    className="px-4 py-2 bg-primary text-primary-foreground rounded-lg hover:opacity-90 transition-opacity font-medium"
                                >
                                    Confirmar
                                </button>
                            </div>
                        </div>
                    </div>
                )}


                {showSaveConfirm && (
                    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
                        <div className="bg-card p-8 rounded-xl max-w-md w-full border border-border shadow-xl">
                            <h3 className="text-xl font-bold mb-4">¿Guardar cambios en el pedido?</h3>
                            <p className="text-muted-foreground mb-6">Se actualizarán los items y cantidades.</p>
                            <div className="flex justify-end gap-3">
                                <button
                                    onClick={() => {
                                        setShowSaveConfirm(false);
                                        updateUrl({ saveConfirm: null });
                                    }}
                                    className="px-4 py-2 rounded-lg hover:bg-muted transition-colors font-medium"
                                >
                                    Cancelar
                                </button>
                                <button
                                    onClick={saveOrderChanges}
                                    className="px-4 py-2 bg-primary text-primary-foreground rounded-lg hover:opacity-90 transition-opacity font-medium"
                                >
                                    Guardar Cambios
                                </button>
                            </div>
                        </div>
                    </div>
                )}

                {showPaymentModal && order && (
                    <PaymentRegistrationModal
                        isOpen={showPaymentModal}
                        orderId={order.id}
                        socioId={order.socioId}
                        targetStatus={pendingStatus === 'retirado' ? 'retirado' : 'entregado'}
                        onRegularized={() => {
                            setShowPaymentModal(false);
                            setPendingStatus(null);
                            updateUrl({ statusConfirm: null, pendingStatus: null });
                            router.push('/admin');
                        }}
                        onClose={() => {
                            setShowPaymentModal(false);
                            setPendingStatus(null);
                        }}
                        onConfirm={handlePaymentConfirm}
                        onOrderStateConflict={async () => {
                            const fresh = await StoreService.getPedidoById(order.id);
                            if (fresh) setOrder(fresh);
                            setPendingStatus(null);
                            updateUrl({ statusConfirm: null, pendingStatus: null });
                        }}
                        orderItems={order.items}
                        socioName={socio ? `${socio.nombre} ${socio.apellido}` : 'Socio'}
                        orderSummary={{
                            estado: order.estado,
                            tipoPedido: order.tipoPedido,
                            fechaRetiroPreferida: order.fechaRetiroPreferida,
                            franjaHoraria: order.franjaHoraria,
                            entrega_estimada: order.entrega_estimada,
                            direccionEntrega: order.direccionEntrega,
                            localidad: order.localidad,
                            total: order.total
                        }}
                    />
                )}

            </div>
        </div>
    );
}
