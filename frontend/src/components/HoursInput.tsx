import React, { useEffect, useState } from 'react';
import { formatDuration, formatPlanningHours, parsePlanningHours } from '../utils/format';

/**
 * Champ de durée en heures et minutes : accepte « 1h30 », « 1:30 », « 1 h 30 »,
 * « 45min », « 2 » ou « 1,5 ». La valeur transmise est en heures décimales
 * (1h30 → 1,5) ; NaN tant que la saisie n'est pas une durée lisible.
 * Sous le champ, la durée comprise est rappelée (« = 1 h 30 ») pour vérification.
 */
export const HoursInput: React.FC<{
  value: number;
  onChange: (hours: number) => void;
  ariaLabel: string;
  id?: string;
  className?: string;
  placeholder?: string;
  required?: boolean;
  /** Affiche le rappel « = 1 h 30 » sous le champ (masqué dans les espaces étroits). */
  showHint?: boolean;
}> = ({ value, onChange, ariaLabel, id, className, placeholder = '1h30', required, showHint = true }) => {
  const toText = (v: number) => (Number.isFinite(v) ? formatPlanningHours(v) : '');
  const [text, setText] = useState<string>(toText(value));

  // La valeur change de l'extérieur (bouton +/-, autre onglet…) : on réécrit le champ,
  // sauf si le texte tapé correspond déjà à cette valeur (à la demi-minute près).
  useEffect(() => {
    const typed = parsePlanningHours(text);
    const same = Object.is(typed, value) || (Number.isFinite(typed) && Number.isFinite(value) && Math.abs(typed - value) < 1 / 120);
    if (!same) setText(toText(value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const parsed = parsePlanningHours(text);
  const invalid = text.trim() !== '' && !Number.isFinite(parsed);

  return (
    <div className="w-full">
      <input
        id={id}
        type="text"
        inputMode="text"
        autoComplete="off"
        aria-label={ariaLabel}
        aria-invalid={invalid || undefined}
        placeholder={placeholder}
        required={required}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          onChange(parsePlanningHours(e.target.value));
        }}
        onBlur={() => {
          // Remise en forme propre (« 1:30 » → « 1h30 ») une fois la saisie terminée.
          if (Number.isFinite(parsed)) setText(formatPlanningHours(parsed));
        }}
        className={`${className ?? ''} ${invalid ? '!border-rose-500 !ring-1 !ring-rose-500' : ''}`}
      />
      {showHint && (
        <p className={`text-[10px] mt-0.5 text-center font-semibold ${invalid ? 'text-rose-600 dark:text-rose-400' : 'text-slate-500 dark:text-slate-400'}`}>
          {invalid ? 'Durée non comprise : tapez par exemple 1h30, 1:30, 45min ou 2' : Number.isFinite(parsed) ? `= ${formatDuration(parsed)}` : 'Ex. : 1h30, 1:30, 45min'}
        </p>
      )}
    </div>
  );
};
