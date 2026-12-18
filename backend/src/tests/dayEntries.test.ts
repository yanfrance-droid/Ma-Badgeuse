/**
 * Version 0.4.1 :
 * - second créneau facultatif dans la journée (ex. 08:00-11:00 puis 14:00-16:00) ;
 * - durées saisies en heures ET minutes (« 1h20 »), calculs à la minute près ;
 * - précision des heures à 4 décimales (1 h 20 = 1,3333 h et non 1,33 h).
 */
import { cleanupTestRoot, TEST_ROOT } from './runAuditIsolated';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import sqlite3 from 'sqlite3';
import { AddressInfo } from 'net';
import { Server } from 'http';
import { closeDatabase, db, initDatabase, SCHEMA_VERSION } from '../database';
import { createApp } from '../app';
import { computeActualHours, slotsOverlap } from '../services/hoursService';
import { pathToFileURL } from 'url';

// Fonctions de l'application (navigateur) : elles doivent donner exactement les mêmes résultats.
// Chargées à l'exécution (tsx) pour ne pas mêler le code de l'application à la compilation du serveur.
type Front = {
  formatDuration: (h: number) => string;
  formatHours: (h: number) => string;
  formatPlanningHours: (h: number) => string;
  parsePlanningHours: (input: string) => number;
  computeWorkedHours: (s: string, e: string, pause: number, s2?: string | null, e2?: string | null) => number;
  slotsOverlap: (s1: string, e1: string, s2: string, e2: string) => boolean;
};
const front = {} as Front;
const formatDuration = (h: number) => front.formatDuration(h);
const formatHours = (h: number) => front.formatHours(h);
const formatPlanningHours = (h: number) => front.formatPlanningHours(h);
const parsePlanningHours = (input: string) => front.parsePlanningHours(input);
const computeWorkedHours: Front['computeWorkedHours'] = (...args) => front.computeWorkedHours(...args);
const frontSlotsOverlap: Front['slotsOverlap'] = (...args) => front.slotsOverlap(...args);

let server: Server;
let baseUrl = '';

class Client {
  cookie = '';
  async request(method: string, url: string, body?: unknown) {
    const headers: Record<string, string> = {};
    if (this.cookie) headers.cookie = this.cookie;
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(baseUrl + url, init);
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const pair = setCookie.split(';')[0];
      this.cookie = pair.endsWith('=') ? '' : pair;
    }
    const type = res.headers.get('content-type') || '';
    const data = type.includes('application/json') ? await res.json() : await res.text();
    return { status: res.status, data: data as any };
  }
  get(url: string) {
    return this.request('GET', url);
  }
  post(url: string, body: unknown = {}) {
    return this.request('POST', url, body);
  }
}

const admin = new Client();
let userCount = 0;

/** Crée un compte neuf (compteurs à zéro) et renvoie un client connecté. */
async function newUser(): Promise<Client> {
  userCount += 1;
  const username = `user${userCount}`;
  const res = await admin.post('/api/admin/users', { username, displayName: username, password: 'temporaire-123' });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  const client = new Client();
  assert.equal((await client.post('/api/auth/login', { username, password: 'temporaire-123' })).status, 200);
  assert.equal((await client.post('/api/auth/change-password', { currentPassword: 'temporaire-123', newPassword: 'definitif-1234' })).status, 200);
  return client;
}

async function balances(client: Client) {
  const res = await client.get('/api/summary');
  assert.equal(res.status, 200);
  return res.data.data as { total_positive_balance: number; total_negative_balance: number };
}

before(async () => {
  const frontendUtils = path.resolve(__dirname, '../../../frontend/src/utils');
  Object.assign(front, await import(pathToFileURL(path.join(frontendUtils, 'format.ts')).href));
  Object.assign(front, { computeWorkedHours: (await import(pathToFileURL(path.join(frontendUtils, 'slots.ts')).href)).computeWorkedHours });
  Object.assign(front, { slotsOverlap: (await import(pathToFileURL(path.join(frontendUtils, 'slots.ts')).href)).slotsOverlap });
  await initDatabase();
  server = createApp().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  assert.equal((await admin.post('/api/auth/register', { username: 'julie', displayName: 'Julie', password: 'mot-de-passe-solide' })).status, 201);
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeDatabase();
  cleanupTestRoot();
});

