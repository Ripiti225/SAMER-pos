/**
 * « Injoignable » alors que le ping passe (2026-12-06) : la pointeuse ferme
 * sans prévenir les connexions qui dorment, et le POS réutilisait l'une
 * d'elles. Ici une fausse pointeuse qui compte les connexions et sait en
 * couper une.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { causeReseau, lireInfoAppareil, type ConfigPointeuse } from '../src/modules/pointeuse/isapi.js';

const INFO = '<DeviceInfo><deviceName>Entrée</deviceName><model>DS-K1T320EFWX</model><serialNumber>FX1234</serialNumber></DeviceInfo>';

let serveur: Server;
let cfg: ConfigPointeuse;
let connexions = 0;
let entetesConnection: (string | undefined)[] = [];
/** Nombre de requêtes à couper net (socket détruite) avant de répondre. */
let aCouper = 0;

beforeAll(async () => {
  serveur = createServer((req, res) => {
    entetesConnection.push(req.headers.connection);
    if (aCouper > 0) {
      aCouper--;
      req.socket.destroy();
      return;
    }
    if (!req.headers.authorization) {
      res.writeHead(401, { 'WWW-Authenticate': 'Digest realm="DS-K1T320", qop="auth", nonce="abc"' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(INFO);
  });
  serveur.on('connection', () => connexions++);
  await new Promise<void>((ok) => serveur.listen(0, '127.0.0.1', ok));
  cfg = { url: `http://127.0.0.1:${(serveur.address() as AddressInfo).port}`, utilisateur: 'admin', motDePasse: 'bon' };
});

beforeEach(() => {
  connexions = 0;
  entetesConnection = [];
  aCouper = 0;
});

afterAll(async () => {
  await new Promise((ok) => serveur.close(ok));
});

it('ouvre une connexion neuve à chaque requête, sans en garder d’ouverte', async () => {
  for (let i = 0; i < 3; i++) expect((await lireInfoAppareil(cfg)).numero_serie).toBe('FX1234');
  // 3 lectures = 3 × (défi + requête signée).
  expect(entetesConnection).toHaveLength(6);
  expect(entetesConnection.every((c) => c === 'close')).toBe(true);
  expect(connexions).toBe(6);
});

it('une connexion coupée par la pointeuse est réessayée aussitôt, sans erreur', async () => {
  aCouper = 1;
  expect((await lireInfoAppareil(cfg)).numero_serie).toBe('FX1234');
});

it('coupée deux fois : « injoignable », avec la raison', async () => {
  aCouper = 2;
  await expect(lireInfoAppareil(cfg)).rejects.toThrow(/injoignable .* : la pointeuse a coupé la connexion/);
});

it('personne n’écoute : « refuse la connexion »', async () => {
  // Un port libre (pas le port 1 : fetch le refuse d'office, « bad port »).
  const libre = createServer();
  await new Promise<void>((ok) => libre.listen(0, '127.0.0.1', ok));
  const port = (libre.address() as AddressInfo).port;
  await new Promise((ok) => libre.close(ok));
  await expect(lireInfoAppareil({ ...cfg, url: `http://127.0.0.1:${port}` })).rejects.toThrow(
    /injoignable .* : elle refuse la connexion/,
  );
});

it('traduit le délai dépassé et les erreurs réseau courantes', () => {
  expect(causeReseau(Object.assign(new Error('x'), { name: 'TimeoutError' }))).toBe('aucune réponse en 10 s');
  const reseau = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
  expect(causeReseau(reseau('EHOSTUNREACH'))).toBe('adresse introuvable sur le réseau');
  expect(causeReseau(reseau('ECONNRESET'))).toBe('la pointeuse a coupé la connexion');
  expect(causeReseau(reseau('ENOTFOUND'))).toMatch(/adresse inconnue/);
  expect(causeReseau(reseau('EXYZ'))).toBe('erreur réseau EXYZ');
});
