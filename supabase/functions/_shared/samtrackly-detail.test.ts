// ──────────────────────────────────────────────────────────────────────────────
// Tests de samtrackly-detail.ts — dépenses détaillées et présences.
//
// Le shift porte les totaux ; ces deux tables portent le détail que le gérant
// ouvre quand un chiffre le surprend. La paie est de l'argent versé à quelqu'un
// de nommé : une erreur d'attribution est pire qu'une erreur de total.
//
//   node --test supabase/functions/_shared/samtrackly-detail.test.ts
// ──────────────────────────────────────────────────────────────────────────────
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { agentsPayes, construireDepenses, construirePresences } from './samtrackly-detail.ts';

const DEPENSES = [
  { id: 'd1', categorie: 'MARCHE', libelle: 'Poulet', montant: 7_000, agent_id: null, supprime: false },
  { id: 'd2', categorie: 'LEGUMES', libelle: 'Tomates', montant: 3_000, agent_id: null, supprime: false },
  { id: 'd3', categorie: 'SALAIRES', libelle: 'Journée', montant: 5_000, agent_id: 'pos-flora', supprime: false },
  { id: 'd4', categorie: 'ENCOURAGEMENTS', libelle: 'Rush', montant: 1_000, agent_id: 'pos-flora', supprime: false },
  { id: 'd5', categorie: 'ANNEXES', libelle: 'Gaz', montant: 9_999, agent_id: null, supprime: true },
];

// L'équipe pointée à l'ouverture du service.
const EQUIPE = [
  { utilisateur_id: 'pos-flora', poste_jour: 'Caisse', pointe_le: '2026-08-17T16:00:00Z', reste: false },
  { utilisateur_id: 'pos-adama', poste_jour: 'Cuisine', pointe_le: '2026-08-17T16:05:00Z', reste: true },
  { utilisateur_id: 'pos-inconnu', poste_jour: 'Plonge', pointe_le: '2026-08-17T16:10:00Z', reste: false },
];

// POS `utilisateurs.externe_id` → fiche RH SamerTrackly. « pos-inconnu » est un
// employé créé sur place : il n'existe pas encore côté RH.
const RH = new Map([
  ['pos-flora', { travailleurId: 'trav-flora', nom: 'Flora' }],
  ['pos-adama', { travailleurId: 'trav-adama', nom: 'Adama' }],
]);

const CTX = {
  pointId: 'point-st',
  restaurantId: 'resto-st',
  caissierId: 'user-st',
  caissierNom: 'Flora',
  date: '2026-08-17',
  heureDebut: '16:00',
  heureFin: '01:30',
};

describe('construireDepenses — le détail des achats', () => {

  test('seuls les achats descendent, jamais les salaires', () => {
    const lignes = construireDepenses(DEPENSES, CTX);
    assert.deepEqual(lignes.map(l => l.libelle).sort(), ['Poulet', 'Tomates']);
  });

  test('les catégories sont traduites dans les libellés de Samtrackly', () => {
    const lignes = construireDepenses(DEPENSES, CTX);
    assert.deepEqual(
      lignes.map(l => l.categorie).sort(),
      ['Légumes', 'Marché'],
    );
  });

  test('une ligne effacée sur le site ne descend pas', () => {
    assert.equal(construireDepenses(DEPENSES, CTX).some(l => l.libelle === 'Gaz'), false);
  });

  test('la ligne garde l’id du POS, ce qui rend l’écriture idempotente', () => {
    const lignes = construireDepenses(DEPENSES, CTX);
    assert.deepEqual(lignes.map(l => l.id).sort(), ['d1', 'd2']);
  });

  test('la ligne est attribuée au caissier et au point', () => {
    const [l] = construireDepenses(DEPENSES, CTX);
    assert.equal(l.point_id, 'point-st');
    assert.equal(l.saisi_par, 'caissier');
    assert.equal(l.caissier_nom, 'Flora');
  });

  test('une liste vide ne casse rien', () => {
    assert.deepEqual(construireDepenses([], CTX), []);
    assert.deepEqual(construireDepenses(null, CTX), []);
  });
});

