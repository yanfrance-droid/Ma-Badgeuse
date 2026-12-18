/**
 * Créneaux de travail d'une journée : mêmes règles que le serveur
 * (backend/src/services/hoursService.ts), pour que la durée affichée pendant la
 * saisie soit exactement celle qui sera enregistrée.
 */
import { roundHours } from './format';

function toMinutes(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

/** Durée d'un créneau en minutes, avec passage de minuit (22:00 → 02:00 = 4 h). */
export function slotMinutes(start: string, end: string): number {
  const s = toMinutes(start);
  const e = toMinutes(end);
  return e >= s ? e - s : 24 * 60 - s + e;
}

/** Vrai si les deux créneaux se chevauchent (11:00 puis 11:00 est permis). */
export function slotsOverlap(start1: string, end1: string, start2: string, end2: string): boolean {
  const a1 = toMinutes(start1);
  const b1 = a1 + slotMinutes(start1, end1);
  const a2 = toMinutes(start2);
  const b2 = a2 + slotMinutes(start2, end2);
  for (const shift of [0, 24 * 60, -24 * 60]) {
    if (Math.max(a1, a2 + shift) < Math.min(b1, b2 + shift)) return true;
  }
  return false;
}

/** Heures faites : 1er créneau + 2e créneau s'il est rempli − pause. */
export function computeWorkedHours(
  start: string,
  end: string,
  breakMinutes: number,
  start2?: string | null,
  end2?: string | null
): number {
  if (!start || !end) return 0;
  let total = slotMinutes(start, end);
  if (start2 && end2) total += slotMinutes(start2, end2);
  return roundHours(Math.max(0, total - (breakMinutes || 0)) / 60);
}
