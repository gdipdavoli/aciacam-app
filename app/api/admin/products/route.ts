import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireStaff } from '@/app/lib/api-auth';
import { validateProductWeight } from '@/app/lib/product-weight-validation';

export const runtime = 'nodejs';

const supabaseAdmin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
);

export async function POST(request: NextRequest) {
    try {
        const access = await requireStaff(request, supabaseAdmin);
        if (access.response || !access.user) {
            return access.response || NextResponse.json({ error: 'No autorizado' }, { status: 401 });
        }

        const body = await request.json().catch(() => null);
        if (!body || typeof body !== 'object') {
            return NextResponse.json({ error: 'Payload inválido' }, { status: 400 });
        }

        const nombre = String(body.nombre || '').trim();
        if (!nombre) {
            return NextResponse.json({ error: 'El nombre del producto es obligatorio' }, { status: 400 });
        }

        const weightCheck = validateProductWeight({
            nombre,
            tipo: body.tipo,
            peso_gramos: body.peso_gramos,
        });
        if (!weightCheck.valid) {
            return NextResponse.json({ error: weightCheck.error || 'Peso inválido' }, { status: 400 });
        }

        const pesoGramos = Number(body.peso_gramos || 0);
        const stock = Math.max(0, Number(body.stockDisponible ?? body.stock_disponible ?? 0));
        const aporteUnidad =
            body.aporte_unidad !== undefined && body.aporte_unidad !== null && body.aporte_unidad !== ''
                ? Number(body.aporte_unidad)
                : null;

        if (aporteUnidad === null || !Number.isFinite(aporteUnidad) || aporteUnidad < 0) {
            return NextResponse.json(
                { error: 'El aporte individual del producto es obligatorio y debe ser un número mayor o igual a 0.' },
                { status: 400 }
            );
        }

        const insertRow: Record<string, any> = {
            nombre,
            tipo: String(body.tipo || 'flor').trim(),
            descripcion: body.descripcion ? String(body.descripcion) : '',
            categoria: body.categoria ? String(body.categoria) : '',
            stock_disponible: stock,
            activo: body.activo !== undefined ? Boolean(body.activo) : true,
            imagen: body.imagen || null,
            peso_gramos: pesoGramos,
            precio: aporteUnidad ?? 0,
        };
        if (aporteUnidad !== null) {
            insertRow.aporte_unidad = aporteUnidad;
        }

        const { data: created, error } = await supabaseAdmin
            .from('products')
            .insert(insertRow)
            .select('*')
            .single();

        if (error) {
            return NextResponse.json({ error: error.message }, { status: 500 });
        }

        const { data: actorSocio } = await supabaseAdmin
            .from('socios')
            .select('id')
            .eq('auth_user_id', access.user.id)
            .maybeSingle();

        await supabaseAdmin.from('audit_logs').insert({
            user_id: access.user.id,
            actor_socio_id: actorSocio?.id || null,
            action: 'PRODUCT_CREATED',
            entity_type: 'PRODUCT',
            entity_id: created.id,
            details: { nombre: created.nombre, tipo: created.tipo, peso_gramos: created.peso_gramos },
        });

        return NextResponse.json(created, { status: 201 });
    } catch (e: any) {
        return NextResponse.json({ error: e?.message || 'Error creando producto' }, { status: 500 });
    }
}
