export interface RequiredSocioAltaFields {
    nombre?: unknown;
    apellido?: unknown;
    dni?: unknown;
    email?: unknown;
    telefono?: unknown;
}

const REQUIRED_FIELD_LABELS: Record<keyof RequiredSocioAltaFields, string> = {
    nombre: 'nombre',
    apellido: 'apellido',
    dni: 'dni',
    email: 'email',
    telefono: 'telefono',
};

export function getMissingRequiredSocioFields(input: RequiredSocioAltaFields): Array<keyof RequiredSocioAltaFields> {
    const missing: Array<keyof RequiredSocioAltaFields> = [];
    for (const key of Object.keys(REQUIRED_FIELD_LABELS) as Array<keyof RequiredSocioAltaFields>) {
        if (!String(input[key] ?? '').trim()) {
            missing.push(key);
        }
    }
    return missing;
}

export function isValidSocioEmail(email: unknown): boolean {
    const clean = String(email ?? '').trim();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean);
}
