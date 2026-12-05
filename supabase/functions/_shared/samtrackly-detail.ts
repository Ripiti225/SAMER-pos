// ──────────────────────────────────────────────────────────────────────────────
// Détail d'un shift transféré : dépenses d'achat et présences.
//
// Le shift porte les totaux ; ces deux tables portent ce que le gérant ouvre
// quand un chiffre le surprend. Fonctions PURES, testées
// (`samtrackly-detail.test.ts`) — la paie est de l'argent versé à quelqu'un de
// nommé, une erreur d'attribution est pire qu'une erreur de total.
// ──────────────────────────────────────────────────────────────────────────────
import { ACHATS, SALAIRES, type DepenseCloud } from './samtrackly-shift.ts';

/** Catégorie POS → libellé exact attendu par SamerTrackly (`CATEGORIES_DEPENSES`). */
const LIBELLE_CATEGORIE: Record<string, string> = {
  MARCHE: 'Marché',
  LEGUMES: 'Légumes',
  FRUITS: 'Fruits',
  ANNEXES: 'Dépenses annexes',
};

export interface DepenseDetail extends DepenseCloud {
  id?: string | null;
  libelle?: string | null;
  agent_id?: string | null;
}

export interface EquipeService {
  utilisateur_id?: string | null;
  poste_jour?: string | null;
  pointe_le?: string | null;
  reste?: boolean | null;
  /** Sortie pointée à la pointeuse (2026-10-26). NULL = parti à la clôture. */
  depart_le?: string | null;
  /**
   * POINTEUSE, TELEPHONE, CAISSE ou OUVERTURE : seuls la pointeuse et le
   * téléphone (selfie + PIN, 2026-11-19) donnent de vraies heures.
   */
  source?: string | null;
}

/** Sources dont les heures ont été vues par un appareil, pas saisies. */
const SOURCES_HEURES_REELLES = new Set(['POINTEUSE', 'TELEPHONE']);

/** `HH:MM` en UTC (= heure d'Abidjan), comme les heures du shift. */
function heureDe(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(11, 16);
}

export interface FicheRH {
  travailleurId: string;
  nom: string;
}

export interface ContexteDetail {
  pointId: string;
  restaurantId: string;
  caissierId: string | null;
  caissierNom: string | null;
  date: string | null;
  heureDebut: string | null;
  heureFin: string | null;
}

function n(v: unknown): number {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
}

function cat(d: DepenseDetail): string {
  return String(d?.categorie ?? '').toUpperCase();
}

/** Une ligne du registre est-elle vivante ? (l'outbox n'a pas de DELETE) */
function vivante(d: DepenseDetail): boolean {
  return !d?.supprime;
}

export interface LigneDepense {
  id: string | null;
  point_id: string;
  categorie: string;
  libelle: string;
  montant: number;
  saisi_par: string;
  caissier_nom: string | null;
}

/**
 * Les ACHATS du registre, traduits pour SamerTrackly.
 *
 * L'`id` du POS est réutilisé tel quel : le même UUID des deux côtés rend
 * l'écriture idempotente sans clé supplémentaire — rejouer un transfert écrase
 * la même ligne au lieu d'en créer une seconde.
 *
 * Les salaires et encouragements ne descendent PAS ici : ils partent dans les
 * présences, où ils sont attribués à quelqu'un.
 */
export function construireDepenses(
  depenses: DepenseDetail[] | null | undefined,
  ctx: ContexteDetail,
): LigneDepense[] {
  return (depenses || [])
    .filter((d) => vivante(d) && (ACHATS as readonly string[]).includes(cat(d)))
    .map((d) => ({
      id: d.id ?? null,
      point_id: ctx.pointId,
      categorie: LIBELLE_CATEGORIE[cat(d)] ?? cat(d),
      libelle: d.libelle ?? '',
      montant: n(d.montant),
      saisi_par: 'caissier',
      caissier_nom: ctx.caissierNom,
    }));
}

export interface LignePresence {
  point_id: string;
  restaurant_id: string;
  caissier_id: string | null;
  travailleur_id: string;
  travailleur_nom: string;
  statut: string;
  paye: number;
  shift_nom: string;
  heure_debut: string;
  heure_fin: string;
  /** Horodatages bruts (paie) ; null hors sources POINTEUSE et TELEPHONE. */
  pointe_arrivee: string | null;
  pointe_depart: string | null;
  date: string | null;
}

