/**
 * Ordre du siège `PUBLIER_INVENTAIRE` : la console demande à la caisse
 * d'envoyer ses produits d'inventaire et ses recettes au cloud, sans passer
 * par le bouton de Réglages. Le transfert lui-même (lignes absentes seulement,
 * conflits bloquants) est couvert par les tests de `publication-cloud`.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fermerDb } from '../src/db/client.js';
import { executerOrdre, type EffetsOrdre } from '../src/modules/sync/ordres.js';
import type { OrdreSiege } from '../src/modules/sync/cloud-client.js';
import { resetDonnees } from './aide.js';

const effets: EffetsOrdre = { imprimerRapportSequence: async () => {}, diffuser: () => {}, deconnecter: () => {} };

function ordre(expire = new Date(Date.now() + 3600_000)): OrdreSiege {
  return {
    id: randomUUID(),
    type: 'PUBLIER_INVENTAIRE',
    params: {},
    demandeur: 'SAMER Zreik',
    demandeur_id: null,
    cree_le: new Date().toISOString(),
    expire_le: expire.toISOString(),
  };
}

beforeAll(async () => {
  await resetDonnees();
});

afterAll(async () => {
  await fermerDb();
});

describe('ordre PUBLIER_INVENTAIRE', () => {
  it('est connu de cette version, rend compte d’un échec en clair et ne se rejoue pas', async () => {
    const o = ordre();
    // Base de test : pas de synchro configurée → le transfert refuse, et le
    // siège reçoit le motif au lieu d'un « ordre inconnu ».
    const acq = await executerOrdre(o, effets);
    expect(acq?.statut).toBe('ECHEC');
    expect(acq?.erreur).toMatch(/pas connecté au cloud/);

    expect(await executerOrdre(o, effets)).toBeNull();
  });

  it('refuse un ordre périmé', async () => {
    const acq = await executerOrdre(ordre(new Date(Date.now() - 1000)), effets);
    expect(acq?.erreur).toMatch(/périmé/);
  });
});
