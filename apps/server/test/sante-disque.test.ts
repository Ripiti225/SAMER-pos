import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { nettoyerTemp, verifierDisque, type Signaler } from '../src/modules/sante/disque.js';

const JOUR = 24 * 3600 * 1000;
const GO = 1024 ** 3;
const MAINTENANT = new Date('2026-11-29T12:00:00Z');

let dossier: string;

async function vieillir(chemin: string, jours: number): Promise<void> {
  const d = new Date(MAINTENANT.getTime() - jours * JOUR);
  await utimes(chemin, d, d);
}

async function existe(chemin: string): Promise<boolean> {
  return stat(chemin).then(() => true, () => false);
}

/** Un dossier « laissé par un programme » : un fichier dedans, le tout vieilli. */
async function dossierLaisse(nom: string, jours: number, fichiers = ['setup.exe']): Promise<string> {
  const d = path.join(dossier, nom);
  await mkdir(d);
  for (const f of fichiers) {
    await writeFile(path.join(d, f), 'x'.repeat(100));
    await vieillir(path.join(d, f), jours);
  }
  await vieillir(d, jours);
  return d;
}

beforeEach(async () => {
  dossier = await mkdtemp(path.join(tmpdir(), 'pos-test-temp-'));
});

afterEach(async () => {
  await rm(dossier, { recursive: true, force: true });
});

describe('nettoyage du dossier Temp', () => {
  it('supprime ce qui n’a pas bougé depuis plus de 7 jours et garde le récent', async () => {
    const vieux = await dossierLaisse('BA3A5BEDF24246019CF27413337F6F3A', 30);
    const recent = await dossierLaisse('f8cfd11d-897e-4f36-a3c4-857211e1d3f3.tmp', 2);
    const fichierVieux = path.join(dossier, 'vieux.log');
    await writeFile(fichierVieux, 'abc');
    await vieillir(fichierVieux, 10);

    const bilan = await nettoyerTemp({ dossier, maintenant: MAINTENANT });

    expect(await existe(vieux)).toBe(false);
    expect(await existe(fichierVieux)).toBe(false);
    expect(await existe(recent)).toBe(true);
    expect(bilan.octets_liberes).toBe(103);
    expect(bilan.supprimes.map((s) => s.nom).sort()).toEqual(['BA3A5BEDF24246019CF27413337F6F3A', 'vieux.log']);
  });

  it('garde un vieux dossier dont un fichier a bougé récemment (programme encore en train de s’en servir)', async () => {
    const d = await dossierLaisse('en-cours', 30, ['ancien.bin']);
    await writeFile(path.join(d, 'nouveau.bin'), 'y');
    await vieillir(d, 30);

    await nettoyerTemp({ dossier, maintenant: MAINTENANT });

    expect(await existe(d)).toBe(true);
  });

  it('ne touche jamais au dossier de la caisse ni à ses journaux, même anciens', async () => {
    const app = await dossierLaisse('PosSamerApp', 60, ['PosSamer.exe']);
    const journal = path.join(dossier, 'possamer-demarrage.log');
    await writeFile(journal, 'log');
    await vieillir(journal, 60);

    await nettoyerTemp({ dossier, maintenant: MAINTENANT });

    expect(await existe(app)).toBe(true);
    expect(await existe(journal)).toBe(true);
  });

  it('note les premiers fichiers de chaque élément supprimé, pour retrouver le programme qui les laisse', async () => {
    await dossierLaisse('BB27316E04D94AB9B2D21B097C03D91C', 30, ['a.dll', 'b.dll', 'Installeur.exe']);

    const bilan = await nettoyerTemp({ dossier, maintenant: MAINTENANT });

    expect(bilan.supprimes[0]?.apercu.sort()).toEqual(['Installeur.exe', 'a.dll', 'b.dll']);
  });

  it('un dossier Temp illisible ne fait pas planter le serveur', async () => {
    const bilan = await nettoyerTemp({ dossier: path.join(dossier, 'absent'), maintenant: MAINTENANT });
    expect(bilan).toMatchObject({ octets_liberes: 0, supprimes: [] });
  });
});

describe('surveillance du disque', () => {
  function espion() {
    const appels: { origine: string; message: string; detail: string }[] = [];
    const signaler: Signaler = async (origine, erreur, _contexte, message) => {
      appels.push({ origine, message: message ?? '', detail: erreur instanceof Error ? erreur.message : String(erreur) });
      return null;
    };
    return { appels, signaler };
  }

  it('signale un disque presque plein, en français et en Go', async () => {
    const { appels, signaler } = espion();
    await verifierDisque({ signaler, nettoyer: false, mesurerLibre: async () => 3.2 * GO, dossier });
    expect(appels).toHaveLength(1);
    expect(appels[0]?.origine).toBe('DISQUE');
    expect(appels[0]?.message).toContain('3,2 Go');
  });

  it('ne dit rien quand il reste de la place', async () => {
    const { appels, signaler } = espion();
    await verifierDisque({ signaler, nettoyer: false, mesurerLibre: async () => 40 * GO, dossier });
    expect(appels).toHaveLength(0);
  });

  it('signale un gros nettoyage avec la liste de ce qui a été supprimé', async () => {
    const { appels, signaler } = espion();
    await verifierDisque({
      signaler,
      nettoyer: true,
      mesurerLibre: async () => 40 * GO,
      dossier,
      nettoyage: async () => ({
        dossier,
        octets_liberes: 12 * GO,
        ignores: 0,
        supprimes: [{ nom: 'BA3A5BEDF24246019CF27413337F6F3A', octets: 12 * GO, modifie_le: '2026-04-25T11:17:15.000Z', apercu: ['Installeur.exe'] }],
      }),
    });
    expect(appels).toHaveLength(1);
    expect(appels[0]?.message).toContain('12 Go');
    expect(appels[0]?.detail).toContain('BA3A5BEDF24246019CF27413337F6F3A');
    expect(appels[0]?.detail).toContain('Installeur.exe');
  });

  it('un petit nettoyage ordinaire ne crée pas d’incident', async () => {
    const { appels, signaler } = espion();
    await verifierDisque({
      signaler,
      nettoyer: true,
      mesurerLibre: async () => 40 * GO,
      dossier,
      nettoyage: async () => ({ dossier, octets_liberes: 20 * 1024 ** 2, ignores: 0, supprimes: [] }),
    });
    expect(appels).toHaveLength(0);
  });
});
