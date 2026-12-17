export function parseWeightFromProductName(nombre: string): number | null {
    const m = String(nombre || '').match(/(\d+(?:[.,]\d+)?)\s*g(?:r|s|ramos)?\b/i);
    if (!m) return null;
    const parsed = parseFloat(m[1].replace(',', '.'));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function isOilOrDropProductType(tipo?: string | null): boolean {
    return ['gotero', 'aceite', 'extracto'].includes(String(tipo || '').trim().toLowerCase());
}

export function validateProductWeight(params: {
    nombre: string;
    tipo?: string | null;
    peso_gramos: number | string | null | undefined;
}): {
    valid: boolean;
    error?: string;
    warning?: string;
    nameGrams: number | null;
} {
    const isOil = isOilOrDropProductType(params.tipo);
    const weight = Number(params.peso_gramos ?? 0);
    const nameGrams = parseWeightFromProductName(params.nombre);

    if (!isOil && (!Number.isFinite(weight) || weight <= 0)) {
        return {
            valid: false,
            error: 'El peso por unidad (gramos) debe ser mayor a 0 para este tipo de producto.',
            nameGrams,
        };
    }

    if (!isOil && nameGrams !== null && weight > 0 && nameGrams !== weight) {
        return {
            valid: true,
            warning: `Discrepancia detectada: el nombre sugiere ${nameGrams} g, pero el peso configurado es ${weight} g. Confirmá el valor antes de guardar.`,
            nameGrams,
        };
    }

    return { valid: true, nameGrams };
}