describe('construirePresences — qui était là, et combien il a touché', () => {

  test('une ligne par personne pointée, connue de la RH', () => {
    const lignes = construirePresences(EQUIPE, DEPENSES, RH, CTX);
    assert.deepEqual(lignes.map(l => l.travailleur_nom).sort(), ['Adama', 'Flora']);
  });

  test('un employé créé sur place, inconnu de la RH, est ignoré', () => {
    // Sa fiche n'existe pas dans `travailleurs` : insérer sa présence ferait
    // échouer la clé étrangère et bloquerait TOUT le transfert du shift.
    const lignes = construirePresences(EQUIPE, DEPENSES, RH, CTX);
    assert.equal(lignes.some(l => l.travailleur_id === 'pos-inconnu'), false);
  });

  test('la paie cumule le salaire et l’encouragement de la personne', () => {
    const flora = construirePresences(EQUIPE, DEPENSES, RH, CTX)
      .find(l => l.travailleur_nom === 'Flora');
    assert.equal(flora.paye, 6_000); // 5 000 + 1 000
  });

  test('une personne présente sans paie est à zéro, pas absente de la liste', () => {
    const adama = construirePresences(EQUIPE, DEPENSES, RH, CTX)
      .find(l => l.travailleur_nom === 'Adama');
    assert.equal(adama.paye, 0);
  });

  test('une paie effacée sur le site n’est pas versée', () => {
    const avecEffacee = [
      ...DEPENSES,
      { id: 'd6', categorie: 'SALAIRES', libelle: 'Erreur', montant: 50_000, agent_id: 'pos-adama', supprime: true },
    ];
    const adama = construirePresences(EQUIPE, avecEffacee, RH, CTX)
      .find(l => l.travailleur_nom === 'Adama');
    assert.equal(adama.paye, 0);
  });

  test('la ligne porte la clé d’unicité de Samtrackly', () => {
    // UNIQUE (point_id, caissier_id, travailleur_id) : c'est ce trio qui rend
    // le transfert rejouable sans créer de doublon.
    const [l] = construirePresences(EQUIPE, DEPENSES, RH, CTX);
    assert.equal(l.point_id, 'point-st');
    assert.equal(l.caissier_id, 'user-st');
    assert.ok(l.travailleur_id);
  });

  test('la présence porte les heures et la journée du shift', () => {
    const [l] = construirePresences(EQUIPE, DEPENSES, RH, CTX);
    assert.equal(l.date, '2026-08-17');
    assert.equal(l.heure_debut, '16:00');
    assert.equal(l.heure_fin, '01:30');
    assert.equal(l.statut, 'Présent');
  });

  test('chacun porte SES heures réelles : arrivée et sortie pointées', () => {
    const lignes = construirePresences([
      { utilisateur_id: 'pos-flora', poste_jour: 'Caisse', pointe_le: '2026-08-17T15:40:00Z', reste: false,
        depart_le: '2026-08-17T23:10:00Z' },
      // Pas de sortie pointée : il part à la clôture du shift.
      { utilisateur_id: 'pos-adama', poste_jour: 'Cuisine', pointe_le: '2026-08-17T16:25:00Z', reste: false,
        depart_le: null },
    ], DEPENSES, RH, CTX);
    const flora = lignes.find((l) => l.travailleur_id === 'trav-flora')!;
    const adama = lignes.find((l) => l.travailleur_id === 'trav-adama')!;
    assert.equal(flora.heure_debut, '15:40');
    assert.equal(flora.heure_fin, '23:10');
    assert.equal(adama.heure_debut, '16:25');
    assert.equal(adama.heure_fin, '01:30');
  });

  test('sans heure d’arrivée (ancienne ligne), on retombe sur les heures du shift', () => {
    const [l] = construirePresences(
      [{ utilisateur_id: 'pos-flora', poste_jour: 'Caisse', pointe_le: null, reste: false }],
      DEPENSES, RH, CTX,
    );
    assert.equal(l.heure_debut, '16:00');
    assert.equal(l.heure_fin, '01:30');
  });

  test('pointeuse : la présence porte l’arrivée et le départ bruts pour la paie', () => {
    const [l] = construirePresences(
      [{ utilisateur_id: 'pos-flora', poste_jour: 'Caisse', reste: false, source: 'POINTEUSE',
         pointe_le: '2026-10-28T15:40:00Z', depart_le: '2026-10-28T23:10:00Z' }],
      DEPENSES, RH, CTX,
    );
    assert.equal(l.pointe_arrivee, '2026-10-28T15:40:00Z');
    assert.equal(l.pointe_depart, '2026-10-28T23:10:00Z');
  });

  test('téléphone : la présence porte aussi l’arrivée et le départ bruts', () => {
    const [l] = construirePresences(
      [{ utilisateur_id: 'pos-flora', poste_jour: 'Caisse', reste: false, source: 'TELEPHONE',
         pointe_le: '2026-11-19T07:58:00Z', depart_le: '2026-11-19T16:02:00Z' }],
      DEPENSES, RH, CTX,
    );
    assert.equal(l.pointe_arrivee, '2026-11-19T07:58:00Z');
    assert.equal(l.pointe_depart, '2026-11-19T16:02:00Z');
  });

  test('présence saisie à l’ouverture : pas d’heure de pointeuse', () => {
    const [l] = construirePresences(
      [{ utilisateur_id: 'pos-flora', poste_jour: 'Caisse', reste: false, source: 'OUVERTURE',
         pointe_le: '2026-10-28T15:40:00Z', depart_le: '2026-10-28T23:10:00Z' }],
      DEPENSES, RH, CTX,
    );
    assert.equal(l.pointe_arrivee, null);
    assert.equal(l.pointe_depart, null);
  });

  test('départ oublié à la pointeuse : la présence est créée, sans heure de départ', () => {
    const lignes = construirePresences(
      [{ utilisateur_id: 'pos-flora', poste_jour: 'Caisse', reste: false, source: 'POINTEUSE',
         pointe_le: '2026-10-28T15:40:00Z', depart_le: null }],
      DEPENSES, RH, CTX,
    );
    assert.equal(lignes.length, 1);
    assert.equal(lignes[0].pointe_arrivee, '2026-10-28T15:40:00Z');
    assert.equal(lignes[0].pointe_depart, null);
  });

  test('une équipe vide ne casse rien : seules les personnes payées apparaissent', () => {
    // Avant le 05/12/2026, une équipe vide donnait 0 présence et la paie de
    // Flora (6 000) disparaissait en silence.
    for (const equipe of [[], null]) {
      const lignes = construirePresences(equipe, DEPENSES, RH, CTX);
      assert.deepEqual(lignes.map(l => [l.travailleur_nom, l.paye]), [['Flora', 6_000]]);
    }
  });
});