describe('Calcul des heures avec un second créneau', () => {
  test("exemple de l'utilisatrice : 08:00-11:00 puis 14:00-16:00 = 5 h", () => {
    assert.equal(computeActualHours('08:00', '11:00', 0, '14:00', '16:00'), 5);
  });

  test('second créneau vide : rien ne change', () => {
    assert.equal(computeActualHours('08:00', '11:00', 0), 3);
    assert.equal(computeActualHours('08:00', '11:00', 0, null, null), 3);
    assert.equal(computeActualHours('08:00', '11:00', 0, '14:00', null), 3, 'créneau à moitié rempli : ignoré par le calcul');
    assert.equal(computeActualHours('10:45', '14:45', 0), 4);
  });

  test('la pause est déduite une seule fois, du total des deux créneaux', () => {
    assert.equal(computeActualHours('08:00', '11:00', 30, '14:00', '16:00'), 4.5);
    assert.equal(computeActualHours('08:00', '12:00', 60, '13:00', '17:00'), 7);
  });

  test('minutes exactes : plus de dérive due aux arrondis', () => {
    assert.equal(computeActualHours('08:00', '09:20', 0), 1.3333);
    assert.equal(formatDuration(computeActualHours('08:00', '09:20', 0)), '1 h 20');
    assert.equal(computeActualHours('08:10', '11:05', 0, '13:47', '16:59'), 6.1167); // 2 h 55 + 3 h 12 = 6 h 07
    assert.equal(formatDuration(6.1167), '6 h 07');
    // 20 journées de 3 h 20 = 66 h 40 (avec 2 décimales on obtenait 66 h 36).
    let total = 0;
    for (let i = 0; i < 20; i++) total += computeActualHours('08:00', '11:20', 0);
    assert.equal(formatDuration(total), '66 h 40');
  });

  test('passage de minuit, dans un créneau ou dans l’autre', () => {
    assert.equal(computeActualHours('22:00', '02:00', 0), 4);
    assert.equal(computeActualHours('18:00', '20:00', 0, '22:00', '01:30'), 5.5);
  });

  test('chevauchement des créneaux détecté, simple contact permis', () => {
    assert.equal(slotsOverlap('08:00', '11:00', '14:00', '16:00'), false);
    assert.equal(slotsOverlap('08:00', '11:00', '11:00', '12:00'), false, '11:00 puis 11:00 : pas de chevauchement');
    assert.equal(slotsOverlap('08:00', '11:00', '10:30', '12:00'), true);
    assert.equal(slotsOverlap('08:00', '11:00', '07:00', '08:30'), true);
    assert.equal(slotsOverlap('08:00', '11:00', '09:00', '10:00'), true, 'second créneau inclus dans le premier');
    assert.equal(slotsOverlap('22:00', '02:00', '01:00', '03:00'), true, 'nuit : 01:00 est dans 22:00-02:00');
    assert.equal(slotsOverlap('22:00', '02:00', '05:00', '08:00'), false);
    assert.equal(slotsOverlap('14:00', '16:00', '08:00', '11:00'), false, 'ordre indifférent');
  });

  test("l'application calcule exactement comme le serveur (affichage pendant la saisie)", () => {
    const times = ['00:00', '06:15', '07:59', '08:00', '11:00', '11:20', '12:45', '14:00', '16:37', '22:00', '23:59'];
    for (const s1 of times) {
      for (const e1 of times) {
        for (const pause of [0, 15, 45]) {
          assert.equal(computeWorkedHours(s1, e1, pause), computeActualHours(s1, e1, pause), `${s1}-${e1} pause ${pause}`);
          for (const [s2, e2] of [['13:00', '14:10'], ['18:00', '01:00'], ['', '']]) {
            assert.equal(
              computeWorkedHours(s1, e1, pause, s2, e2),
              computeActualHours(s1, e1, pause, s2 || null, e2 || null),
              `${s1}-${e1} + ${s2}-${e2} pause ${pause}`
            );
            if (s2) assert.equal(frontSlotsOverlap(s1, e1, s2, e2), slotsOverlap(s1, e1, s2, e2), `chevauchement ${s1}-${e1} / ${s2}-${e2}`);
          }
        }
      }
    }
  });
});