/**
 * Qui était en poste sur ce service, et ce qu'il a touché.
 *
 * `paye` = salaire + encouragement de la personne, pris dans le registre par
 * `agent_id` (le POS impose `agent_id` non nul sur ces deux catégories).
 *
 * Une personne que la RH ne connaît pas — un employé créé sur place, dont
 * l'`externe_id` est vide — est **ignorée**. Insérer sa présence ferait échouer
 * la clé étrangère `travailleur_id` et bloquerait le transfert du shift entier,
 * ventes comprises. Elle apparaîtra dès que le siège aura créé sa fiche.
 */
export function construirePresences(
  equipe: EquipeService[] | null | undefined,
  depenses: DepenseDetail[] | null | undefined,
  fichesRH: Map<string, FicheRH>,
  ctx: ContexteDetail,
): LignePresence[] {
  // Paie par utilisateur POS, lignes effacées exclues.
  const paieParAgent = new Map<string, number>();
  for (const d of depenses || []) {
    if (!vivante(d) || !(SALAIRES as readonly string[]).includes(cat(d))) continue;
    const agent = d.agent_id;
    if (!agent) continue;
    paieParAgent.set(agent, (paieParAgent.get(agent) ?? 0) + n(d.montant));
  }

  const lignes: LignePresence[] = [];
  for (const membre of equipe || []) {
    const posId = membre?.utilisateur_id;
    if (!posId) continue;
    const fiche = fichesRH.get(posId);
    if (!fiche) continue; // inconnu de la RH — voir le commentaire ci-dessus

    lignes.push({
      point_id: ctx.pointId,
      restaurant_id: ctx.restaurantId,
      caissier_id: ctx.caissierId,
      travailleur_id: fiche.travailleurId,
      travailleur_nom: fiche.nom,
      statut: 'Présent',
      paye: paieParAgent.get(posId) ?? 0,
      shift_nom: membre.poste_jour ?? '',
      // Heures RÉELLES de la personne (pointeuse, 2026-10-26) : son arrivée,
      // et sa sortie pointée. Sans sortie pointée, elle part à la clôture.
      // Les absences du shift n'ont pas de colonne chez SamerTrackly : elles
      // restent visibles au siège (equipe_service.secondes_absence).
      heure_debut: heureDe(membre.pointe_le) ?? ctx.heureDebut ?? '',
      heure_fin: heureDe(membre.depart_le) ?? ctx.heureFin ?? '',
      // Pour l'état de salaire : uniquement ce que la pointeuse ou le
      // téléphone a vu. Une
      // présence saisie à l'ouverture ou à la caisse n'a pas d'heure fiable.
      pointe_arrivee: SOURCES_HEURES_REELLES.has(membre.source ?? '') ? membre.pointe_le ?? null : null,
      pointe_depart: SOURCES_HEURES_REELLES.has(membre.source ?? '') ? membre.depart_le ?? null : null,
      date: ctx.date,
    });
  }

  // Payé pendant ce shift sans être pointé dans son équipe (paie de la veille,
  // journée réglée à la clôture, équipe vide…). Sans cette ligne, la paie
  // n'arrivait jamais dans SamerTrackly (bug corrigé le 05/12/2026).
  // Heures du shift : on ne sait pas quand la personne a travaillé.
  const inscrits = new Set((equipe || []).map((m) => m?.utilisateur_id).filter(Boolean));
  for (const [posId, paye] of paieParAgent) {
    if (inscrits.has(posId)) continue;
    const fiche = fichesRH.get(posId);
    if (!fiche) continue; // inconnu de la RH — voir le commentaire ci-dessus
    lignes.push({
      point_id: ctx.pointId,
      restaurant_id: ctx.restaurantId,
      caissier_id: ctx.caissierId,
      travailleur_id: fiche.travailleurId,
      travailleur_nom: fiche.nom,
      statut: 'Présent',
      paye,
      shift_nom: '',
      heure_debut: ctx.heureDebut ?? '',
      heure_fin: ctx.heureFin ?? '',
      pointe_arrivee: null,
      pointe_depart: null,
      date: ctx.date,
    });
  }
  return lignes;
}

/**
 * Les personnes (id POS) à qui ce shift a versé un salaire ou un encouragement,
 * lignes effacées exclues. Le pont cherche aussi LEUR fiche RH, pas seulement
 * celle des membres de l'équipe.
 */
export function agentsPayes(depenses: DepenseDetail[] | null | undefined): string[] {
  const ids = new Set<string>();
  for (const d of depenses || []) {
    if (!vivante(d) || !(SALAIRES as readonly string[]).includes(cat(d)) || !d.agent_id) continue;
    ids.add(d.agent_id);
  }
  return [...ids];
}
