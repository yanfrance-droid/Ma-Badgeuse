/**
 * Sauvegarde externe de la base vers Nextcloud (WebDAV).
 *
 * Double authentification : l'application ne connaît jamais le mot de passe
 * principal du compte Nextcloud. Elle utilise un « mot de passe d'application »,
 * obtenu soit automatiquement par le Login Flow v2 de Nextcloud (l'administrateur
 * se connecte dans Nextcloud, 2FA comprise, puis autorise l'accès), soit créé à la
 * main dans Nextcloud (Paramètres personnels → Sécurité). Un mot de passe
 * d'application n'est pas soumis à la 2FA, ne donne pas accès aux réglages de
 * sécurité du compte et peut être révoqué à tout moment.
 *
 * Le mot de passe d'application est chiffré (AES-256-GCM) avec une clé stockée
 * dans data/secret.key, hors de la base : les fichiers de sauvegarde (y compris
 * ceux envoyés sur Nextcloud) ne permettent donc pas de le retrouver.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { db, getDatabasePath } from '../database';
import { HttpError, badRequest } from '../http';
import { createExportSnapshot } from './backupService';

const USER_AGENT = 'Ma Badgeuse (sauvegarde Nextcloud)';
const REMOTE_PREFIX = 'ma-badgeuse_';
const REQUEST_TIMEOUT_MS = 20_000;
const UPLOAD_TIMEOUT_MS = 5 * 60_000;
const LOGIN_FLOW_TTL_MS = 20 * 60_000;

export type NextcloudFrequency = 'daily' | 'weekly';

const KEYS = {
  enabled: 'nextcloud_enabled',
  url: 'nextcloud_url',
  loginName: 'nextcloud_login_name',
  userId: 'nextcloud_user_id',
  password: 'nextcloud_app_password',
  folder: 'nextcloud_folder',
  frequency: 'nextcloud_frequency',
  keep: 'nextcloud_keep',
  hour: 'nextcloud_hour',
  weekday: 'nextcloud_weekday',
  lastSuccessAt: 'nextcloud_last_success_at',
  lastAttemptAt: 'nextcloud_last_attempt_at',
  lastError: 'nextcloud_last_error',
  lastFile: 'nextcloud_last_file'
} as const;

const DEFAULT_FOLDER = 'Sauvegardes/MaBadgeuse';
const DEFAULT_KEEP = 30;
const DEFAULT_HOUR = 2;
const DEFAULT_WEEKDAY = 1; // lundi (1 = lundi … 7 = dimanche)
/** Après un échec, nouvel essai au plus une fois par heure. */
const RETRY_DELAY_MS = 60 * 60 * 1000;

// ----------------------------------------------------------------------------
// Chiffrement du mot de passe d'application
// ----------------------------------------------------------------------------

function secretKeyPath(): string {
  return path.join(path.dirname(getDatabasePath()), 'secret.key');
}

function secretKey(): Buffer {
  const file = secretKeyPath();
  if (fs.existsSync(file)) {
    const key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
    if (key.length === 32) return key;
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(file, key.toString('hex'), { mode: 0o600 });
  return key;
}

function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secretKey(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `v1:${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${data.toString('hex')}`;
}

function decrypt(stored: string): string | null {
  const parts = stored.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', secretKey(), Buffer.from(parts[1], 'hex'));
    decipher.setAuthTag(Buffer.from(parts[2], 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(parts[3], 'hex')), decipher.final()]).toString('utf8');
  } catch {
    // Clé différente (base restaurée depuis un autre serveur) : il faut se reconnecter.
    return null;
  }
}

// ----------------------------------------------------------------------------
// Réglages (table app_settings)
// ----------------------------------------------------------------------------

async function readSettings(): Promise<Record<string, string>> {
  const rows = await db.all<{ setting_key: string; setting_value: string }>(
    `SELECT setting_key, setting_value FROM app_settings WHERE setting_key LIKE 'nextcloud_%'`
  );
  return Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
}

async function writeSettings(values: Record<string, string | null>): Promise<void> {
  await db.transaction(async () => {
    for (const [key, value] of Object.entries(values)) {
      if (value === null) {
        await db.run(`DELETE FROM app_settings WHERE setting_key = ?`, [key]);
      } else {
        await db.run(
          `INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
           ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = CURRENT_TIMESTAMP`,
          [key, value]
        );
      }
    }
  });
}