describe('Saisie des durées en heures et minutes', () => {
  test('formats acceptés', () => {
    const cases: Array<[string, number]> = [
      ['2', 2],
      ['2h', 2],
      ['1h30', 1.5],
      ['1h20', 1.3333],
      ['1:20', 1.3333],
      ['1 h 20', 1.3333],
      ['1H20', 1.3333],
      ['1h05', 1.0833],
      ['0h45', 0.75],
      ['45min', 0.75],
      ['45 min', 0.75],
      ['90min', 1.5],
      ['1h20min', 1.3333],
      ['1,5', 1.5],
      ['1.25', 1.25],
      ['46h39', 46.65],
      ['88', 88]
    ];
    for (const [input, expected] of cases) {
      assert.equal(parsePlanningHours(input), expected, `« ${input} »`);
    }
  });

  test('saisies refusées (renvoient NaN, jamais un nombre faux)', () => {
    for (const input of ['', 'abc', '5abc', '1h75', '1:60', '-2', '1h20h', '2,5,5', 'h30']) {
      assert.ok(Number.isNaN(parsePlanningHours(input)), `« ${input} » doit être refusé`);
    }
  });

  test('aller-retour affichage → saisie sans perte', () => {
    for (let minutes = 0; minutes <= 24 * 60; minutes += 1) {
      const hours = Math.round((minutes / 60) * 10000) / 10000;
      const text = formatPlanningHours(hours);
      assert.ok(Math.abs(parsePlanningHours(text) - hours) < 1e-9, `${minutes} min → « ${text} »`);
    }
  });

  test('saisie invalide affichée « — », jamais « NaN h »', () => {
    assert.equal(formatDuration(NaN), '—');
    assert.equal(formatHours(NaN), '—');
  });
});

describe('API : journée avec deux créneaux', () => {
  test('enregistrement, relecture, écart et compteur', async () => {
    const paul = await newUser();
    const saved = await paul.post('/api/entries', {
      entry_date: '2026-10-05', expected_hours: 4, start_time: '08:00', end_time: '11:00', start_time_2: '14:00', end_time_2: '16:00', break_minutes: 0
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.equal(saved.data.data.actual_hours, 5);
    assert.equal(saved.data.data.delta_hours, 1);
    const read = await paul.get('/api/entries/2026-10-05');
    assert.equal(read.data.data.start_time_2, '14:00');
    assert.equal(read.data.data.end_time_2, '16:00');
    assert.equal((await balances(paul)).total_positive_balance, 1);
  });

  test('sans second créneau : comportement inchangé', async () => {
    const paul = await newUser();
    const saved = await paul.post('/api/entries', { entry_date: '2026-10-06', expected_hours: 4, start_time: '10:45', end_time: '14:45' });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.data.actual_hours, 4);
    assert.equal(saved.data.data.start_time_2, null);
    assert.equal(saved.data.data.end_time_2, null);
    assert.equal((await balances(paul)).total_positive_balance, 0);
    assert.equal((await balances(paul)).total_negative_balance, 0);
  });

  test('retirer le second créneau recalcule la journée, et l’annulation le remet', async () => {
    const paul = await newUser();
    await paul.post('/api/entries', { entry_date: '2026-10-07', expected_hours: 4, start_time: '08:00', end_time: '11:00', start_time_2: '14:00', end_time_2: '16:00' });
    const removed = await paul.post('/api/entries', { entry_date: '2026-10-07', expected_hours: 4, start_time: '08:00', end_time: '11:00', start_time_2: null, end_time_2: null });
    assert.equal(removed.data.data.actual_hours, 3);
    assert.equal(removed.data.data.start_time_2, null);
    assert.equal((await balances(paul)).total_negative_balance, 1);

    const undo = await paul.post('/api/audit/undo');
    assert.equal(undo.status, 200, JSON.stringify(undo.data));
    const back = await paul.get('/api/entries/2026-10-07');
    assert.equal(back.data.data.actual_hours, 5);
    assert.equal(back.data.data.start_time_2, '14:00');
    assert.equal(back.data.data.end_time_2, '16:00');
    assert.equal((await balances(paul)).total_positive_balance, 1);
  });

  test('suppression puis annulation : le second créneau revient aussi', async () => {
    const paul = await newUser();
    await paul.post('/api/entries', { entry_date: '2026-10-08', expected_hours: 4, start_time: '08:00', end_time: '11:00', start_time_2: '14:00', end_time_2: '16:00' });
    assert.equal((await paul.request('DELETE', '/api/entries/2026-10-08')).status, 200);
    assert.equal((await paul.post('/api/audit/undo')).status, 200);
    const back = await paul.get('/api/entries/2026-10-08');
    assert.equal(back.data.data.start_time_2, '14:00');
    assert.equal(back.data.data.actual_hours, 5);
  });

  test('saisies incohérentes refusées avec un message clair', async () => {
    const paul = await newUser();
    const base = { entry_date: '2026-10-09', expected_hours: 4, start_time: '08:00', end_time: '11:00' };
    const refused: Array<[Record<string, unknown>, RegExp]> = [
      [{ ...base, start_time_2: '14:00' }, /2e créneau/],
      [{ ...base, end_time_2: '16:00' }, /2e créneau/],
      [{ entry_date: '2026-10-09', expected_hours: 4, start_time_2: '14:00', end_time_2: '16:00' }, /1er créneau/],
      [{ ...base, start_time_2: '10:00', end_time_2: '12:00' }, /chevauchent/],
      [{ ...base, start_time_2: '14:00', end_time_2: '14:00' }, /même heure/],
      [{ ...base, start_time_2: '25:00', end_time_2: '26:00' }, /invalide/]
    ];
    for (const [body, message] of refused) {
      const res = await paul.post('/api/entries', body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.data.error ?? res.data.message ?? JSON.stringify(res.data), message);
    }
    assert.equal((await paul.get('/api/entries/2026-10-09')).data.data, null, 'rien n’a été enregistré');

    const contact = await paul.post('/api/entries', { ...base, start_time_2: '11:00', end_time_2: '12:30' });
    assert.equal(contact.status, 200, 'un 2e créneau qui commence à la fin du 1er est accepté');
    assert.equal(contact.data.data.actual_hours, 4.5);
  });

  test('une absence n’enregistre aucun second créneau', async () => {
    const paul = await newUser();
    const statuses = await paul.get('/api/status');
    const status = statuses.data.data[0];
    const res = await paul.post('/api/entries', { entry_date: '2026-10-12', expected_hours: 4, status_id: status.id, manual_actual_hours: 0, start_time: null, end_time: null, start_time_2: null, end_time_2: null });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.data.start_time_2, null);
  });

  test('export tableur : colonnes Arrivée 2 et Départ 2', async () => {
    const paul = await newUser();
    await paul.post('/api/entries', { entry_date: '2026-10-13', expected_hours: 4, start_time: '08:00', end_time: '11:00', start_time_2: '14:00', end_time_2: '16:20' });
    const csv = await paul.get('/api/export/entries.csv?month=2026-10');
    assert.equal(csv.status, 200);
    const lines = String(csv.data).replace(/^﻿/, '').trim().split(/\r?\n/);
    assert.equal(lines[0], 'Date;Arrivée;Départ;Arrivée 2;Départ 2;Pause (min);Heures prévues;Heures faites;Écart;Statut;Note');
    assert.equal(lines[1], '2026-10-13;08:00;11:00;14:00;16:20;0;4;5,33;1,33;;');
  });
});

