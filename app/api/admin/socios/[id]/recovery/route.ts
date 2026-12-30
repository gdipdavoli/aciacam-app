import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireStaff } from '@/app/lib/api-auth';

export const runtime = 'nodejs';

const supabaseAdmin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
);

export async function POST(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const access = await requireStaff(request, supabaseAdmin);
        if (access.response || !access.user) {
            return access.response || NextResponse.json({ error: 'No autorizado' }, { status: 401 });
        }

        const { id } = await context.params;
        if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
            return NextResponse.json({ error: 'ID de socio inválido' }, { status: 400 });
        }

        const { data: socio, error: socioErr } = await supabaseAdmin
            .from('socios')
            .select('id, auth_user_id, email, nombre, apellido, status, bloqueado')
            .eq('id', id)
            .maybeSingle();

        if (socioErr || !socio) {
            return NextResponse.json({ error: 'Socio no encontrado' }, { status: 404 });
        }

        if (!socio.auth_user_id) {
            return NextResponse.json(
                { error: 'El socio aún no activó su cuenta. Usá el botón de invitación.' },
                { status: 409 }
            );
        }

        const cleanEmail = String(socio.email || '').trim().toLowerCase();
        if (!cleanEmail) {
            return NextResponse.json({ error: 'El socio no tiene un correo electrónico registrado' }, { status: 400 });
        }

        const origin = request.nextUrl.origin || 'https://app.aciacam.org';
        const { data: linkData, error: linkErr } = await supabaseAdmin.auth.admin.generateLink({
            type: 'recovery',
            email: cleanEmail,
            options: {
                redirectTo: `${origin}/reset-password`,
            },
        });

        const hashedToken = linkData?.properties?.hashed_token;
        if (linkErr || !hashedToken) {
            return NextResponse.json(
                { error: linkErr?.message || 'No se pudo generar el enlace de recuperación.' },
                { status: 500 }
            );
        }

        const recoveryUrl = `${origin}/reset-password?token_hash=${encodeURIComponent(hashedToken)}&type=recovery`;

        await supabaseAdmin.from('audit_logs').insert({
            user_id: access.user.id,
            action: 'GENERATE_PASSWORD_RECOVERY_LINK',
            entity_type: 'SOCIO',
            entity_id: socio.id,
            details: {
                socio_id: socio.id,
                auth_user_id: socio.auth_user_id,
                email: cleanEmail,
            },
        });

        return NextResponse.json({
            success: true,
            email: cleanEmail,
            recoveryUrl,
        });
    } catch (err: any) {
        return NextResponse.json(
            { error: err?.message || 'Error interno al generar enlace de recuperación' },
            { status: 500 }
        );
    }
}
