import { db } from '../database';
import { localToday } from '../http';
import { getUserNumberSetting } from './settingsService';
import { AnnualCockpitSummary, AnnualMonthItem, GlobalCockpitSummary, MonthSummary } from '../types';

/**
 * Convertit 'HH:mm' en minutes depuis minuit
 */
export function timeToMinutes(timeStr: string): number {
  if (!timeStr) return 0;
  const [hours, minutes] = timeStr.split(':').map(Number);
  return (hours || 0) * 60 + (minutes || 0);
}

/**
 * Précision des heures stockées et calculées : 4 décimales (≈ 0,4 seconde).
 * Avec 2 décimales, 1 h 20 devenait 1,33 h (1 h 19,8) et l'erreur s'additionnait
 * au fil des jours (20 jours de 3 h 20 affichaient 66 h 36 au lieu de 66 h 40).
 * Les totaux affichés restent arrondis à 2 décimales, une seule fois, à la fin.
 */
export function roundHours(hours: number): number {
  return Math.round(hours * 10000) / 10000;
}

/** Durée d'un créneau en minutes, avec passage de minuit (22:00 → 02:00 = 4 h). */
export function slotMinutes(startTime: string, endTime: string): number {
  const startMin = timeToMinutes(startTime);
  const endMin = timeToMinutes(endTime);
  return endMin >= startMin ? endMin - startMin : 24 * 60 - startMin + endMin;
}

/** Créneau en minutes sur deux jours : [début, fin], la fin pouvant dépasser minuit. */
function slotRange(startTime: string, endTime: string): [number, number] {
  const start = timeToMinutes(startTime);
  return [start, start + slotMinutes(startTime, endTime)];
}

/** Vrai si les deux créneaux se chevauchent (un simple contact, 11:00 puis 11:00, est permis). */
export function slotsOverlap(start1: string, end1: string, start2: string, end2: string): boolean {
  const [a1, b1] = slotRange(start1, end1);
  const [a2, b2] = slotRange(start2, end2);
  // Le second créneau est comparé tel quel et décalé d'un jour (cas d'un premier créneau de nuit).
  for (const shift of [0, 24 * 60, -24 * 60]) {
    if (Math.max(a1, a2 + shift) < Math.min(b1, b2 + shift)) return true;
  }
  return false;
}

/**
 * Calcule la durée travaillée en heures (décimales) : premier créneau, plus le
 * second s'il est renseigné, moins la pause. Gère le passage de minuit.
 * Exemple : 08:00-11:00 et 14:00-16:00, sans pause → 5 h.
 */
export function computeActualHours(
  startTime: string | null,
  endTime: string | null,
  breakMinutes: number = 0,
  startTime2: string | null = null,
  endTime2: string | null = null
): number {
  if (!startTime || !endTime) return 0;
  let totalMin = slotMinutes(startTime, endTime);
  if (startTime2 && endTime2) totalMin += slotMinutes(startTime2, endTime2);
  const effectiveMin = Math.max(0, totalMin - (breakMinutes || 0));
  return roundHours(effectiveMin / 60);
}

/**
 * Calcule l'écart journalier en tenant compte du statut et de sa règle comptable
 */
export function computeDailyDelta(
  entry: {
    expected_hours: number;
    actual_hours: number;
    accounting_rule?: string;
  },
  isUnworkedFuture: boolean = false
): { delta: number; positive: number; negative: number } {
  // Une journée future non travaillée et non déclarée n'engendre aucune dette prématurée
  if (isUnworkedFuture) {
    return { delta: 0, positive: 0, negative: 0 };
  }

  const expected = Number(entry.expected_hours || 0);
  const actual = Number(entry.actual_hours || 0);

  switch (entry.accounting_rule) {
    // Jour neutre (jour à 0 h) et vacances scolaires : aucune heure n'est due,
    // les heures éventuellement faites comptent entièrement en plus.
    case 'NEUTRAL':
    case 'VARIABLE': {
      const delta = actual > 0 ? roundHours(actual) : 0;
      return { delta, positive: delta, negative: 0 };
    }
    // Absence avec maintien (congé payé, maladie, férié...) : les heures prévues
    // sont réputées faites, aucune dette ne peut apparaître.
    case 'MAINTAINED': {
      const delta = roundHours(Math.max(actual, expected) - expected);
      return { delta, positive: delta > 0 ? delta : 0, negative: 0 };
    }
    // DEDUCTED (absence à rattraper), CUSTOM et journée travaillée sans statut :
    // écart réel entre heures faites et heures prévues.
    default: {
      const delta = roundHours(actual - expected);
      return { delta, positive: delta > 0 ? delta : 0, negative: delta < 0 ? -delta : 0 };
    }
  }
}

