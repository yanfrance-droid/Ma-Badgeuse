import React, { useEffect, useRef, useState } from 'react';
import { CloudUpload, ExternalLink, HelpCircle, LogOut, PlugZap } from 'lucide-react';
import { NextcloudConfig } from '../types';
import {
  apiDisconnectNextcloud,
  apiGetNextcloud,
  apiPollNextcloudLogin,
  apiSaveNextcloud,
  apiStartNextcloudLogin,
  apiTestNextcloud,
  apiUploadNextcloud
} from '../api';
import { notify } from './Toaster';

const CARD = 'bg-slate-50 dark:bg-slate-800/60 p-3.5 rounded-2xl border border-slate-200 dark:border-slate-700 space-y-2.5';
const SMALL_INPUT = 'w-full h-8 px-2.5 bg-white dark:bg-slate-900 rounded-lg border border-slate-300 dark:border-slate-700 text-xs';
const SECONDARY_BTN =
  'py-2 px-2 rounded-xl bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 font-bold border border-slate-200 dark:border-slate-700 flex items-center justify-center gap-1.5 text-xs';

const POLL_INTERVAL_MS = 3000;
const POLL_MAX_MS = 20 * 60 * 1000;

const WEEKDAYS = ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi', 'Dimanche'];
const HOURS = Array.from({ length: 24 }, (_, h) => h);

const formatDate = (iso: string | null) => (iso ? new Date(iso).toLocaleString('fr-FR') : 'jamais');

/**
 * Sauvegarde externe vers Nextcloud, réservée aux administrateurs.
 * La connexion assistée passe par la page de connexion de Nextcloud (double
 * authentification comprise) : l'application ne voit jamais le mot de passe principal.
 */