interface Credentials {
  url: string;
  loginName: string;
  password: string;
}

interface FullConfig {
  enabled: boolean;
  url: string;
  loginName: string;
  userId: string;
  password: string | null;
  passwordUnreadable: boolean;
  folder: string;
  frequency: NextcloudFrequency;
  keep: number;
  hour: number;
  weekday: number;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  lastFile: string | null;
}

async function loadConfig(): Promise<FullConfig> {
  const s = await readSettings();
  const stored = s[KEYS.password] || '';
  const password = stored ? decrypt(stored) : null;
  const keep = Number(s[KEYS.keep]);
  const hour = Number(s[KEYS.hour] ?? DEFAULT_HOUR);
  const weekday = Number(s[KEYS.weekday] ?? DEFAULT_WEEKDAY);
  return {
    enabled: s[KEYS.enabled] === '1',
    url: s[KEYS.url] || '',
    loginName: s[KEYS.loginName] || '',
    userId: s[KEYS.userId] || '',
    password,
    passwordUnreadable: Boolean(stored) && password === null,
    folder: s[KEYS.folder] || DEFAULT_FOLDER,
    frequency: s[KEYS.frequency] === 'weekly' ? 'weekly' : 'daily',
    keep: Number.isInteger(keep) && keep >= 1 ? keep : DEFAULT_KEEP,
    hour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : DEFAULT_HOUR,
    weekday: Number.isInteger(weekday) && weekday >= 1 && weekday <= 7 ? weekday : DEFAULT_WEEKDAY,
    lastSuccessAt: s[KEYS.lastSuccessAt] || null,
    lastAttemptAt: s[KEYS.lastAttemptAt] || null,
    lastError: s[KEYS.lastError] || null,
    lastFile: s[KEYS.lastFile] || null
  };
}

/** Vue publique de la configuration : le mot de passe n'est jamais renvoyé. */
export async function getNextcloudConfig() {
  const c = await loadConfig();
  return {
    enabled: c.enabled,
    url: c.url,
    login_name: c.loginName,
    user_id: c.userId,
    has_password: Boolean(c.password),
    password_unreadable: c.passwordUnreadable,
    folder: c.folder,
    frequency: c.frequency,
    keep: c.keep,
    hour: c.hour,
    weekday: c.weekday,
    next_run_at: c.enabled ? nextRunAt(c).toISOString() : null,
    last_success_at: c.lastSuccessAt,
    last_attempt_at: c.lastAttemptAt,
    last_error: c.lastError,
    last_file: c.lastFile,
    uploading
  };
}

// ----------------------------------------------------------------------------
// Validation
// ----------------------------------------------------------------------------

/** Adresse de base du serveur Nextcloud (http/https, sans /index.php ni barre finale). */
export function normalizeServerUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw badRequest("L'adresse du serveur Nextcloud est obligatoire.");
  let raw = value.trim();
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw badRequest("Adresse du serveur Nextcloud invalide (exemple : https://cloud.exemple.fr).");
  }
  if (parsed.username || parsed.password) throw badRequest("L'adresse ne doit pas contenir d'identifiant ni de mot de passe.");
  let pathname = parsed.pathname.replace(/\/+$/, '');
  // Adresse copiée depuis le navigateur (…/index.php/apps/files, …/login) : on garde la racine.
  pathname = pathname.replace(/\/(index\.php|remote\.php|apps|login)(\/.*)?$/i, '');
  return `${parsed.protocol}//${parsed.host}${pathname}`;
}

/**
 * Extrait le chemin du dossier de ce que l'administrateur a saisi ou collé :
 * - chemin simple : « Sauvegardes/MaBadgeuse », « /Sauvegardes/MaBadgeuse/ » ;
 * - chemin à la Windows : « Sauvegardes\MaBadgeuse » ;
 * - adresse copiée depuis Nextcloud : « https://cloud/…/apps/files/?dir=/Sauvegardes » ;
 * - adresse WebDAV : « https://cloud/remote.php/dav/files/julie/Sauvegardes ».
 */