/** Une journée future sans heures ni statut ne crée pas de dette anticipée. */
export function isUnworkedFutureEntry(row: { entry_date?: string; actual_hours?: number; status_id?: number | null }, todayStr: string): boolean {
  return Boolean(row.entry_date && row.entry_date > todayStr && Number(row.actual_hours || 0) === 0 && !row.status_id);
}

/**
 * Calcule le tableau de bord :
 * - cumul brut des heures en plus et des heures dues, depuis toujours ;
 * - régularisations manuelles appliquées à chaque compteur ;
 * - compensation : les heures en plus effacent d'abord les heures dues, seul le
 *   reste est affiché (« On me doit » ou « Je dois ») ;
 * - bilan du mois demandé et décompte des journées.
 */
export async function getGlobalCockpitSummary(userId: number, targetYearMonth?: string): Promise<GlobalCockpitSummary> {
  const todayStr = localToday();
  const currentYm = targetYearMonth || todayStr.slice(0, 7);

  // 1. Récupération de tous les pointages de l'utilisateur avec les règles comptables associées
  const entries = await db.all<any>(`
    SELECT 
      d.*,
      s.accounting_rule,
      s.label as status_label,
      s.color_hex as status_color
    FROM daily_entries d
    LEFT JOIN status_catalog s ON d.status_id = s.id
    WHERE d.user_id = ?
  `, [userId]);

  // 2. Récupération de toutes les régularisations dont la date d'effet est atteinte (<= aujourd'hui)
  const regularizations = await db.all<any>(`
    SELECT counter_type, COALESCE(operation_type, 'SETTLE') as operation_type, amount_hours
    FROM regularizations
    WHERE user_id = ? AND reg_date <= ?
  `, [userId, todayStr]);

  let netRegPositive = 0;
  let netRegNegative = 0;
  for (const reg of regularizations) {
    const isAdd = reg.operation_type === 'ADD';
    const amt = Number(reg.amount_hours || 0);
    if (reg.counter_type === 'POSITIVE') {
      if (isAdd) {
        netRegPositive += amt;
      } else {
        netRegPositive -= amt;
      }
    } else if (reg.counter_type === 'NEGATIVE') {
      if (isAdd) {
        netRegNegative += amt;
      } else {
        netRegNegative -= amt;
      }
    }
  }

  // 3. Calculs des cumuls historiques globaux (Indépendance absolue)
  let sumPositiveAllTime = 0;
  let sumNegativeAllTime = 0;

  // Calculs spécifiques au mois ciblé
  let monthExpected = 0;
  let monthActual = 0;
  let monthPositiveDelta = 0;
  let monthNegativeDelta = 0;

  let countAbove = 0;
  let countBelow = 0;
  let countExact = 0;
  let countZeroOrAbsent = 0;
  let totalMonthDays = 0;

  for (const row of entries) {
    const isUnworkedFuture = isUnworkedFutureEntry(row, todayStr);
    const { delta, positive, negative } = computeDailyDelta(row, isUnworkedFuture);

    // Les journées futures non encore travaillées ne gonflent pas la dette
    if (!isUnworkedFuture) {
      sumPositiveAllTime += positive;
      sumNegativeAllTime += negative;
    }

    // Si l'entrée appartient au mois analysé
    if (row.entry_date && row.entry_date.startsWith(currentYm)) {
      totalMonthDays++;
      monthExpected += Number(row.expected_hours || 0);
      monthActual += Number(row.actual_hours || 0);
      monthPositiveDelta += positive;
      monthNegativeDelta += negative;

      if (delta > 0) countAbove++;
      else if (delta < 0) countBelow++;
      else if (Number(row.expected_hours || 0) === 0 && Number(row.actual_hours || 0) === 0) countZeroOrAbsent++;
      else countExact++;
    }
  }

  // 4. Objectif mensuel contractuel
  const targetRow = await db.get<any>(`
    SELECT target_hours, is_validated, validated_at 
    FROM monthly_targets 
    WHERE user_id = ? AND year_month = ?
  `, [userId, currentYm]);

  const monthlyTargetHours =
    targetRow && targetRow.target_hours !== undefined && targetRow.target_hours !== null
      ? Number(targetRow.target_hours)
      : await getUserNumberSetting(userId, 'default_monthly_target');

  // Soldes bruts cumulés après régularisations manuelles (ajouts ou déductions).
  // Une régularisation ne peut plus dépasser le solde (contrôle à l'enregistrement) ;
  // le plancher à 0 ne sert qu'aux données saisies avant ce contrôle.
  // Valeurs exactes (4 décimales) : la compensation se fait avant l'arrondi d'affichage.
  const grossPositive = Math.max(0, roundHours(sumPositiveAllTime + netRegPositive));
  const grossNegative = Math.max(0, roundHours(sumNegativeAllTime + netRegNegative));

  // Compensation : les heures en plus effacent d'abord les heures dues.
  // Exemple : 4 h dues et 6 h en plus → 0 h due et +2 h à récupérer.
  let totalPositiveBalance = 0;
  let totalNegativeBalance = 0;

  if (grossPositive >= grossNegative) {
    totalPositiveBalance = roundHours(grossPositive - grossNegative);
    totalNegativeBalance = 0;
  } else {
    totalPositiveBalance = 0;
    totalNegativeBalance = roundHours(grossNegative - grossPositive);
  }

  const monthSummary: MonthSummary = {
    year_month: currentYm,
    target_hours: roundHours(monthlyTargetHours),
    expected_hours: roundHours(monthExpected),
    actual_hours: roundHours(monthActual),
    // Solde selon les règles du jour (une absence neutre ne compte pas), et non « fait − prévu ».
    delta_hours: roundHours(monthPositiveDelta - monthNegativeDelta),
    positive_delta: roundHours(monthPositiveDelta),
    negative_delta: roundHours(monthNegativeDelta),
    is_validated: Boolean(targetRow?.is_validated),
    validated_at: targetRow?.validated_at || null
  };

  return {
    // Soldes à 4 décimales : un solde de 1 h 20 vaut 1,3333 h, et une déduction
    // saisie « 1h20 » le solde exactement (au lieu d'être refusée face à 1,33).
    total_positive_balance: totalPositiveBalance,
    total_negative_balance: totalNegativeBalance,
    gross_positive_hours: grossPositive,
    gross_negative_hours: grossNegative,
    current_month: monthSummary,
    days_counts: {
      above_quota: countAbove,
      below_quota: countBelow,
      exact_quota: countExact,
      zero_or_absent: countZeroOrAbsent,
      total_days: totalMonthDays
    }
  };
}