describe('API : On me doit / Je dois avec des minutes', () => {
  test('ajouter 45 min puis 1 h 20 : compteur exact', async () => {
    const paul = await newUser();
    assert.equal((await paul.post('/api/regularizations', { reg_date: '2026-10-01', counter_type: 'POSITIVE', operation_type: 'ADD', amount_hours: parsePlanningHours('45min'), reason: 'Report' })).status, 201);
    assert.equal((await paul.post('/api/regularizations', { reg_date: '2026-10-01', counter_type: 'POSITIVE', operation_type: 'ADD', amount_hours: parsePlanningHours('1h20'), reason: 'Report' })).status, 201);
    const b = await balances(paul);
    assert.equal(formatHours(b.total_positive_balance), '+ 2 h 05');
  });

  test('déduire « 1h20 » d’un compteur de 1 h 20 le remet exactement à zéro', async () => {
    const paul = await newUser();
    await paul.post('/api/entries', { entry_date: '2026-10-14', expected_hours: 3, start_time: '08:00', end_time: '12:20' });
    assert.equal((await balances(paul)).total_positive_balance, 1.3333);
    const res = await paul.post('/api/regularizations', { reg_date: '2026-10-15', counter_type: 'POSITIVE', operation_type: 'SETTLE', amount_hours: parsePlanningHours('1h20'), reason: 'Payé' });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const b = await balances(paul);
    assert.equal(b.total_positive_balance, 0);
    assert.equal(b.total_negative_balance, 0);
  });

  test('déduire une partie avec des minutes : 40 min sur 1 h 20 → reste 40 min', async () => {
    const paul = await newUser();
    await paul.post('/api/entries', { entry_date: '2026-10-14', expected_hours: 3, start_time: '08:00', end_time: '12:20' });
    assert.equal((await paul.post('/api/regularizations', { reg_date: '2026-10-15', counter_type: 'POSITIVE', operation_type: 'SETTLE', amount_hours: parsePlanningHours('0h40'), reason: 'Payé' })).status, 201);
    assert.equal(formatHours((await balances(paul)).total_positive_balance), '+ 0 h 40');
  });

  test('« Je dois » : rattraper 1h15 sur 2 h 30 dues', async () => {
    const paul = await newUser();
    await paul.post('/api/entries', { entry_date: '2026-10-16', expected_hours: 4, start_time: '08:00', end_time: '09:30' });
    assert.equal((await balances(paul)).total_negative_balance, 2.5);
    assert.equal((await paul.post('/api/regularizations', { reg_date: '2026-10-17', counter_type: 'NEGATIVE', operation_type: 'SETTLE', amount_hours: parsePlanningHours('1h15'), reason: 'Rattrapé' })).status, 201);
    assert.equal(formatHours(-(await balances(paul)).total_negative_balance), '- 1 h 15');
  });

  test('ancienne donnée à 2 décimales (1,33 h) : déduire « 1h20 » est accepté et solde tout', async () => {
    const paul = await newUser();
    const user = await db.get<{ id: number }>(`SELECT id FROM users WHERE username = ?`, [`user${userCount}`]);
    // Journée enregistrée avant la v0.4.1 : 1 h 20 stockée 1,33.
    await db.run(`INSERT INTO daily_entries (user_id, entry_date, expected_hours, start_time, end_time, actual_hours) VALUES (?, '2026-10-20', 0, '08:00', '09:20', 1.33)`, [user!.id]);
    assert.equal((await balances(paul)).total_positive_balance, 1.33);
    const res = await paul.post('/api/regularizations', { reg_date: '2026-10-21', counter_type: 'POSITIVE', operation_type: 'SETTLE', amount_hours: parsePlanningHours('1h20'), reason: 'Payé' });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.data.amount_hours, 1.33, 'le solde exact est déduit, sans reste fantôme');
    assert.equal((await balances(paul)).total_positive_balance, 0);
  });

  test('déduire plus que le solde reste refusé, même d’une minute', async () => {
    const paul = await newUser();
    await paul.post('/api/entries', { entry_date: '2026-10-14', expected_hours: 3, start_time: '08:00', end_time: '12:20' });
    const res = await paul.post('/api/regularizations', { reg_date: '2026-10-15', counter_type: 'POSITIVE', operation_type: 'SETTLE', amount_hours: parsePlanningHours('1h21'), reason: 'Payé' });
    assert.equal(res.status, 400);
    assert.match(res.data.error ?? JSON.stringify(res.data), /1 h 21.*1 h 20/);
    assert.equal((await balances(paul)).total_positive_balance, 1.3333, 'compteur intact');
  });
});