export const NextcloudBackupCard: React.FC = () => {
  const [config, setConfig] = useState<NextcloudConfig | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [serverUrl, setServerUrl] = useState('');
  const [options, setOptions] = useState({ folder: '', frequency: 'daily' as 'daily' | 'weekly', keep: 30, hour: 2, weekday: 1 });
  const [manual, setManual] = useState({ loginName: '', appPassword: '' });
  const [pendingLogin, setPendingLogin] = useState<{ loginUrl: string } | null>(null);
  const pollTimer = useRef<number | null>(null);

  const apply = (c: NextcloudConfig) => {
    setConfig(c);
    setServerUrl((current) => current || c.url);
    setOptions({ folder: c.folder, frequency: c.frequency, keep: c.keep, hour: c.hour, weekday: c.weekday });
  };

  const load = async () => {
    try {
      apply(await apiGetNextcloud());
    } catch (err) {
      notify(`Nextcloud : ${(err as Error).message}`, 'error');
    }
  };

  const stopPolling = () => {
    if (pollTimer.current !== null) window.clearInterval(pollTimer.current);
    pollTimer.current = null;
    setPendingLogin(null);
  };

  useEffect(() => {
    load();
    return () => {
      if (pollTimer.current !== null) window.clearInterval(pollTimer.current);
    };
  }, []);

  const run = async (key: string, action: () => Promise<string | void>) => {
    setBusy(key);
    try {
      const message = await action();
      if (message) notify(message, 'success');
      await load();
    } catch (err) {
      notify(`Nextcloud : ${(err as Error).message}`, 'error');
      await load();
    } finally {
      setBusy(null);
    }
  };

  /** Connexion assistée : ouvre Nextcloud dans un nouvel onglet puis attend l'autorisation. */
  const startAssistedLogin = async () => {
    // L'onglet est ouvert tout de suite (dans le clic) pour ne pas être bloqué par le navigateur.
    const tab = window.open('about:blank', '_blank');
    setBusy('login');
    try {
      const flow = await apiStartNextcloudLogin(serverUrl);
      if (tab) tab.location.href = flow.login_url;
      setPendingLogin({ loginUrl: flow.login_url });
      const startedAt = Date.now();
      pollTimer.current = window.setInterval(async () => {
        if (Date.now() - startedAt > POLL_MAX_MS) {
          stopPolling();
          notify('Connexion Nextcloud expirée : recommencez.', 'error');
          return;
        }
        try {
          const result = await apiPollNextcloudLogin(flow.flow_id);
          if (result.status === 'done') {
            stopPolling();
            notify(`Nextcloud connecté (compte ${result.login_name}). Vous pouvez fermer l'onglet Nextcloud.`, 'success');
            await load();
          }
        } catch (err) {
          stopPolling();
          notify(`Nextcloud : ${(err as Error).message}`, 'error');
        }
      }, POLL_INTERVAL_MS);
    } catch (err) {
      tab?.close();
      notify(`Nextcloud : ${(err as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const connected = Boolean(config?.has_password);
  const disabled = busy !== null || pendingLogin !== null;
  const lastFailed = Boolean(
    config?.last_error && (!config.last_success_at || (config.last_attempt_at ?? '') > config.last_success_at)
  );

  // Pendant un envoi (manuel ou lancé à l'activation), l'état est relu toutes les 3 secondes.
  useEffect(() => {
    if (!config?.uploading) return;
    const timer = window.setTimeout(load, 3000);
    return () => window.clearTimeout(timer);
  }, [config]);

  const GRAY = 'bg-slate-100 text-slate-600 border-slate-300 dark:bg-slate-800 dark:text-slate-300';
  const badge = !connected
    ? { text: 'Non connecté', cls: GRAY }
    : config?.uploading
    ? { text: 'Envoi en cours…', cls: 'bg-blue-100 text-blue-800 border-blue-300 dark:bg-blue-950/60 dark:text-blue-300 dark:border-blue-800' }
    : lastFailed
    ? { text: 'Échec du dernier envoi', cls: 'bg-rose-100 text-rose-800 border-rose-300 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800' }
    : !config?.enabled
    ? { text: 'Connecté, en pause', cls: GRAY }
    : !config.last_success_at
    ? { text: 'Aucun envoi encore', cls: 'bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800' }
    : { text: 'Automatique', cls: 'bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800' };

  return (
    <div className={CARD}>
      <div className="flex items-center justify-between">
        <span className="font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
          <CloudUpload className="w-4 h-4 text-blue-600" aria-hidden="true" />
          Sauvegarde sur Nextcloud
        </span>
        <span className={`text-[11px] font-black px-2 py-0.5 rounded-full border ${badge.cls}`}>● {badge.text}</span>
      </div>

      <details className="text-[11px] text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-700 p-2">
        <summary className="font-bold cursor-pointer flex items-center gap-1">
          <HelpCircle className="w-3.5 h-3.5" aria-hidden="true" /> Aide : comment ça marche ?
        </summary>
        <div className="mt-2 space-y-1.5 leading-snug">
          <p>
            Ma Badgeuse envoie une copie complète de sa base (tous les comptes) dans un dossier de votre Nextcloud, chaque jour ou chaque
            semaine, à l'heure (et au jour) que vous choisissez, dans les 5 minutes qui suivent. Si le serveur était éteint à ce moment-là,
            l'envoi est rattrapé dès son redémarrage. En cas d'échec (Nextcloud injoignable, réseau coupé), il est retenté toutes les heures.
          </p>
          <p className="font-bold">Double authentification (2FA) : tout est compatible.</p>
          <ol className="list-decimal pl-4 space-y-1">
            <li>Saisissez l'adresse de votre Nextcloud (celle que vous tapez dans le navigateur, par ex. https://cloud.maison.fr).</li>
            <li>
              Cliquez sur <strong>« Se connecter avec Nextcloud »</strong> : un onglet Nextcloud s'ouvre. Connectez-vous normalement (mot de
              passe puis code 2FA), puis cliquez sur <em>« Autoriser l'accès »</em>.
            </li>
            <li>Revenez ici : la connexion est détectée toute seule en quelques secondes. Vous pouvez fermer l'onglet Nextcloud.</li>
            <li>Cliquez sur « Envoyer maintenant » pour vérifier, puis cochez « Envoi automatique ».</li>
          </ol>
          <p>
            Nextcloud crée alors un <strong>mot de passe d'application</strong> réservé à Ma Badgeuse : votre mot de passe principal n'est jamais
            transmis ni enregistré. Ce mot de passe d'application est stocké chiffré sur le serveur et vous pouvez le révoquer à tout moment
            dans Nextcloud (Paramètres personnels → Sécurité → Appareils et sessions).
          </p>
          <p>
            <strong>Connexion manuelle</strong> (si l'onglet ne s'ouvre pas, ou si le serveur Ma Badgeuse ne peut pas joindre la page de
            connexion) : dans Nextcloud, ouvrez Paramètres personnels → Sécurité, saisissez « Ma Badgeuse » sous <em>Appareils et sessions</em>,
            cliquez sur « Créer un nouveau mot de passe d'application », puis copiez le nom d'utilisateur et le mot de passe affichés dans la
            section « Connexion manuelle » ci-dessous.
          </p>
          <p>
            <strong>En cas de souci :</strong> « injoignable » = le serveur Ma Badgeuse n'atteint pas Nextcloud (adresse, DNS, pare-feu) ;
            « certificat refusé » = certificat HTTPS auto-signé ; « identifiants refusés » = mot de passe d'application révoqué : reconnectez-vous.
          </p>
          <p className="text-amber-700 dark:text-amber-300">
            Les fichiers envoyés contiennent les données de tous les comptes (pointages, notes, coordonnées) : utilisez un dossier non partagé.
          </p>
        </div>
      </details>

      {config?.password_unreadable && (
        <p role="alert" className="text-[11px] text-rose-700 dark:text-rose-300">
          Le mot de passe d'application enregistré ne peut pas être relu (base restaurée depuis un autre serveur ?). Reconnectez Nextcloud.
        </p>
      )}

      {connected && config && (
        <div className="text-[11px] bg-white dark:bg-slate-800 p-2 rounded-xl border border-slate-200 dark:border-slate-700 space-y-0.5">
          <div>
            Connecté à <strong className="break-all">{config.url}</strong> en tant que <strong>{config.login_name}</strong>
          </div>
          <div>
            Dossier : <strong className="break-all">{config.folder}</strong>
          </div>
          {config.enabled && config.next_run_at && (
            <div>
              Prochain envoi : <strong>{new Date(config.next_run_at) <= new Date() ? 'dans les 5 minutes' : formatDate(config.next_run_at)}</strong>
            </div>
          )}
          <div>
            Dernier envoi réussi : <strong>{formatDate(config.last_success_at)}</strong>
            {config.last_file && <span className="text-slate-500 break-all"> ({config.last_file})</span>}
          </div>
          {config.uploading && <div className="text-blue-700 dark:text-blue-300 font-bold">Envoi en cours…</div>}
          {!config.uploading && config.enabled && !config.last_success_at && !lastFailed && (
            <div className="text-amber-700 dark:text-amber-300">Le premier envoi n'a pas encore eu lieu : cliquez sur « Envoyer maintenant » pour le lancer.</div>
          )}
          {config.last_error && (
            <div className="text-rose-700 dark:text-rose-300">
              Dernière erreur ({formatDate(config.last_attempt_at)}) : {config.last_error}
            </div>
          )}
        </div>
      )}

      {/* CONNEXION */}
      <div className="space-y-1.5">
        <label htmlFor="nc-url" className="text-[11px] font-bold text-slate-700 dark:text-slate-200 block">
          Adresse du serveur Nextcloud :
        </label>
        <input
          id="nc-url"
          type="url"
          inputMode="url"
          autoCapitalize="none"
          placeholder="https://cloud.exemple.fr"
          value={serverUrl}
          onChange={(e) => setServerUrl(e.target.value)}
          className={SMALL_INPUT}
        />
        {!pendingLogin ? (
          <button
            type="button"
            disabled={disabled || !serverUrl.trim()}
            onClick={startAssistedLogin}
            className="w-full py-2.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-bold rounded-xl text-xs flex items-center justify-center gap-1.5"
          >
            <PlugZap className="w-3.5 h-3.5" aria-hidden="true" />
            {busy === 'login' ? 'Ouverture de Nextcloud...' : connected ? 'Se reconnecter avec Nextcloud' : 'Se connecter avec Nextcloud (2FA compatible)'}
          </button>
        ) : (
          <div role="status" className="p-2.5 rounded-xl bg-blue-50 dark:bg-blue-950/50 border border-blue-300 dark:border-blue-800 text-xs space-y-1.5">
            <p>
              En attente de votre autorisation dans Nextcloud… Connectez-vous dans l'onglet ouvert (code 2FA compris) puis cliquez sur « Autoriser
              l'accès ».
            </p>
            <div className="flex gap-1.5">
              <a href={pendingLogin.loginUrl} target="_blank" rel="noopener noreferrer" className={`${SECONDARY_BTN} flex-1`}>
                <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" /> Rouvrir la page
              </a>
              <button type="button" onClick={stopPolling} className={`${SECONDARY_BTN} flex-1`}>
                Annuler
              </button>
            </div>
          </div>
        )}

        <details className="text-[11px]">
          <summary className="font-bold cursor-pointer text-slate-600 dark:text-slate-300">Connexion manuelle (mot de passe d'application)</summary>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              run('manual', async () => {
                await apiSaveNextcloud({ url: serverUrl, login_name: manual.loginName, app_password: manual.appPassword });
                setManual({ loginName: '', appPassword: '' });
                return 'Identifiants vérifiés et enregistrés.';
              });
            }}
            className="mt-1.5 space-y-1.5"
          >
            <input
              aria-label="Nom d'utilisateur Nextcloud"
              placeholder="Nom d'utilisateur Nextcloud"
              autoCapitalize="none"
              autoComplete="off"
              value={manual.loginName}
              onChange={(e) => setManual({ ...manual, loginName: e.target.value })}
              className={SMALL_INPUT}
              required
            />
            <input
              aria-label="Mot de passe d'application"
              placeholder="Mot de passe d'application (pas votre mot de passe principal)"
              type="password"
              autoComplete="new-password"
              value={manual.appPassword}
              onChange={(e) => setManual({ ...manual, appPassword: e.target.value })}
              className={SMALL_INPUT}
              required
            />
            <button type="submit" disabled={disabled || !serverUrl.trim()} className="w-full py-2 bg-slate-700 hover:bg-slate-800 disabled:opacity-50 text-white font-bold rounded-xl text-xs">
              {busy === 'manual' ? 'Vérification...' : 'Vérifier et enregistrer'}
            </button>
          </form>
        </details>
      </div>

      {/* RÉGLAGES */}
      {connected && config && (
        <div className="pt-2 border-t border-slate-200 dark:border-slate-700 space-y-1.5">
          <label className="flex items-center gap-2 text-xs font-bold">
            <input
              type="checkbox"
              checked={config.enabled}
              disabled={disabled}
              onChange={(e) => {
                const enabled = e.target.checked;
                run('enable', async () => {
                  await apiSaveNextcloud({ enabled });
                  return enabled ? 'Envoi automatique vers Nextcloud activé.' : 'Envoi automatique vers Nextcloud suspendu.';
                });
              }}
            />
            Envoi automatique
          </label>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              run('options', async () => {
                await apiSaveNextcloud({ folder: options.folder, frequency: options.frequency, keep: options.keep, hour: options.hour, weekday: options.weekday });
                return 'Réglages Nextcloud enregistrés.';
              });
            }}
            className="space-y-1.5"
          >
            <label htmlFor="nc-folder" className="text-[11px] font-bold block">
              Dossier dans Nextcloud, par ex. Sauvegardes/MaBadgeuse (créé s'il n'existe pas) :
            </label>
            <input id="nc-folder" placeholder="Sauvegardes/MaBadgeuse" autoCapitalize="none" value={options.folder} onChange={(e) => setOptions({ ...options, folder: e.target.value })} className={SMALL_INPUT} />
            <div className="grid grid-cols-2 gap-1.5">
              <label className="text-[11px] font-bold space-y-0.5">
                <span className="block">Fréquence</span>
                <select
                  value={options.frequency}
                  onChange={(e) => setOptions({ ...options, frequency: e.target.value as 'daily' | 'weekly' })}
                  className={SMALL_INPUT}
                >
                  <option value="daily">Chaque jour</option>
                  <option value="weekly">Chaque semaine</option>
                </select>
              </label>
              {options.frequency === 'weekly' && (
                <label className="text-[11px] font-bold space-y-0.5">
                  <span className="block">Jour</span>
                  <select value={options.weekday} onChange={(e) => setOptions({ ...options, weekday: Number(e.target.value) })} className={SMALL_INPUT}>
                    {WEEKDAYS.map((day, i) => (
                      <option key={day} value={i + 1}>
                        {day}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label className="text-[11px] font-bold space-y-0.5">
                <span className="block">Heure d'envoi</span>
                <select value={options.hour} onChange={(e) => setOptions({ ...options, hour: Number(e.target.value) })} className={SMALL_INPUT}>
                  {HOURS.map((h) => (
                    <option key={h} value={h}>
                      {String(h).padStart(2, '0')}h00
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-[11px] font-bold space-y-0.5">
                <span className="block">Copies gardées</span>
                <input
                  type="number"
                  min={1}
                  max={365}
                  value={options.keep}
                  onChange={(e) => setOptions({ ...options, keep: Number(e.target.value) })}
                  className={SMALL_INPUT}
                />
              </label>
            </div>
            <button type="submit" disabled={disabled} className="w-full py-2 bg-slate-800 dark:bg-slate-700 hover:bg-slate-900 disabled:opacity-50 text-white font-bold rounded-xl text-xs">
              {busy === 'options' ? 'Enregistrement...' : 'Enregistrer les réglages'}
            </button>
          </form>

          <div className="grid grid-cols-2 gap-1.5">
            <button type="button" disabled={disabled} onClick={() => run('test', apiTestNextcloud)} className={SECONDARY_BTN}>
              {busy === 'test' ? 'Test...' : 'Tester la connexion'}
            </button>
            <button type="button" disabled={disabled} onClick={() => run('upload', apiUploadNextcloud)} className={`${SECONDARY_BTN} text-blue-700 dark:text-blue-300`}>
              <CloudUpload className="w-3.5 h-3.5" aria-hidden="true" />
              {busy === 'upload' ? 'Envoi...' : 'Envoyer maintenant'}
            </button>
          </div>
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              if (!window.confirm("Déconnecter Nextcloud ?\n\nL'envoi automatique s'arrête et le mot de passe d'application est oublié (et révoqué si possible). Les sauvegardes déjà envoyées restent dans Nextcloud.")) return;
              run('disconnect', apiDisconnectNextcloud);
            }}
            className={`${SECONDARY_BTN} w-full text-rose-700 dark:text-rose-300`}
          >
            <LogOut className="w-3.5 h-3.5" aria-hidden="true" /> Déconnecter Nextcloud
          </button>
        </div>
      )}
    </div>
  );
};