/**
 * Détermine l'année de rentrée scolaire (Septembre Y à Août Y+1) pour une date donnée
 */
export function getCurrentSchoolYearStart(date: Date = new Date()): number {
  const year = date.getFullYear();
  const month = date.getMonth() + 1; // 1 to 12
  // De Septembre (9) à Décembre (12) -> début = year
  // De Janvier (1) à Août (8) -> début = year - 1
  return month >= 9 ? year : year - 1;
}

const FRENCH_MONTH_NAMES: Record<string, string> = {
  '01': 'Janvier',
  '02': 'Février',
  '03': 'Mars',
  '04': 'Avril',
  '05': 'Mai',
  '06': 'Juin',
  '07': 'Juillet',
  '08': 'Août',
  '09': 'Septembre',
  '10': 'Octobre',
  '11': 'Novembre',
  '12': 'Décembre',
};

/**
 * Calcule le bilan annuel scolaire complet (Septembre à Août) avec décompte du quota d'heures
 */
export async function getAnnualCockpitSummary(userId: number, startYear: number): Promise<AnnualCockpitSummary> {
  const endYear = startYear + 1;
  const schoolYearLabel = `${startYear} - ${endYear}`;
  const startMonth = `${startYear}-09`;
  const endMonth = `${endYear}-08`;

  const annualContractHours = await getUserNumberSetting(userId, 'annual_target_hours');
  const defaultMonthlyTarget = await getUserNumberSetting(userId, 'default_monthly_target');

  // 2. Générer la liste des 12 mois de septembre à août
  const monthKeys: string[] = [];
  for (let m = 9; m <= 12; m++) {
    monthKeys.push(`${startYear}-${String(m).padStart(2, '0')}`);
  }
  for (let m = 1; m <= 8; m++) {
    monthKeys.push(`${endYear}-${String(m).padStart(2, '0')}`);
  }

  // 3. Récupérer toutes les entrées de la période pour cet utilisateur
  const entries = await db.all<any>(`
    SELECT 
      d.*,
      s.accounting_rule,
      s.is_default_absence
    FROM daily_entries d
    LEFT JOIN status_catalog s ON d.status_id = s.id
    WHERE d.user_id = ? AND d.entry_date >= ? AND d.entry_date <= ?
    ORDER BY d.entry_date ASC
  `, [userId, `${startYear}-09-01`, `${endYear}-08-31`]);

  // 4. Récupérer les cibles mensuelles configurées pour cet utilisateur
  const targets = await db.all<any>(`
    SELECT year_month, target_hours, is_validated
    FROM monthly_targets
    WHERE user_id = ? AND year_month >= ? AND year_month <= ?
  `, [userId, startMonth, endMonth]);
  const targetsMap = new Map<string, { target_hours: number; is_validated: number }>();
  for (const t of targets) {
    targetsMap.set(t.year_month, {
      target_hours: Number(t.target_hours),
      is_validated: Number(t.is_validated)
    });
  }

  const todayStr = localToday();

  // 5. Construire le bilan par mois
  const monthItems: AnnualMonthItem[] = [];
  let totalWorkedHours = 0;
  let totalExpectedHours = 0;
  let totalTargetHours = 0;
  let totalWorkedDays = 0;
  let totalAbsenceDays = 0;
  let totalPositiveDelta = 0;
  let totalNegativeDelta = 0;

  for (const ym of monthKeys) {
    const [yStr, mStr] = ym.split('-');
    const mName = `${FRENCH_MONTH_NAMES[mStr] || mStr} ${yStr}`;
    const targetInfo = targetsMap.get(ym);
    const targetH = targetInfo ? targetInfo.target_hours : defaultMonthlyTarget;
    const isValidated = targetInfo ? Boolean(targetInfo.is_validated) : false;

    let mExpected = 0;
    let mActual = 0;
    let mPos = 0;
    let mNeg = 0;
    let mWorkedDays = 0;
    let mAbsenceDays = 0;

    const monthEntries = entries.filter((e) => e.entry_date && e.entry_date.startsWith(ym));

    for (const row of monthEntries) {
      const { positive, negative } = computeDailyDelta(row, isUnworkedFutureEntry(row, todayStr));

      mExpected += Number(row.expected_hours || 0);
      mActual += Number(row.actual_hours || 0);
      mPos += positive;
      mNeg += negative;

      if (Number(row.actual_hours || 0) > 0) {
        mWorkedDays++;
      }
      if (row.status_id) {
        mAbsenceDays++;
      }
    }

    const mDelta = roundHours(mPos - mNeg);
    const roundedActual = roundHours(mActual);
    const roundedExpected = roundHours(mExpected);
    const roundedPos = roundHours(mPos);
    const roundedNeg = roundHours(mNeg);

    monthItems.push({
      year_month: ym,
      month_name: mName,
      target_hours: targetH,
      expected_hours: roundedExpected,
      actual_hours: roundedActual,
      delta_hours: mDelta,
      positive_delta: roundedPos,
      negative_delta: roundedNeg,
      worked_days: mWorkedDays,
      absence_days: mAbsenceDays,
      is_validated: isValidated
    });

    // Totaux cumulés sur les valeurs exactes : arrondir chaque mois puis additionner
    // pouvait décaler le total de plusieurs minutes sur l'année.
    totalWorkedHours += mActual;
    totalExpectedHours += mExpected;
    totalTargetHours += targetH;
    totalWorkedDays += mWorkedDays;
    totalAbsenceDays += mAbsenceDays;
    totalPositiveDelta += mPos;
    totalNegativeDelta += mNeg;
  }

  totalWorkedHours = roundHours(totalWorkedHours);
  totalExpectedHours = roundHours(totalExpectedHours);
  totalTargetHours = roundHours(totalTargetHours);
  totalPositiveDelta = roundHours(totalPositiveDelta);
  totalNegativeDelta = roundHours(totalNegativeDelta);

  // Décompte par rapport au quota d'heures annuel
  const remainingContractHours = Math.max(0, roundHours(annualContractHours - totalWorkedHours));
  const overtimeContractHours = Math.max(0, roundHours(totalWorkedHours - annualContractHours));
  const progressPercent = annualContractHours > 0
    ? Math.min(100, Math.round((totalWorkedHours / annualContractHours) * 1000) / 10)
    : 100;

  return {
    school_year: schoolYearLabel,
    start_year: startYear,
    end_year: endYear,
    start_month: startMonth,
    end_month: endMonth,
    annual_contract_hours: annualContractHours,
    total_worked_hours: totalWorkedHours,
    total_expected_hours: totalExpectedHours,
    total_target_hours: totalTargetHours,
    remaining_contract_hours: remainingContractHours,
    overtime_contract_hours: overtimeContractHours,
    progress_percent: progressPercent,
    total_worked_days: totalWorkedDays,
    total_absence_days: totalAbsenceDays,
    total_positive_delta: totalPositiveDelta,
    total_negative_delta: totalNegativeDelta,
    months: monthItems
  };
}