function folderFromInput(raw: string): string {
  const value = raw.trim().replace(/^["']+|["']+$/g, '').trim();
  if (!/^https?:\/\//i.test(value)) return value.replace(/\\/g, '/');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw badRequest('Adresse de dossier illisible. Saisissez simplement le chemin, par exemple : Sauvegardes/MaBadgeuse');
  }
  const dir = parsed.searchParams.get('dir');
  if (dir !== null) return dir;
  const pathname = decodeURIComponent(parsed.pathname);
  const dav = /\/remote\.php\/(?:dav\/files\/[^/]+|webdav)\/(.*)$/i.exec(pathname);
  if (dav) return dav[1];
  throw badRequest(
    "Cette adresse ne contient pas de dossier. Saisissez simplement le chemin du dossier dans Nextcloud, par exemple : Sauvegardes/MaBadgeuse"
  );
}

function normalizeFolder(value: unknown): string {
  if (value === undefined || value === null || value === '') return DEFAULT_FOLDER;
  if (typeof value !== 'string') throw badRequest('Le dossier doit être un texte.');
  const segments = folderFromInput(value).split('/').map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return DEFAULT_FOLDER;
  for (const segment of segments) {
    if (segment === '.' || segment === '..') throw badRequest('Le chemin du dossier ne doit pas contenir « . » ni « .. ».');
    const bad = /[:*?"<>|\u0000-\u001f]/.exec(segment);
    if (bad) {
      const shown = bad[0] < ' ' ? 'caractère invisible' : `« ${bad[0]} »`;
      throw badRequest(
        `Nom de dossier invalide : ${shown} dans « ${segment} ». Saisissez seulement le chemin du dossier dans Nextcloud, par exemple : Sauvegardes/MaBadgeuse`
      );
    }
  }
  const folder = segments.join('/');
  if (folder.length > 200) throw badRequest('Le chemin du dossier est trop long.');
  return folder;
}

// ----------------------------------------------------------------------------
// Client WebDAV / OCS
// ----------------------------------------------------------------------------

function authHeader(c: Credentials): string {
  return `Basic ${Buffer.from(`${c.loginName}:${c.password}`).toString('base64')}`;
}

async function call(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('User-Agent', USER_AGENT);
  try {
    return await fetch(url, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(init.timeoutMs ?? REQUEST_TIMEOUT_MS) });
  } catch (err: any) {
    const cause = err?.cause?.code || err?.cause?.message || err?.name || err?.message || 'inconnue';
    if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(String(cause))) {
      throw new HttpError(502, `Certificat HTTPS du serveur Nextcloud refusé (${cause}).`);
    }
    if (err?.name === 'TimeoutError') {
      throw new HttpError(504, 'Le serveur Nextcloud ne répond pas (délai dépassé).');
    }
    throw new HttpError(502, `Serveur Nextcloud injoignable depuis Ma Badgeuse (${cause}). Vérifiez l'adresse.`);
  }
}

function explainStatus(status: number, action: string): HttpError {
  if (status === 401) {
    return new HttpError(
      502,
      `${action} : identifiants refusés par Nextcloud. Si la double authentification est activée, le mot de passe principal ne fonctionne pas : reconnectez-vous ou utilisez un mot de passe d'application.`
    );
  }
  if (status === 403) return new HttpError(502, `${action} : accès refusé par Nextcloud (droits insuffisants ou mot de passe d'application révoqué).`);
  if (status === 404) return new HttpError(502, `${action} : adresse introuvable sur le serveur Nextcloud. Vérifiez l'adresse saisie.`);
  if (status === 507) return new HttpError(502, `${action} : espace de stockage Nextcloud plein.`);
  if (status >= 300 && status < 400) {
    return new HttpError(502, `${action} : le serveur redirige ailleurs (code ${status}). Saisissez l'adresse exacte, en https.`);
  }
  return new HttpError(502, `${action} : réponse inattendue de Nextcloud (code ${status}).`);
}

function davBase(url: string, userId: string): string {
  return `${url}/remote.php/dav/files/${encodeURIComponent(userId)}`;
}

function folderUrl(url: string, userId: string, folder: string): string {
  return `${davBase(url, userId)}/${folder.split('/').map(encodeURIComponent).join('/')}`;
}

/** Identifiant interne de l'utilisateur (peut différer du nom de connexion, ex. connexion par e-mail). */
async function fetchUserId(c: Credentials): Promise<string> {
  const res = await call(`${c.url}/ocs/v1.php/cloud/user?format=json`, {
    headers: { Authorization: authHeader(c), 'OCS-APIRequest': 'true', Accept: 'application/json' }
  });
  if (!res.ok) throw explainStatus(res.status, 'Connexion');
  const json: any = await res.json().catch(() => null);
  const id = json?.ocs?.data?.id;
  if (typeof id !== 'string' || !id) throw new HttpError(502, "Connexion : réponse de Nextcloud illisible. Est-ce bien l'adresse d'un serveur Nextcloud ?");
  return id;
}

/** Crée le dossier et ses parents s'ils n'existent pas. */
async function ensureFolder(c: Credentials, userId: string, folder: string): Promise<void> {
  let current = '';
  for (const segment of folder.split('/')) {
    current = current ? `${current}/${segment}` : segment;
    const res = await call(folderUrl(c.url, userId, current), { method: 'MKCOL', headers: { Authorization: authHeader(c) } });
    // 201 : créé ; 405 : existe déjà.
    if (res.status !== 201 && res.status !== 405) throw explainStatus(res.status, `Création du dossier « ${current} »`);
  }
}

async function listRemoteBackups(c: Credentials, userId: string, folder: string): Promise<string[]> {
  const res = await call(`${folderUrl(c.url, userId, folder)}/`, {
    method: 'PROPFIND',
    headers: { Authorization: authHeader(c), Depth: '1', 'Content-Type': 'application/xml' },
    body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>'
  });
  if (res.status !== 207) throw explainStatus(res.status, 'Lecture du dossier');
  const xml = await res.text();
  const names = new Set<string>();
  for (const match of xml.matchAll(/<(?:[A-Za-z0-9]+:)?href>([^<]+)<\/(?:[A-Za-z0-9]+:)?href>/g)) {
    const last = decodeURIComponent(match[1].replace(/\/+$/, '').split('/').pop() || '');
    if (last.startsWith(REMOTE_PREFIX) && last.endsWith('.sqlite')) names.add(last);
  }
  return [...names].sort();
}

async function pruneRemoteBackups(c: Credentials, userId: string, folder: string, keep: number): Promise<number> {
  const names = await listRemoteBackups(c, userId, folder);
  const excess = names.slice(0, Math.max(0, names.length - keep));
  for (const name of excess) {
    const res = await call(`${folderUrl(c.url, userId, folder)}/${encodeURIComponent(name)}`, {
      method: 'DELETE',
      headers: { Authorization: authHeader(c) }
    });
    if (!res.ok && res.status !== 404) throw explainStatus(res.status, `Suppression de l'ancienne sauvegarde ${name}`);
  }
  return excess.length;
}

function remoteName(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${REMOTE_PREFIX}${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}${String(now.getMilliseconds()).padStart(3, '0')}.sqlite`;
}

function requireCredentials(c: FullConfig): Credentials & { userId: string } {
  if (c.passwordUnreadable) {
    throw badRequest("Le mot de passe d'application ne peut pas être relu (base restaurée depuis un autre serveur ?). Reconnectez Nextcloud.");
  }
  if (!c.url || !c.loginName || !c.password) throw badRequest("Nextcloud n'est pas encore connecté.");
  return { url: c.url, loginName: c.loginName, password: c.password, userId: c.userId };
}

// ----------------------------------------------------------------------------
// Opérations exposées
// ----------------------------------------------------------------------------

/** Vérifie les identifiants et le dossier, sans rien envoyer. */
export async function testNextcloudConnection(): Promise<string> {
  const config = await loadConfig();
  const creds = requireCredentials(config);
  const userId = await fetchUserId(creds);
  await ensureFolder(creds, userId, config.folder);
  const existing = await listRemoteBackups(creds, userId, config.folder);
  if (userId !== config.userId) await writeSettings({ [KEYS.userId]: userId });
  return `Connexion réussie (compte « ${userId} »). Dossier « ${config.folder} » prêt, ${existing.length} sauvegarde(s) déjà présente(s).`;
}

interface SaveInput {
  url?: unknown;
  login_name?: unknown;
  app_password?: unknown;
  folder?: unknown;
  enabled?: unknown;
  frequency?: unknown;
  keep?: unknown;
  hour?: unknown;
  weekday?: unknown;
}

/**
 * Enregistre les réglages. Si un nom de connexion et un mot de passe d'application
 * sont fournis, ils sont vérifiés auprès de Nextcloud avant d'être conservés.
 */
export async function saveNextcloudConfig(input: SaveInput) {
  const current = await loadConfig();
  const updates: Record<string, string | null> = {};

  const url = input.url !== undefined ? normalizeServerUrl(input.url) : current.url;
  if (input.url !== undefined) updates[KEYS.url] = url;

  if (input.folder !== undefined) updates[KEYS.folder] = normalizeFolder(input.folder);

  if (input.frequency !== undefined) {
    if (input.frequency !== 'daily' && input.frequency !== 'weekly') throw badRequest('Fréquence invalide (daily ou weekly).');
    updates[KEYS.frequency] = input.frequency;
  }

  if (input.keep !== undefined) {
    const keep = Number(input.keep);
    if (!Number.isInteger(keep) || keep < 1 || keep > 365) throw badRequest('Le nombre de sauvegardes à garder doit être un entier entre 1 et 365.');
    updates[KEYS.keep] = String(keep);
  }

  if (input.hour !== undefined) {
    const hour = Number(input.hour);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw badRequest("L'heure d'envoi doit être un entier entre 0 et 23.");
    updates[KEYS.hour] = String(hour);
  }

  if (input.weekday !== undefined) {
    const weekday = Number(input.weekday);
    if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) throw badRequest("Le jour d'envoi doit être un entier entre 1 (lundi) et 7 (dimanche).");
    updates[KEYS.weekday] = String(weekday);
  }

  const password = typeof input.app_password === 'string' ? input.app_password.trim() : '';
  if (password) {
    const loginName = typeof input.login_name === 'string' ? input.login_name.trim() : '';
    if (!loginName) throw badRequest("Le nom d'utilisateur Nextcloud est obligatoire avec un mot de passe d'application.");
    if (!url) throw badRequest("L'adresse du serveur Nextcloud est obligatoire.");
    const userId = await fetchUserId({ url, loginName, password });
    updates[KEYS.loginName] = loginName;
    updates[KEYS.userId] = userId;
    updates[KEYS.password] = encrypt(password);
    updates[KEYS.lastError] = null;
  } else if (input.url !== undefined && url !== current.url && current.password) {
    throw badRequest("Pour changer de serveur, reconnectez-vous (les identifiants actuels appartiennent à l'ancien serveur).");
  }

  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw badRequest('enabled doit valoir true ou false.');
    if (input.enabled && !(password || current.password)) {
      throw badRequest("Connectez d'abord Nextcloud avant d'activer l'envoi automatique.");
    }
    updates[KEYS.enabled] = input.enabled ? '1' : '0';
  }

  await writeSettings(updates);

  // À l'activation, le premier envoi part tout de suite (en arrière-plan) au lieu
  // d'attendre la vérification horaire. Le résultat s'affiche dans l'administration.
  if (input.enabled === true && !current.enabled) {
    runScheduledNextcloudUpload(new Date(), { ignoreRetryDelay: true }).catch((err) =>
      console.error("[Nextcloud] Échec du premier envoi après activation :", err?.message ?? err)
    );
  }
  return getNextcloudConfig();
}

/** Oublie les identifiants et désactive l'envoi ; révoque si possible le mot de passe d'application. */
export async function disconnectNextcloud(): Promise<{ revoked: boolean }> {
  const config = await loadConfig();
  let revoked = false;
  if (config.url && config.loginName && config.password) {
    try {
      const res = await call(`${config.url}/ocs/v2.php/core/apppassword`, {
        method: 'DELETE',
        headers: { Authorization: authHeader(config as Credentials), 'OCS-APIRequest': 'true' }
      });
      revoked = res.ok;
    } catch {
      revoked = false;
    }
  }
  await writeSettings({
    [KEYS.enabled]: '0',
    [KEYS.password]: null,
    [KEYS.loginName]: null,
    [KEYS.userId]: null,
    [KEYS.lastError]: null
  });
  return { revoked };
}

let uploading = false;

/** Envoie une copie cohérente de la base sur Nextcloud, puis applique la rotation. */
export async function uploadBackupToNextcloud(): Promise<{ filename: string; folder: string; pruned: number }> {
  if (uploading) throw new HttpError(409, 'Un envoi vers Nextcloud est déjà en cours.');
  uploading = true;
  const config = await loadConfig().catch((err) => {
    uploading = false;
    throw err;
  });
  const startedAt = new Date().toISOString();
  let snapshot: string | null = null;
  try {
    const creds = requireCredentials(config);
    const userId = creds.userId || (await fetchUserId(creds));
    await ensureFolder(creds, userId, config.folder);

    snapshot = await createExportSnapshot();
    const content = fs.readFileSync(snapshot);
    const filename = remoteName();
    const target = `${folderUrl(creds.url, userId, config.folder)}/${encodeURIComponent(filename)}`;
    const res = await call(target, {
      method: 'PUT',
      headers: { Authorization: authHeader(creds), 'Content-Type': 'application/vnd.sqlite3' },
      body: content,
      timeoutMs: UPLOAD_TIMEOUT_MS
    });
    if (res.status !== 201 && res.status !== 204) throw explainStatus(res.status, 'Envoi du fichier');

    const pruned = await pruneRemoteBackups(creds, userId, config.folder, config.keep);
    await writeSettings({
      [KEYS.userId]: userId,
      [KEYS.lastAttemptAt]: startedAt,
      [KEYS.lastSuccessAt]: new Date().toISOString(),
      [KEYS.lastFile]: filename,
      [KEYS.lastError]: null
    });
    return { filename, folder: config.folder, pruned };
  } catch (err: any) {
    const message = err instanceof HttpError ? err.message : `Erreur inattendue : ${err?.message ?? err}`;
    await writeSettings({ [KEYS.lastAttemptAt]: startedAt, [KEYS.lastError]: message }).catch(() => undefined);
    throw err;
  } finally {
    if (snapshot) fs.rm(snapshot, { force: true }, () => undefined);
    uploading = false;
  }
}

/**
 * Dernier créneau d'envoi prévu à `now` ou avant : aujourd'hui (ou hier) à l'heure
 * choisie, ou le dernier jour choisi de la semaine à cette heure. Heure locale du serveur (TZ).
 */
export function lastScheduledSlot(now: Date, frequency: NextcloudFrequency, hour: number, weekday: number): Date {
  const slot = new Date(now);
  slot.setHours(hour, 0, 0, 0);
  if (frequency === 'weekly') {
    const targetDay = weekday % 7; // getDay() : 0 = dimanche
    slot.setDate(slot.getDate() - ((slot.getDay() - targetDay + 7) % 7));
    if (slot > now) slot.setDate(slot.getDate() - 7);
  } else if (slot > now) {
    slot.setDate(slot.getDate() - 1);
  }
  return slot;
}

function slotAfter(slot: Date, frequency: NextcloudFrequency): Date {
  const next = new Date(slot);
  next.setDate(next.getDate() + (frequency === 'weekly' ? 7 : 1));
  return next;
}

function lastAttemptFailed(c: FullConfig): boolean {
  return Boolean(c.lastError && c.lastAttemptAt && (!c.lastSuccessAt || c.lastAttemptAt > c.lastSuccessAt));
}

/** Prochain envoi automatique prévu (affiché dans l'administration). */
function nextRunAt(c: FullConfig, now = new Date()): Date {
  const slot = lastScheduledSlot(now, c.frequency, c.hour, c.weekday);
  const done = c.lastSuccessAt && new Date(c.lastSuccessAt) >= slot;
  if (done) return slotAfter(slot, c.frequency);
  if (lastAttemptFailed(c)) return new Date(Math.max(now.getTime(), new Date(c.lastAttemptAt as string).getTime() + RETRY_DELAY_MS));
  return now;
}

/**
 * Appelée toutes les 5 minutes : envoie une sauvegarde si l'envoi automatique est
 * actif et que le dernier créneau prévu (heure et jour choisis) n'a pas encore été
 * honoré. Un créneau manqué (serveur éteint) est rattrapé dès que possible ; après
 * un échec, le nouvel essai a lieu au plus une fois par heure.
 */
export async function runScheduledNextcloudUpload(now = new Date(), options: { ignoreRetryDelay?: boolean } = {}): Promise<void> {
  const config = await loadConfig();
  if (!config.enabled || uploading) return;
  const slot = lastScheduledSlot(now, config.frequency, config.hour, config.weekday);
  if (config.lastSuccessAt && new Date(config.lastSuccessAt) >= slot) return;
  if (!options.ignoreRetryDelay && lastAttemptFailed(config) && now.getTime() - new Date(config.lastAttemptAt as string).getTime() < RETRY_DELAY_MS) return;
  const result = await uploadBackupToNextcloud();
  console.log(`[Nextcloud] Sauvegarde envoyée : ${result.folder}/${result.filename}`);
}

// ----------------------------------------------------------------------------
// Login Flow v2 : connexion assistée, compatible double authentification
// ----------------------------------------------------------------------------

interface PendingFlow {
  url: string;
  token: string;
  endpoint: string;
  expiresAt: number;
}

const pendingFlows = new Map<string, PendingFlow>();

function purgeFlows(): void {
  const now = Date.now();
  for (const [id, flow] of pendingFlows) if (flow.expiresAt <= now) pendingFlows.delete(id);
}

/** Démarre la connexion : renvoie l'adresse de la page Nextcloud à ouvrir dans le navigateur. */
export async function startLoginFlow(rawUrl: unknown): Promise<{ flow_id: string; login_url: string }> {
  purgeFlows();
  const url = normalizeServerUrl(rawUrl);
  const res = await call(`${url}/index.php/login/v2`, { method: 'POST' });
  if (!res.ok) throw explainStatus(res.status, 'Démarrage de la connexion');
  const json: any = await res.json().catch(() => null);
  const login = json?.login;
  const token = json?.poll?.token;
  const endpoint = json?.poll?.endpoint;
  if (typeof login !== 'string' || typeof token !== 'string' || typeof endpoint !== 'string') {
    throw new HttpError(502, "Réponse inattendue : est-ce bien l'adresse d'un serveur Nextcloud ?");
  }
  if (!/^https?:\/\//i.test(login) || !/^https?:\/\//i.test(endpoint)) {
    throw new HttpError(502, 'Réponse de Nextcloud invalide (adresses de connexion incorrectes).');
  }
  const flowId = crypto.randomBytes(16).toString('hex');
  pendingFlows.set(flowId, { url, token, endpoint, expiresAt: Date.now() + LOGIN_FLOW_TTL_MS });
  return { flow_id: flowId, login_url: login };
}

/**
 * Vérifie si l'administrateur a autorisé l'accès dans Nextcloud. Quand c'est le cas,
 * le mot de passe d'application est enregistré (chiffré) et n'est jamais renvoyé.
 */
export async function pollLoginFlow(flowId: unknown): Promise<{ status: 'pending' | 'done'; login_name?: string }> {
  purgeFlows();
  const flow = typeof flowId === 'string' ? pendingFlows.get(flowId) : undefined;
  if (!flow) throw new HttpError(410, 'Connexion expirée ou inconnue. Recommencez.');

  const res = await call(flow.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: flow.token }).toString()
  });
  if (res.status === 404) return { status: 'pending' };
  if (!res.ok) throw explainStatus(res.status, 'Connexion');

  const json: any = await res.json().catch(() => null);
  const loginName = json?.loginName;
  const appPassword = json?.appPassword;
  if (typeof loginName !== 'string' || typeof appPassword !== 'string') {
    throw new HttpError(502, 'Réponse de Nextcloud illisible à la fin de la connexion.');
  }
  pendingFlows.delete(flowId as string);

  const creds = { url: flow.url, loginName, password: appPassword };
  const userId = await fetchUserId(creds);
  await writeSettings({
    [KEYS.url]: flow.url,
    [KEYS.loginName]: loginName,
    [KEYS.userId]: userId,
    [KEYS.password]: encrypt(appPassword),
    [KEYS.lastError]: null
  });
  return { status: 'done', login_name: loginName };
}

/** Pour les tests. */
export function resetNextcloudState(): void {
  pendingFlows.clear();
  uploading = false;
}
