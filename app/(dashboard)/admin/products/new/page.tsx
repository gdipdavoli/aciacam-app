"use client";

import React, { useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { StoreService } from '@/services/storeService';
import { Upload, X, Save, AlertTriangle } from 'lucide-react';
import { useAuth } from '@/context/AuthContext';
import { validateProductWeight } from '@/app/lib/product-weight-validation';
import { supabase } from '@/services/supabaseClient';

export default function NewProductPage() {
    const router = useRouter();
    const searchParams = useSearchParams();
    const duplicateId = searchParams?.get('duplicate') || null;
    const { user, loading: authLoading } = useAuth();
    const [loading, setLoading] = useState(false);

    if (!authLoading && user && user.rol !== 'admin' && user.rol !== 'staff') {
        router.push('/');
        return null;
    }
    const [imageFile, setImageFile] = useState<File | null>(null);
    const [previewUrl, setPreviewUrl] = useState<string | null>(null);
    const [isLoaded, setIsLoaded] = useState(false);

    // Form State
    const [formData, setFormData] = useState({
        nombre: '',
        tipo: 'gotero',
        descripcion: '',
        categoria: '',
        stockDisponible: 0,
        activo: true,
        imagen: '',
        peso_gramos: 0,
        aporte_unidad: undefined as number | undefined
    });

    // Load draft or duplicate product on mount
    React.useEffect(() => {
        if (duplicateId) {
            setLoading(true);
            StoreService.getProductById(duplicateId)
                .then(prod => {
                    if (prod) {
                        setFormData({
                            nombre: `${prod.nombre} (Copia)`,
                            tipo: prod.tipo,
                            descripcion: prod.descripcion || '',
                            categoria: prod.categoria || '',
                            stockDisponible: prod.stockDisponible || 0,
                            activo: prod.activo,
                            imagen: prod.imagen || '',
                            peso_gramos: prod.peso_gramos ?? 0,
                            aporte_unidad: prod.aporte_unidad
                        });
                        if (prod.imagen) {
                            setPreviewUrl(prod.imagen);
                        }
                    }
                    setLoading(false);
                })
                .catch(err => {
                    console.error("Failed to fetch product for duplication", err);
                    setLoading(false);
                });
        } else {
            const saved = localStorage.getItem('new_product_draft');
            if (saved) {
                try {
                    const parsed = JSON.parse(saved);
                    setFormData(prev => ({ ...prev, ...parsed }));
                } catch (e) {
                    console.error("Failed to parse product draft", e);
                }
            }
        }
        setIsLoaded(true);
    }, [duplicateId]);

    // Save draft on change (only if not duplicating)
    React.useEffect(() => {
        if (!isLoaded || duplicateId) return;
        const timeout = setTimeout(() => {
            localStorage.setItem('new_product_draft', JSON.stringify(formData));
        }, 1000);
        return () => clearTimeout(timeout);
    }, [formData, isLoaded, duplicateId]);

    const handleImageChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        if (e.target.files && e.target.files[0]) {
            const file = e.target.files[0];
            
            // Limit to 4.5MB (Vercel standard serverless body limit)
            if (file.size > 4.5 * 1024 * 1024) {
                alert("La imagen es muy pesada. Por favor usá una de menos de 4MB para asegurar la subida.");
                e.target.value = ''; // Reset input
                return;
            }

            setImageFile(file);
            setPreviewUrl(URL.createObjectURL(file));
        }
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!user) return;
        const weightCheck = validateProductWeight({
            nombre: formData.nombre,
            tipo: formData.tipo,
            peso_gramos: formData.peso_gramos,
        });
        if (!weightCheck.valid) {
            alert(weightCheck.error || 'Peso inválido');
            return;
        }
        setLoading(true);

        try {
            const { data: { session } } = await supabase.auth.getSession();
            const headers: Record<string, string> = { 'Content-Type': 'application/json' };
            if (session?.access_token) headers['Authorization'] = `Bearer ${session.access_token}`;

            const createRes = await fetch('/api/admin/products', {
                method: 'POST',
                headers,
                credentials: 'include',
                body: JSON.stringify({
                    ...formData,
                    stockDisponible: Number(formData.stockDisponible),
                    peso_gramos: Number(formData.peso_gramos || 0),
                    aporte_unidad: formData.aporte_unidad !== undefined && formData.aporte_unidad !== ('' as any)
                        ? Number(formData.aporte_unidad)
                        : undefined,
                }),
            });
            const product = await createRes.json().catch(() => null);
            if (!createRes.ok || !product?.id) {
                throw new Error(product?.error || 'Error al crear producto');
            }

            if (imageFile) {
                const uploadData = new FormData();
                uploadData.append('file', imageFile);
                uploadData.append('productId', product.id);

                const res = await fetch('/api/products/upload-image', {
                    method: 'POST',
                    body: uploadData
                });

                if (!res.ok) {
                    let errorMsg = `Error ${res.status}`;
                    try {
                        const contentType = res.headers.get("content-type");
                        if (contentType && contentType.includes("application/json")) {
                            const err = await res.json();
                            errorMsg = err.error || errorMsg;
                        } else {
                            // Likely a 413 from provider (Cloudflare/Vercel)
                            if (res.status === 413) errorMsg = "La imagen es demasiado grande para el servidor. Intentá con una más pequeña.";
                        }
                    } catch (e) { /* ignore parse error */ }
                    alert(`Error subiendo imagen: ${errorMsg}`);
                } else {
                    const { path } = await res.json();
                    // Update product with image path
                    await StoreService.updateProduct(product.id, { imagen: path }, user.id);
                }
            }

            localStorage.removeItem('new_product_draft');
            router.push('/admin/products');
            router.refresh();

        } catch (error: any) {
            console.error(error);
            alert(`Error al crear producto: ${error.message || JSON.stringify(error)}`);
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="max-w-2xl mx-auto">
            <div className="flex justify-between items-center mb-6">
                <h1 className="text-2xl font-bold">Nuevo Producto</h1>
                <button
                    onClick={() => router.back()}
                    className="p-2 hover:bg-muted rounded-full"
                >
                    <X size={24} />
                </button>
            </div>

            <form onSubmit={handleSubmit} className="space-y-6 bg-card p-6 rounded-lg border shadow-sm">

                {/* Image Upload */}
                <div className="flex flex-col items-center gap-4 p-4 border-2 border-dashed rounded-lg bg-muted/30">
                    {previewUrl ? (
                        <div className="relative group">
                            <img src={previewUrl} alt="Preview" className="h-40 w-40 object-cover rounded-md shadow-sm" />
                            <button
                                type="button"
                                onClick={() => { setImageFile(null); setPreviewUrl(null); }}
                                className="absolute -top-2 -right-2 bg-red-500 text-white p-1 rounded-full shadow-md hover:bg-red-600"
                            >
                                <X size={14} />
                            </button>
                        </div>
                    ) : (
                        <div className="text-center">
                            <Upload className="mx-auto h-10 w-10 text-muted-foreground" />
                            <div className="mt-2 flex text-sm text-muted-foreground justify-center">
                                <label className="relative cursor-pointer rounded-md bg-background font-medium text-primary hover:text-primary/90">
                                    <span>Subir una imagen</span>
                                    <input type="file" className="sr-only" accept="image/*" onChange={handleImageChange} />
                                </label>
                            </div>
                            <p className="text-xs text-muted-foreground">PNG, JPG, WEBP hasta 5MB</p>
                        </div>
                    )}
                </div>

                <div className="grid grid-cols-2 gap-4">
                    <div className="col-span-2">
                        <label className="block text-sm font-medium mb-1">Nombre</label>
                        <input
                            type="text"
                            required
                            className="w-full p-2 border rounded-md bg-background text-foreground"
                            value={formData.nombre}
                            onChange={e => setFormData({ ...formData, nombre: e.target.value })}
                        />
                    </div>

                    <div>
                        <label className="block text-sm font-medium mb-1">Tipo</label>
                        <select
                            className="w-full p-2 border rounded-md bg-background text-foreground"
                            value={formData.tipo}
                            onChange={e => setFormData({ ...formData, tipo: e.target.value as any })}
                        >
                            <option value="gotero">Gotero</option>
                            <option value="flor">Flor</option>
                            <option value="crema">Crema</option>
                            <option value="otro">Otro</option>
                        </select>
                    </div>

                    <div>
                        <label className="block text-sm font-medium mb-1">Categoría</label>
                        <input
                            type="text"
                            className="w-full p-2 border rounded-md bg-background text-foreground"
                            placeholder="Ej. Sativa, CBD..."
                            value={formData.categoria}
                            onChange={e => setFormData({ ...formData, categoria: e.target.value })}
                        />
                    </div>

                    <div className="col-span-2">
                        <label className="block text-sm font-medium mb-1">Descripción</label>
                        <textarea
                            className="w-full p-2 border rounded-md bg-background text-foreground"
                            rows={3}
                            value={formData.descripcion}
                            onChange={e => setFormData({ ...formData, descripcion: e.target.value })}
                        />
                    </div>

                    <div>
                        <label className="block text-sm font-medium mb-1">Stock Disponible</label>
                        <input
                            type="number"
                            required
                            min="0"
                            className="w-full p-2 border rounded-md bg-background text-foreground"
                            value={formData.stockDisponible.toString()}
                            onChange={e => {
                                const val = e.target.value;
                                setFormData({
                                    ...formData,
                                    stockDisponible: val === '' ? '' : Number(val)
                                } as any)
                            }}
                        />
                    </div>

                    <div>
                        <label className="block text-sm font-medium mb-1">
                            {formData.tipo === 'gotero' ? 'Peso referencial (gramos, opcional)' : 'Peso por unidad (gramos)'}
                        </label>
                        <input
                            type="number"
                            required={formData.tipo !== 'gotero'}
                            min={formData.tipo === 'gotero' ? '0' : '1'}
                            className="w-full p-2 border rounded-md bg-background text-foreground"
                            value={(formData.peso_gramos ?? 0).toString()}
                            onChange={e => {
                                const val = e.target.value;
                                setFormData({
                                    ...formData,
                                    peso_gramos: val === '' ? '' : Number(val)
                                } as any)
                            }}
                        />
                        {(() => {
                            const wc = validateProductWeight({ nombre: formData.nombre, tipo: formData.tipo, peso_gramos: formData.peso_gramos });
                            if (!wc.warning) return null;
                            return (
                                <p className="mt-1.5 text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 rounded p-2 flex items-start gap-1.5">
                                    <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                                    <span>{wc.warning}</span>
                                </p>
                            );
                        })()}
                    </div>

                    <div>
                        <label className="block text-sm font-medium mb-1">
                            {formData.tipo === 'gotero' ? 'Aporte por unidad / frasco (ARS) *' : 'Aporte fijo por presentación (ARS, opcional)'}
                        </label>
                        <input
                            type="number"
                            required={formData.tipo === 'gotero'}
                            min="0"
                            step="100"
                            placeholder={formData.tipo === 'gotero' ? 'Ej: 25000' : 'Ej: 65000 (si vacío, usa gr × valor global)'}
                            className="w-full p-2 border rounded-md bg-background text-foreground"
                            value={formData.aporte_unidad !== undefined && formData.aporte_unidad !== null ? formData.aporte_unidad.toString() : ''}
                            onChange={e => {
                                const val = e.target.value;
                                setFormData({
                                    ...formData,
                                    aporte_unidad: val === '' ? undefined : Number(val)
                                } as any)
                            }}
                        />
                        <p className="text-xs text-muted-foreground mt-1">
                            {formData.tipo === 'gotero'
                                ? 'Para aceites/goteros se calcula por frasco, independiente del peso en gramos.'
                                : 'Si se informa, aplica un aporte fijo para esta presentación (ej. 5 g: $65.000, 10 g: $125.000) manteniendo el stock en gramos.'}
                        </p>
                    </div>

                    <div className="flex items-center gap-3 pt-6">
                        <label className="flex items-center gap-2 cursor-pointer">
                            <input
                                type="checkbox"
                                className="w-5 h-5 rounded border-input text-primary focus:ring-primary"
                                checked={formData.activo}
                                onChange={e => setFormData({ ...formData, activo: e.target.checked })}
                            />
                            <span className="text-sm font-medium">Producto Activo</span>
                        </label>
                    </div>
                </div>

                <div className="flex gap-3 pt-4 border-t">
                    <button
                        type="button"
                        onClick={() => router.back()}
                        className="flex-1 py-2 px-4 border rounded-md hover:bg-muted font-medium"
                    >
                        Cancelar
                    </button>
                    <button
                        type="submit"
                        disabled={loading}
                        className="flex-1 py-2 px-4 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 font-medium flex justify-center items-center gap-2"
                    >
                        {loading ? 'Guardando...' : <><Save size={18} /> Guardar Producto</>}
                    </button>
                </div>

            </form>
        </div>
    );
}
