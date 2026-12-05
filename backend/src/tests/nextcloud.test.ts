/**
 * Sauvegarde vers Nextcloud, testée contre un faux serveur Nextcloud local
 * (Login Flow v2, API OCS et WebDAV) : aucune connexion à un vrai serveur.
 */
import { cleanupTestRoot, TEST_ROOT } from './runAuditIsolated';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import http, { Server } from 'http';
import { AddressInfo } from 'net';
import { closeDatabase, db, initDatabase } from '../database';
import { createApp } from '../app';
import { lastScheduledSlot, runScheduledNextcloudUpload } from '../services/nextcloudService';

const LOGIN_NAME = 'julie@exemple.fr';
const USER_ID = 'julie';
const APP_PASSWORD = 'app-secret-ABCDE-12345';

/** Faux Nextcloud : mémorise les dossiers et fichiers reçus. */
class FakeNextcloud {
  server!: Server;
  base = '';
  folders = new Set<string>();
  files = new Map<string, number>();
  pollCalls = 0;
  puts = 0;
  revoked = false;

  authorized(req: http.IncomingMessage): boolean {
    const expected = `Basic ${Buffer.from(`${LOGIN_NAME}:${APP_PASSWORD}`).toString('base64')}`;
    return !this.revoked && req.headers.authorization === expected;
  }

  async start() {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => this.handle(req, res, Buffer.concat(chunks)));
    });
    this.server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => this.server.once('listening', () => resolve()));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/nextcloud`;
  }

  handle(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) {
    const url = decodeURIComponent((req.url || '').split('?')[0]);
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    if (req.method === 'POST' && url === '/nextcloud/index.php/login/v2') {
      return json(200, { poll: { token: 'jeton-flow', endpoint: `${this.base}/login/v2/poll` }, login: `${this.base}/login/v2/flow/abc` });
    }
    if (req.method === 'POST' && url === '/nextcloud/login/v2/poll') {
      this.pollCalls++;
      if (!body.toString().includes('token=jeton-flow') || this.pollCalls < 2) return json(404, []);
      return json(200, { server: this.base, loginName: LOGIN_NAME, appPassword: APP_PASSWORD });
    }

    if (!this.authorized(req)) {
      res.writeHead(401);
      return res.end();
    }

    if (req.method === 'GET' && url === '/nextcloud/ocs/v1.php/cloud/user') {
      return json(200, { ocs: { data: { id: USER_ID } } });
    }
    if (req.method === 'DELETE' && url === '/nextcloud/ocs/v2.php/core/apppassword') {
      this.revoked = true;
      return json(200, { ocs: {} });
    }

    const davPrefix = `/nextcloud/remote.php/dav/files/${USER_ID}/`;
    if (!url.startsWith(davPrefix)) {
      res.writeHead(404);
      return res.end();
    }
    const target = url.slice(davPrefix.length).replace(/\/+$/, '');

    if (req.method === 'MKCOL') {
      if (this.folders.has(target)) {
        res.writeHead(405);
      } else {
        this.folders.add(target);
        res.writeHead(201);
      }
      return res.end();
    }
    if (req.method === 'PUT') {
      assert.ok(this.folders.has(path.posix.dirname(target)), 'le dossier existe avant l’envoi');
      assert.equal(body.subarray(0, 15).toString('latin1'), 'SQLite format 3');
      this.files.set(target, body.length);
      this.puts++;
      res.writeHead(201);
      return res.end();
    }
    if (req.method === 'PROPFIND') {
      const entries = [...this.files.keys()].filter((f) => path.posix.dirname(f) === target);
      const hrefs = [`${davPrefix}${target}/`, ...entries.map((f) => `${davPrefix}${f}`)]
        .map((h) => `<d:response><d:href>${encodeURI(h)}</d:href></d:response>`)
        .join('');
      res.writeHead(207, { 'content-type': 'application/xml' });
      return res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${hrefs}</d:multistatus>`);
    }
    if (req.method === 'DELETE') {
      this.files.delete(target);
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(405);
    res.end();
  }
}

const nextcloud = new FakeNextcloud();
let server: Server;
let baseUrl = '';
const cookies: Record<string, string> = {};