describe('Mise à jour d’une base existante (schéma 3 → 4)', () => {
  test('les colonnes du second créneau sont ajoutées, les journées existantes ne bougent pas', async () => {
    const paul = await newUser();
    await paul.post('/api/entries', { entry_date: '2026-10-22', expected_hours: 4, start_time: '08:00', end_time: '12:20' });
    const before = await balances(paul);

    // Retour à une base « version 0.4.0 » : sans les colonnes, schéma 3.
    await closeDatabase();
    await new Promise<void>((resolve, reject) => {
      const raw = new sqlite3.Database(path.join(TEST_ROOT, 'test.sqlite'), (err) => {
        if (err) return reject(err);
        raw.exec(
          `ALTER TABLE daily_entries DROP COLUMN start_time_2; ALTER TABLE daily_entries DROP COLUMN end_time_2; PRAGMA user_version = 3;`,
          (e) => raw.close(() => (e ? reject(e) : resolve()))
        );
      });
    });

    await initDatabase();
    const version = await db.get<{ user_version: number }>('PRAGMA user_version');
    assert.equal(version?.user_version, SCHEMA_VERSION);
    assert.equal(SCHEMA_VERSION, 4);
    const columns = (await db.all<{ name: string }>(`PRAGMA table_info(daily_entries)`)).map((c) => c.name);
    assert.ok(columns.includes('start_time_2') && columns.includes('end_time_2'));
    const entry = await paul.get('/api/entries/2026-10-22');
    assert.equal(entry.data.data.actual_hours, 4.3333);
    assert.equal(entry.data.data.start_time_2, null);
    assert.deepEqual(await balances(paul), before);
  });
});
