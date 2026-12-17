"use client";

import React, { useEffect, useState } from 'react';
import { StoreService } from '@/services/storeService';
import { useAuth } from '@/context/AuthContext';
import { useRouter } from 'next/navigation';
import { Save, RefreshCw, AlertCircle, CheckCircle2 } from 'lucide-react';
import { toast } from 'sonner';

export default function ConfiguracionPage() {
    const { user, loading: authLoading } = useAuth();
    const router = useRouter();
    const [configs, setConfigs] = useState<Record<string, any>>({
        aporte_por_gramo: 10000,
        limite_gramos_max: 40,
        limite_gramos_min: 5,
        limite_gramos_nuevos_socios: 20,
        limite_transitorio_activo: false,
        limite_transitorio_gramos: 40,
        limite_transitorio_inicio: '',
        limite_transitorio_fin: ''
    });
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [message, setMessage] = useState<{ type: 'success' | 'error', text: string } | null>(null);

    useEffect(() => {
        if (!authLoading) {
            if (!user || (user.rol !== 'admin' && user.rol !== 'staff')) {
                router.push('/');
                return;
            }

            fetchConfigs();
        }
    }, [user, authLoading, router]);

    const fetchConfigs = async () => {
        setLoading(true);
        try {
            const data = await StoreService.getGlobalConfigs();
            if (Object.keys(data).length > 0) {
                setConfigs(prev => ({ ...prev, ...data }));
            }
        } catch (e) {
            console.error(e);
        } finally {
            setLoading(false);
        }
    };

    const handleSave = async (e: React.FormEvent) => {
        e.preventDefault();
        setSaving(true);
        setMessage(null);

        try {
            const aporte = Number(configs.aporte_por_gramo);
            const minG = Number(configs.limite_gramos_min);
            const maxG = Number(configs.limite_gramos_max);
            const newSocioG = Number(configs.limite_gramos_nuevos_socios ?? 20);
            const transActive = configs.limite_transitorio_activo === true || configs.limite_transitorio_activo === 'true';
            const transG = Number(configs.limite_transitorio_gramos);
            const transInicio = String(configs.limite_transitorio_inicio || '').trim();
            const transFin = String(configs.limite_transitorio_fin || '').trim();

            if (!Number.isFinite(aporte) || aporte < 0) throw new Error('El aporte por gramo debe ser mayor o igual a 0.');
            if (!Number.isFinite(minG) || minG < 0) throw new Error('El límite mínimo mensual debe ser mayor o igual a 0.');
            if (!Number.isFinite(maxG) || maxG <= 0) throw new Error('El límite máximo mensual general debe ser mayor a 0.');
            if (minG > maxG) throw new Error('El límite mínimo mensual no puede superar el límite máximo general.');
            if (!Number.isFinite(newSocioG) || newSocioG < 0) throw new Error('El límite predeterminado para nuevos socios debe ser mayor o igual a 0.');
            if (transActive && (!Number.isFinite(transG) || transG <= 0)) {
                throw new Error('El límite transitorio debe ser mayor a 0 gramos cuando está activo.');
            }
            if (transInicio && transFin && transInicio > transFin) {
                throw new Error('La fecha de inicio del límite transitorio no puede ser posterior a la fecha de fin.');
            }

            const res = await fetch('/api/admin/configuracion', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ configs }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                throw new Error(data.error || 'Error al guardar la configuración.');
            }
            if (data.configs) {
                setConfigs(prev => ({ ...prev, ...data.configs }));
            }
            setMessage({ type: 'success', text: 'Configuración guardada correctamente.' });
            toast.success('Configuración guardada correctamente.');
        } catch (e: any) {
            console.error("Error saving global configs:", e);
            const errText = e.message || 'Error al guardar la configuración.';
            setMessage({ type: 'error', text: errText });
            toast.error(errText);
        } finally {
            setSaving(false);
        }
    };

    const handleChange = (key: string, value: string | boolean) => {
        if (typeof value === 'boolean') {
            setConfigs(prev => ({ ...prev, [key]: value }));
            return;
        }
        if (key === 'limite_transitorio_inicio' || key === 'limite_transitorio_fin') {
            setConfigs(prev => ({ ...prev, [key]: value }));
            return;
        }
        setConfigs(prev => ({ ...prev, [key]: Number(value) }));
    };

    if (loading || authLoading) return <div className="p-8 text-center">Cargando configuración...</div>;

    return (
        <div className="max-w-4xl mx-auto space-y-6">
            <div>
                <h1 className="text-3xl font-bold tracking-tight mb-2">Configuración del Sistema</h1>
                <p className="text-muted-foreground">
                    Ajusta los parámetros globales del servicio de provisión.
                </p>
            </div>

            <form onSubmit={handleSave} className="space-y-6">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                    {/* Aporte por Gramo */}
                    <div className="bg-card p-6 rounded-xl border border-border shadow-sm space-y-4">
                        <div className="flex items-center gap-3 text-primary">
                            <div className="p-2 bg-primary/10 rounded-lg">
                                <RefreshCw size={20} />
                            </div>
                            <h3 className="font-bold text-lg">Aporte Económico</h3>
                        </div>
                        
                        <div>
                            <label className="block text-sm font-medium mb-2">Valor de aporte por gramo ($)</label>
                            <input
                                type="number"
                                value={configs.aporte_por_gramo}
                                onChange={(e) => handleChange('aporte_por_gramo', e.target.value)}
                                className="w-full p-3 rounded-lg border border-input bg-background focus:ring-2 focus:ring-primary focus:outline-none transition-all"
                                min="0"
                            />
                            <p className="mt-2 text-xs text-muted-foreground">
                                Este valor se utiliza para calcular el "Aporte estimado" en la solicitud mensual del socio.
                            </p>
                        </div>
                    </div>

                    {/* Límites de Provisión */}
                    <div className="bg-card p-6 rounded-xl border border-border shadow-sm space-y-4">
                        <div className="flex items-center gap-3 text-primary">
                            <div className="p-2 bg-primary/10 rounded-lg">
                                <AlertCircle size={20} />
                            </div>
                            <h3 className="font-bold text-lg">Límites de Provisión</h3>
                        </div>
                        
                        <div className="space-y-4">
                            <div>
                                <label className="block text-sm font-medium mb-2">Mínimo mensual (gramos)</label>
                                <input
                                    type="number"
                                    value={configs.limite_gramos_min}
                                    onChange={(e) => handleChange('limite_gramos_min', e.target.value)}
                                    className="w-full p-3 rounded-lg border border-input bg-background focus:ring-2 focus:ring-primary focus:outline-none transition-all"
                                    min="0"
                                />
                            </div>
                            <div>
                                <label className="block text-sm font-medium mb-2">Máximo mensual general (gramos)</label>
                                <input
                                    type="number"
                                    value={configs.limite_gramos_max}
                                    onChange={(e) => handleChange('limite_gramos_max', e.target.value)}
                                    className="w-full p-3 rounded-lg border border-input bg-background focus:ring-2 focus:ring-primary focus:outline-none transition-all"
                                    min="1"
                                />
                            </div>
                            <div>
                                <label className="block text-sm font-medium mb-2">Límite mensual predeterminado para nuevos socios (gramos)</label>
                                <input
                                    type="number"
                                    value={configs.limite_gramos_nuevos_socios ?? 20}
                                    onChange={(e) => handleChange('limite_gramos_nuevos_socios', e.target.value)}
                                    className="w-full p-3 rounded-lg border border-input bg-background focus:ring-2 focus:ring-primary focus:outline-none transition-all"
                                    min="0"
                                />
                                <p className="mt-1.5 text-xs text-muted-foreground">
                                    Se precarga automáticamente en futuras altas. No modifica retroactivamente a socios existentes.
                                </p>
                            </div>

                            <div className="pt-3 border-t border-border space-y-3">
                                <label className="flex items-center gap-2.5 cursor-pointer">
                                    <input
                                        type="checkbox"
                                        checked={configs.limite_transitorio_activo === true || configs.limite_transitorio_activo === 'true'}
                                        onChange={(e) => handleChange('limite_transitorio_activo', e.target.checked)}
                                    />
                                    <span className="text-sm font-semibold">Activar Límite Transitorio Institucional</span>
                                </label>
                                {(configs.limite_transitorio_activo === true || configs.limite_transitorio_activo === 'true') && (
                                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                                        <div>
                                            <label className="block text-xs font-medium mb-1">Límite transitorio (g)</label>
                                            <input
                                                type="number"
                                                value={configs.limite_transitorio_gramos ?? 40}
                                                onChange={(e) => handleChange('limite_transitorio_gramos', e.target.value)}
                                                className="w-full p-2.5 rounded-lg border border-input bg-background text-sm"
                                                min="1"
                                            />
                                        </div>
                                        <div>
                                            <label className="block text-xs font-medium mb-1">Vigencia desde</label>
                                            <input
                                                type="date"
                                                value={configs.limite_transitorio_inicio || ''}
                                                onChange={(e) => handleChange('limite_transitorio_inicio', e.target.value)}
                                                className="w-full p-2.5 rounded-lg border border-input bg-background text-sm"
                                            />
                                        </div>
                                        <div>
                                            <label className="block text-xs font-medium mb-1">Vigencia hasta</label>
                                            <input
                                                type="date"
                                                value={configs.limite_transitorio_fin || ''}
                                                onChange={(e) => handleChange('limite_transitorio_fin', e.target.value)}
                                                className="w-full p-2.5 rounded-lg border border-input bg-background text-sm"
                                            />
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>
                </div>

                {message && (
                    <div className={`p-4 rounded-lg flex items-center gap-3 border ${
                        message.type === 'success' ? 'bg-green-50 border-green-200 text-green-700' : 'bg-red-50 border-red-200 text-red-700'
                    }`}>
                        {message.type === 'success' ? <CheckCircle2 size={20} /> : <AlertCircle size={20} />}
                        <p className="text-sm font-medium">{message.text}</p>
                    </div>
                )}

                <div className="flex justify-end pt-4">
                    <button
                        type="submit"
                        disabled={saving}
                        className="flex items-center gap-2 bg-primary text-primary-foreground px-6 py-3 rounded-lg font-bold hover:opacity-90 disabled:opacity-50 transition-all shadow-md active:scale-95"
                    >
                        {saving ? (
                            <>
                                <RefreshCw className="animate-spin" size={20} />
                                Guardando...
                            </>
                        ) : (
                            <>
                                <Save size={20} />
                                Guardar Configuración
                            </>
                        )}
                    </button>
                </div>
            </form>

            <div className="p-6 bg-muted/30 rounded-xl border border-dashed border-border">
                <h4 className="font-semibold mb-2 flex items-center gap-2">
                    <AlertCircle size={16} className="text-amber-600" />
                    Importante
                </h4>
                <p className="text-sm text-muted-foreground">
                    Los cambios realizados aquí impactarán inmediatamente en la interfaz de los socios al momento de realizar sus solicitudes mensuales. Asegúrate de que los valores coincidan con los costos operativos actuales de la asociación.
                </p>
            </div>
        </div>
    );
}