async function call(who: string, method: string, url: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (cookies[who]) headers.cookie = cookies[who];
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(baseUrl + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookies[who] = setCookie.split(';')[0];
  return { status: res.status, data: (await res.json()) as any };
}

before(async () => {
  await initDatabase();
  await nextcloud.start();
  server = createApp().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await call('admin', 'POST', '/api/auth/register', { username: 'julie', displayName: 'Julie', password: 'mot-de-passe-solide' });
  await call('admin', 'POST', '/api/admin/users', { username: 'paul', displayName: 'Paul', password: 'temporaire-paul' });
  await call('member', 'POST', '/api/auth/login', { username: 'paul', password: 'temporaire-paul' });
  await call('member', 'POST', '/api/auth/change-password', { currentPassword: 'temporaire-paul', newPassword: 'nouveau-paul-123' });
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => nextcloud.server.close(() => resolve()));
  await closeDatabase();
  cleanupTestRoot();
});

describe('Sauvegarde Nextcloud', () => {
  test('réservée aux administrateurs', async () => {
    assert.equal((await call('member', 'GET', '/api/admin/nextcloud')).status, 403);
    assert.equal((await call('member', 'POST', '/api/admin/nextcloud/upload')).status, 403);
  });

  test("impossible d'activer l'envoi automatique sans connexion", async () => {
    const res = await call('admin', 'PUT', '/api/admin/nextcloud', { enabled: true });
    assert.equal(res.status, 400);
  });

  test('mauvais mot de passe manuel : refusé, avec rappel sur la double authentification', async () => {
    const res = await call('admin', 'PUT', '/api/admin/nextcloud', { url: nextcloud.base, login_name: LOGIN_NAME, app_password: 'mot-de-passe-principal' });
    assert.equal(res.status, 502);
    assert.match(res.data.error, /double authentification/);
    assert.equal((await call('admin', 'GET', '/api/admin/nextcloud')).data.data.has_password, false);
  });

  test('connexion assistée (Login Flow v2) : le mot de passe est enregistré chiffré et jamais renvoyé', async () => {
    const start = await call('admin', 'POST', '/api/admin/nextcloud/login-flow/start', { url: `${nextcloud.base}/index.php/login` });
    assert.equal(start.status, 200);
    assert.equal(start.data.data.login_url, `${nextcloud.base}/login/v2/flow/abc`);

    const pending = await call('admin', 'POST', '/api/admin/nextcloud/login-flow/poll', { flow_id: start.data.data.flow_id });
    assert.equal(pending.data.data.status, 'pending');
    const done = await call('admin', 'POST', '/api/admin/nextcloud/login-flow/poll', { flow_id: start.data.data.flow_id });
    assert.equal(done.data.data.status, 'done');
    assert.equal(done.data.data.login_name, LOGIN_NAME);

    const config = await call('admin', 'GET', '/api/admin/nextcloud');
    assert.equal(config.data.data.has_password, true);
    assert.equal(config.data.data.url, nextcloud.base, "l'adresse est nettoyée (/index.php/login retiré)");
    assert.equal(config.data.data.user_id, USER_ID);
    assert.ok(!JSON.stringify(config.data).includes(APP_PASSWORD));

    const stored = await db.get<{ setting_value: string }>(`SELECT setting_value FROM app_settings WHERE setting_key = 'nextcloud_app_password'`);
    assert.ok(stored && stored.setting_value.startsWith('v1:') && !stored.setting_value.includes(APP_PASSWORD));
    assert.ok(fs.existsSync(path.join(TEST_ROOT, 'secret.key')), 'la clé de chiffrement est hors de la base');

    const reused = await call('admin', 'POST', '/api/admin/nextcloud/login-flow/poll', { flow_id: start.data.data.flow_id });
    assert.equal(reused.status, 410, 'un flux terminé ne peut pas être réutilisé');
  });

  test('test de connexion : crée le dossier', async () => {
    const save = await call('admin', 'PUT', '/api/admin/nextcloud', { folder: 'Sauvegardes/Badgeuse', keep: 2, frequency: 'daily' });
    assert.equal(save.status, 200);
    const res = await call('admin', 'POST', '/api/admin/nextcloud/test');
    assert.equal(res.status, 200, res.data.error);
    assert.ok(nextcloud.folders.has('Sauvegardes') && nextcloud.folders.has('Sauvegardes/Badgeuse'));
  });

  test('dossier invalide refusé, avec le caractère en cause', async () => {
    assert.equal((await call('admin', 'PUT', '/api/admin/nextcloud', { folder: '../secret' })).status, 400);
    const bad = await call('admin', 'PUT', '/api/admin/nextcloud', { folder: 'Sauvegardes/Ma*Badgeuse' });
    assert.equal(bad.status, 400);
    assert.match(bad.data.error, /« \* » dans « Ma\*Badgeuse »/);
  });

  test('dossier collé sous forme d’adresse ou de chemin Windows : le chemin est extrait', async () => {
    const cases: Array<[string, string]> = [
      ['Sauvegardes\\Badgeuse', 'Sauvegardes/Badgeuse'],
      ['/Sauvegardes/Badgeuse/', 'Sauvegardes/Badgeuse'],
      [`${nextcloud.base}/index.php/apps/files/?dir=/Sauvegardes/Badgeuse&fileid=42`, 'Sauvegardes/Badgeuse'],
      [`${nextcloud.base}/remote.php/dav/files/julie/Sauvegardes/Badgeuse`, 'Sauvegardes/Badgeuse'],
      ['"Sauvegardes/Badgeuse"', 'Sauvegardes/Badgeuse']
    ];
    for (const [input, expected] of cases) {
      const res = await call('admin', 'PUT', '/api/admin/nextcloud', { folder: input });
      assert.equal(res.status, 200, `${input} : ${res.data.error}`);
      assert.equal(res.data.data.folder, expected, input);
    }
    const noFolder = await call('admin', 'PUT', '/api/admin/nextcloud', { folder: `${nextcloud.base}/index.php/apps/files/` });
    assert.equal(noFolder.status, 400);
  });

  test('dossier avec espaces et barres inverses : créé et utilisé tel quel', async () => {
    const save = await call('admin', 'PUT', '/api/admin/nextcloud', { folder: 'Sauvegarde BD\\Ma badgeuse\\Auto' });
    assert.equal(save.status, 200, save.data.error);
    assert.equal(save.data.data.folder, 'Sauvegarde BD/Ma badgeuse/Auto');
    const upload = await call('admin', 'POST', '/api/admin/nextcloud/upload');
    assert.equal(upload.status, 200, upload.data.error);
    assert.ok(nextcloud.folders.has('Sauvegarde BD/Ma badgeuse/Auto'));
    assert.ok([...nextcloud.files.keys()].some((f) => f.startsWith('Sauvegarde BD/Ma badgeuse/Auto/ma-badgeuse_')));
    // Remise du dossier des tests suivants, et de l'état des fichiers.
    nextcloud.files.clear();
    await call('admin', 'PUT', '/api/admin/nextcloud', { folder: 'Sauvegardes/Badgeuse' });
    await db.run(`DELETE FROM app_settings WHERE setting_key = 'nextcloud_last_success_at'`);
  });

  test("l'activation de l'envoi automatique lance le premier envoi tout de suite", async () => {
    assert.equal(nextcloud.files.size, 0);
    const res = await call('admin', 'PUT', '/api/admin/nextcloud', { enabled: true });
    assert.equal(res.status, 200);
    let config: any = null;
    for (let i = 0; i < 50 && !config?.last_success_at; i++) {
      await new Promise((r) => setTimeout(r, 50));
      config = (await call('admin', 'GET', '/api/admin/nextcloud')).data.data;
    }
    assert.ok(config.last_success_at, `envoi fait sans attendre l'heure suivante (erreur : ${config.last_error})`);
    assert.equal(nextcloud.files.size, 1);
  });

  test('envoi manuel et rotation des anciennes copies', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await call('admin', 'POST', '/api/admin/nextcloud/upload');
      assert.equal(res.status, 200, res.data.error);
      await new Promise((r) => setTimeout(r, 5));
    }
    const files = [...nextcloud.files.keys()];
    assert.equal(files.length, 2, 'seules les 2 dernières copies sont gardées');
    assert.ok(files.every((f) => /^Sauvegardes\/Badgeuse\/ma-badgeuse_\d{8}-\d{9}\.sqlite$/.test(f)));
    const config = (await call('admin', 'GET', '/api/admin/nextcloud')).data.data;
    assert.ok(config.last_success_at);
    assert.equal(config.last_error, null);
    assert.equal(fs.readdirSync(path.join(TEST_ROOT, 'backups', 'tmp')).length, 0, 'aucun fichier temporaire ne reste');
  });

  test("planification : pas de second envoi le même jour, sauf si l'envoi est désactivé", async () => {
    await call('admin', 'PUT', '/api/admin/nextcloud', { enabled: true });
    const before = [...nextcloud.files.keys()];
    await runScheduledNextcloudUpload();
    assert.deepEqual([...nextcloud.files.keys()], before, 'déjà envoyé aujourd’hui');
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await runScheduledNextcloudUpload(tomorrow);
    assert.notDeepEqual([...nextcloud.files.keys()], before, 'nouvel envoi le lendemain');
  });

  test('créneau prévu : heure du jour, ou jour de la semaine à cette heure', () => {
    const now = new Date(2026, 11, 5, 1, 30); // 5 décembre 2026, 01h30
    assert.deepEqual(lastScheduledSlot(now, 'daily', 2, 1), new Date(2026, 11, 4, 2, 0), 'avant 2h : créneau de la veille');
    assert.deepEqual(lastScheduledSlot(new Date(2026, 11, 5, 3, 0), 'daily', 2, 1), new Date(2026, 11, 5, 2, 0));
    for (let weekday = 1; weekday <= 7; weekday++) {
      const slot = lastScheduledSlot(now, 'weekly', 22, weekday);
      assert.equal(slot.getDay(), weekday % 7, `jour ${weekday}`);
      assert.equal(slot.getHours(), 22);
      assert.ok(slot <= now && now.getTime() - slot.getTime() < 7 * 24 * 3600 * 1000);
    }
  });

  test("heure et jour d'envoi : validés, renvoyés avec le prochain envoi", async () => {
    assert.equal((await call('admin', 'PUT', '/api/admin/nextcloud', { hour: 24 })).status, 400);
    assert.equal((await call('admin', 'PUT', '/api/admin/nextcloud', { weekday: 0 })).status, 400);
    const res = await call('admin', 'PUT', '/api/admin/nextcloud', { hour: 22, weekday: 5, frequency: 'weekly' });
    assert.equal(res.status, 200, res.data.error);
    assert.equal(res.data.data.hour, 22);
    assert.equal(res.data.data.weekday, 5);
    const next = new Date(res.data.data.next_run_at);
    assert.ok(next.getDay() === 5 && next.getHours() === 22, `prochain envoi un vendredi à 22h (${next})`);
  });

  test("envoi automatique : rien avant l'heure choisie, envoi juste après, rattrapage, nouvel essai horaire", async () => {
    const setState = async (values: Record<string, string | null>) => {
      for (const [key, value] of Object.entries(values)) {
        await db.run(`DELETE FROM app_settings WHERE setting_key = ?`, [key]);
        if (value !== null) await db.run(`INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)`, [key, value]);
      }
    };
    await call('admin', 'PUT', '/api/admin/nextcloud', { frequency: 'daily', hour: 10 });
    const day = new Date(2030, 0, 15); // mardi 15 janvier 2030
    const at = (d: number, h: number, m: number) => new Date(2030, 0, 15 + d, h, m);
    await setState({ nextcloud_last_success_at: at(-1, 10, 1).toISOString(), nextcloud_last_attempt_at: at(-1, 10, 0).toISOString() });

    let puts = nextcloud.puts;
    await runScheduledNextcloudUpload(at(0, 9, 59));
    assert.equal(nextcloud.puts, puts, 'pas avant 10h');
    await runScheduledNextcloudUpload(at(0, 10, 3));
    assert.equal(nextcloud.puts, puts + 1, 'envoi à 10h');

    // Serveur éteint pendant le créneau : rattrapé au redémarrage, le lendemain matin.
    await setState({ nextcloud_last_success_at: at(-1, 10, 1).toISOString(), nextcloud_last_attempt_at: at(-1, 10, 0).toISOString() });
    puts = nextcloud.puts;
    await runScheduledNextcloudUpload(at(1, 8, 0));
    assert.equal(nextcloud.puts, puts + 1, 'créneau manqué rattrapé');

    // Échec récent : pas de nouvel essai avant une heure.
    await setState({
      nextcloud_last_success_at: at(-1, 10, 1).toISOString(),
      nextcloud_last_attempt_at: at(0, 10, 0).toISOString(),
      nextcloud_last_error: 'panne'
    });
    puts = nextcloud.puts;
    await runScheduledNextcloudUpload(at(0, 10, 30));
    assert.equal(nextcloud.puts, puts, 'attente après un échec');
    await runScheduledNextcloudUpload(at(0, 11, 5));
    assert.equal(nextcloud.puts, puts + 1, 'nouvel essai une heure après');
    assert.ok(day);
  });

  test('déconnexion : mot de passe oublié, révoqué dans Nextcloud, envoi désactivé', async () => {
    const res = await call('admin', 'DELETE', '/api/admin/nextcloud');
    assert.equal(res.status, 200);
    assert.equal(res.data.data.revoked, true);
    assert.equal(nextcloud.revoked, true);
    const config = (await call('admin', 'GET', '/api/admin/nextcloud')).data.data;
    assert.equal(config.has_password, false);
    assert.equal(config.enabled, false);
  });
});
