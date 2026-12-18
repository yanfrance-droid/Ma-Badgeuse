import type { DailyEntry } from '../types';

/**
 * Horaires d'une journée en texte : « 08:00 - 11:00 » ou, avec un second
 * créneau, « 08:00 - 11:00 / 14:00 - 16:00 ». Chaîne vide sans horaires.
 */
export function entryTimesLabel(entry: Pick<DailyEntry, 'start_time' | 'end_time' | 'start_time_2' | 'end_time_2'>, separator = ' - '): string {
  if (!entry.start_time || !entry.end_time) return '';
  const first = `${entry.start_time}${separator}${entry.end_time}`;
  return entry.start_time_2 && entry.end_time_2 ? `${first} / ${entry.start_time_2}${separator}${entry.end_time_2}` : first;
}