describe('construirePresences — payé pendant le shift sans être pointé dans son équipe', () => {
  // Cas réel : 7E, 04/12/2026, shift de Flora — 6 salaires, 2 personnes pointées,
  // 4 paies (14 500 F) jetées par le pont.
  const RH_ETENDU = new Map([
    ...RH,
    ['pos-bazie', { travailleurId: 'trav-bazie', nom: 'Bazie' }],
  ]);
  const PAIES_HORS_EQUIPE = [
    ...DEPENSES,
    { id: 'p1', categorie: 'SALAIRES', libelle: 'Journée', montant: 5_000, agent_id: 'pos-bazie', supprime: false },
    { id: 'p2', categorie: 'ENCOURAGEMENTS', libelle: 'Rush', montant: 500, agent_id: 'pos-bazie', supprime: false },
  ];

  test('une présence pour la personne payée hors équipe, avec sa paie et les heures du shift', () => {
    const bazie = construirePresences(EQUIPE, PAIES_HORS_EQUIPE, RH_ETENDU, CTX)
      .find(l => l.travailleur_id === 'trav-bazie');
    assert.ok(bazie, 'Bazie doit avoir une présence');
    assert.equal(bazie.paye, 5_500);
    assert.equal(bazie.statut, 'Présent');
    assert.equal(bazie.caissier_id, 'user-st');
    assert.equal(bazie.heure_debut, '16:00');
    assert.equal(bazie.heure_fin, '01:30');
    assert.equal(bazie.pointe_arrivee, null);
    assert.equal(bazie.pointe_depart, null);
    assert.equal(bazie.date, '2026-08-17');
  });

  test('un membre de l’équipe payé n’a qu’une seule ligne', () => {
    const lignes = construirePresences(EQUIPE, PAIES_HORS_EQUIPE, RH_ETENDU, CTX);
    assert.equal(lignes.filter(l => l.travailleur_id === 'trav-flora').length, 1);
    assert.deepEqual(lignes.map(l => l.travailleur_nom).sort(), ['Adama', 'Bazie', 'Flora']);
  });

  test('payé sans fiche RH : aucune présence (la clé étrangère bloquerait tout le shift)', () => {
    const dep = [{ id: 'p3', categorie: 'SALAIRES', libelle: 'Journée', montant: 3_000, agent_id: 'pos-sans-fiche', supprime: false }];
    assert.deepEqual(construirePresences([], dep, RH_ETENDU, CTX), []);
  });

  test('une paie effacée d’une personne hors équipe ne crée rien', () => {
    const dep = [{ id: 'p4', categorie: 'SALAIRES', libelle: 'Erreur', montant: 9_000, agent_id: 'pos-bazie', supprime: true }];
    assert.deepEqual(construirePresences([], dep, RH_ETENDU, CTX), []);
  });
});

describe('agentsPayes — à qui le shift a versé un salaire ou un encouragement', () => {
  test('agents des paies vivantes, sans doublon, achats exclus', () => {
    const dep = [
      ...DEPENSES,
      { id: 'p5', categorie: 'SALAIRES', libelle: 'Journée', montant: 2_000, agent_id: 'pos-bazie', supprime: false },
      { id: 'p6', categorie: 'SALAIRES', libelle: 'Erreur', montant: 2_000, agent_id: 'pos-efface', supprime: true },
      { id: 'p7', categorie: 'MARCHE', libelle: 'Poulet', montant: 2_000, agent_id: 'pos-acheteur', supprime: false },
    ];
    assert.deepEqual(agentsPayes(dep).sort(), ['pos-bazie', 'pos-flora']);
    assert.deepEqual(agentsPayes(null), []);
  });
});
