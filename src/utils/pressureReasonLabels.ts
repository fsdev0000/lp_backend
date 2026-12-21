/**
 * Canonical labels for Founder Pressure Scan initial pressure/reason keys.
 * Kept as a leaf module to avoid circular imports across email, diagnostics, and PDF services.
 */
export const PRESSURE_REASON_LABELS: Record<string, string> = {
  founder_involvement: 'Progress still depends heavily on my personal involvement',
  decision_load: 'Too many decisions continue to concentrate around me',
  execution_rhythm: 'Execution and commitments slip without repeated intervention',
  leadership_ownership: 'Leaders hesitate to make decisions or take full ownership',
  operational_resilience: 'The organisation struggles when I am unavailable or focused elsewhere',
  unsure: 'I am not sure yet',
};

export function resolveOptionalPressureReasonLabel(raw?: string | null): string | null {
  const clean = (raw || '').trim();
  if (!clean) return null;
  return PRESSURE_REASON_LABELS[clean.toLowerCase()] || clean;
}
