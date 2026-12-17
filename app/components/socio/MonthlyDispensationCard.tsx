"use client";

import React, { useEffect, useState } from 'react';
import { Calendar, PackageCheck, Clock, AlertTriangle } from 'lucide-react';
import { supabase } from '@/services/supabaseClient';
import type { MonthlyDispensationSummary } from '@/app/lib/monthly-dispensation';

interface MonthlyDispensationCardProps {
    socioId?: string | null;
    cartFlowerGrams?: number;
    onSummaryLoaded?: (summary: MonthlyDispensationSummary) => void;
    compact?: boolean;
}

export default function MonthlyDispensationCard({
    socioId,
    cartFlowerGrams = 0,
    onSummaryLoaded,
    compact = false,
}: MonthlyDispensationCardProps) {
    const [summary, setSummary] = useState<MonthlyDispensationSummary | null>(null);
    const [loading, setLoading] = useState<boolean>(false);

    useEffect(() => {
        if (!socioId) return;
        let active = true;
        setLoading(true);

        (async () => {
            try {
                const sessionRes = supabase ? await supabase.auth.getSession() : { data: { session: null } };
                const session = sessionRes.data?.session;
                const headers: Record<string, string> = {};
                if (session?.access_token) {
                    headers['Authorization'] = `Bearer ${session.access_token}`;
                }
                const res = await fetch(`/api/socios/${socioId}/monthly-dispensation`, {
                    headers,
                    credentials: 'include',
                });
                if (!res.ok) return;
                const data: MonthlyDispensationSummary = await res.json();
                if (active) {
                    setSummary(data);
                    onSummaryLoaded?.(data);
                }
            } catch (err) {
                console.warn('Error loading monthly dispensation summary:', err);
            } finally {
                if (active) setLoading(false);
            }
        })();

        return () => {
            active = false;
        };
    }, [socioId]);

    if (!socioId) return null;

    if (loading && !summary) {
        return (
            <div className="rounded-xl border border-border bg-card p-4 text-xs text-muted-foreground animate-pulse">
                Consultando disponibilidad mensual de dispensas...
            </div>
        );
    }

    if (!summary) return null;

    const projectedTotal = Number((summary.dispensedGrams + summary.pendingGrams + cartFlowerGrams).toFixed(2));
    const exceedsWithCart = cartFlowerGrams > 0 && projectedTotal > summary.limitGrams;

    return (
        <div
            data-testid="monthly-dispensation-card"
            className={`rounded-xl border border-border bg-card shadow-sm ${compact ? 'p-3.5' : 'p-4 sm:p-5'} space-y-3`}
        >
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                    <div className="p-1.5 rounded-lg bg-primary/10 text-primary">
                        <Calendar size={16} />
                    </div>
                    <div>
                        <h3 className="text-sm font-bold text-foreground leading-tight">
                            Dispensación Mensual — {summary.monthLabel}
                        </h3>
                        <p className="text-xs text-muted-foreground">
                            Límite vigente: <strong>{summary.limitGrams} g</strong>
                            {summary.limitResolution.source === 'transitory' && (
                                <span className="ml-1.5 inline-block rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                                    Límite transitorio activo
                                </span>
                            )}
                        </p>
                    </div>
                </div>
                <div className="text-right">
                    <span className="text-xs text-muted-foreground block">Disponible (c/ pendientes)</span>
                    <span className={`text-base font-bold ${summary.availableAfterPendingGrams <= 0 ? 'text-amber-600' : 'text-emerald-700'}`}>
                        {summary.availableAfterPendingGrams} g
                    </span>
                </div>
            </div>

            {/* Barra de progreso diferenciada: verde = entregado, ámbar = pendiente */}
            <div className="w-full h-2.5 rounded-full bg-muted overflow-hidden flex" role="progressbar" aria-valuenow={summary.dispensedPercent + summary.pendingPercent} aria-valuemin={0} aria-valuemax={100}>
                {summary.dispensedPercent > 0 && (
                    <div
                        className="h-full bg-emerald-600 transition-all duration-300"
                        style={{ width: `${summary.dispensedPercent}%` }}
                        title={`Dispensado: ${summary.dispensedGrams} g`}
                    />
                )}
                {summary.pendingPercent > 0 && (
                    <div
                        className="h-full bg-amber-400 transition-all duration-300"
                        style={{ width: `${summary.pendingPercent}%` }}
                        title={`Pendiente de entrega: ${summary.pendingGrams} g`}
                    />
                )}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                <div className="rounded-lg bg-emerald-50/80 border border-emerald-200/70 px-2.5 py-1.5">
                    <span className="flex items-center gap-1 text-emerald-800 font-medium">
                        <PackageCheck size={12} /> Dispensado
                    </span>
                    <strong className="text-sm text-emerald-950">{summary.dispensedGrams} g</strong>
                    {summary.goterosDispensedCount > 0 && (
                        <span className="block text-[10px] text-emerald-800/80">+ {summary.goterosDispensedCount} gotero(s)</span>
                    )}
                </div>

                <div className="rounded-lg bg-amber-50/80 border border-amber-200/70 px-2.5 py-1.5">
                    <span className="flex items-center gap-1 text-amber-800 font-medium">
                        <Clock size={12} /> Pendiente
                    </span>
                    <strong className="text-sm text-amber-950">{summary.pendingGrams} g</strong>
                    {summary.goterosPendingCount > 0 && (
                        <span className="block text-[10px] text-amber-800/80">+ {summary.goterosPendingCount} gotero(s)</span>
                    )}
                </div>

                <div className="rounded-lg bg-muted/50 border border-border px-2.5 py-1.5">
                    <span className="text-muted-foreground font-medium block">Saldo s/ límite</span>
                    <strong className="text-sm text-foreground">{summary.remainingAfterDispensedGrams} g</strong>
                </div>

                <div className="rounded-lg bg-muted/50 border border-border px-2.5 py-1.5">
                    <span className="text-muted-foreground font-medium block">Disp. real</span>
                    <strong className="text-sm text-foreground">{summary.availableAfterPendingGrams} g</strong>
                </div>
            </div>

            {exceedsWithCart && (
                <div
                    role="alert"
                    className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900"
                >
                    <AlertTriangle size={15} className="shrink-0 mt-0.5 text-amber-600" />
                    <span>
                        Este pedido ({cartFlowerGrams} g) más tus consumos/pendientes del mes ({Number((summary.dispensedGrams + summary.pendingGrams).toFixed(2))} g) supera el límite mensual vigente de {summary.limitGrams} g. Podés enviar la solicitud igual (carácter informativo), sujeta a evaluación al confirmar la entrega.
                    </span>
                </div>
            )}
        </div>
    );
}
