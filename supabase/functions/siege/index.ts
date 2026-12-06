// Edge Function `siege` — point d'entrée UNIQUE de la console d'administration.
//
// Pourquoi tout passe par ici plutôt que par un accès direct à la base :
//   * La RLS est forcée sans politique sur toutes les tables. Une console qui
//     lirait la base directement aurait besoin de la clé service_role — donc
//     d'embarquer, dans du JavaScript téléchargé par un navigateur, la clé qui
//     ouvre les ventes de tous les restaurants. C'est exactement l'erreur qu'on est
//     en train de corriger côté SamerTrackly.
//   * La console n'embarque donc que la clé anonyme (publique par nature) et le
//     jeton de session de la personne connectée. Tout privilège reste ici.
//
// Une action = une entrée dans le `switch`. Le corps de la requête porte
// `{ action, ... }` ; la réponse est toujours du JSON avec les en-têtes CORS.
import {
  clientAdmin,
  ENTETES_CORS,
  ErreurAuth,
  exigeAdmin,
  jsonCors,
  verifierSiege,
  type Siege,
} from '../_shared/auth.ts';
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { argon2id } from 'https://esm.sh/hash-wasm@4.12.0';
import {
  construireEntreesJournee,
  construireParametresDecision,
  lignesExpliquees,
  type EntreeShiftBrute,
  type StatutDecisionInventaire,
} from '../_shared/siege-inventaire.ts';
import { lireModificationArticle } from '../_shared/siege-menu.ts';
import { actionMaj, ciblesParSite } from './maj.ts';
import { lireLiaisonRecette, lireProduitInventaire, uuidValide } from '../_shared/siege-recettes.ts';
import {
  lireMois,
  moisTermine,
  NB_PARTICIPANTS,
  selectionnerParticipants,
  tirerAuSort,
  type DepenseClient,
  type Mois,
  type Participant,
} from '../_shared/siege-tirage.ts';

// ---------------------------------------------------------------------------
// SamerTrackly — source de vérité des restaurants et des employés.
//
// La clé vit ici, en secret de fonction, et NON dans la console. C'est le même
// principe que pour le service_role : le navigateur ne reçoit jamais de clé
// capable d'écrire dans la base RH du groupe.
// ---------------------------------------------------------------------------
const ST_URL = Deno.env.get('SAMTRACKLY_URL') ?? '';
const ST_KEY = Deno.env.get('SAMTRACKLY_KEY') ?? '';

class ErreurSamerTrackly extends Error {
  constructor(message: string, readonly statut: number) {
    super(message);
  }
}

async function requeteSamtrackly(chemin: string, init: RequestInit = {}): Promise<unknown> {
  if (!ST_URL || !ST_KEY) throw new Error('SamerTrackly non configuré (secrets de la fonction)');
  const rep = await fetch(`${ST_URL}/rest/v1/${chemin}`, {
    ...init,
    headers: {
      apikey: ST_KEY,
      Authorization: `Bearer ${ST_KEY}`,
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const texte = await rep.text();
  const contenu = texte ? JSON.parse(texte) as unknown : null;
  if (!rep.ok) {
    const message = typeof contenu === 'object' && contenu !== null && 'message' in contenu
      ? String((contenu as { message: unknown }).message)
      : `SamerTrackly a répondu ${rep.status}`;
    throw new ErreurSamerTrackly(message, rep.status);
  }
  return contenu;
}

async function samtrackly(chemin: string): Promise<unknown[]> {
  return (await requeteSamtrackly(chemin)) as unknown[];
}

interface RestoST {
  id: string;
  nom: string | null;
  couleur: string | null;
  /** Intitulé RH de la marque. NULL sur les sites d'origine, d'où le repli couleur. */
  marque: string | null;
}

interface RestoPOS {
  restaurant_id: string;
  code: string;
  nom: string;
  marque: string;
  couleur_hex: string | null;
  samtrackly_id: string | null;
  actif: boolean;
}

/**
 * Les marques du groupe. Même triplet que `packages/shared/src/types.ts` et que
 * le CHECK de `restaurants` : les trois doivent bouger ensemble.
 */
type Marque = 'SAMER' | 'AL_KAYAN' | 'A_LA_BRAISE';

/** Vue unifiée d'un restaurant du groupe, quel que soit son état d'enrôlement. */
interface RestoGroupe {
  /** UUID POS — présent SEULEMENT si le site est enrôlé. C'est la clé des ventes. */
  restaurant_id: string | null;
  samtrackly_id: string;
  nom: string;
  marque: Marque;
  /** false = le POS de ce site ne synchronise pas encore : aucune vente ici. */
  enrole: boolean;
}

/**
 * La marque d'un restaurant : le POS d'abord, SamerTrackly en repli.
 *
 * Un site ENRÔLÉ porte sa marque en dur dans le cloud POS — c'est la seule
 * valeur sûre, et elle fait foi. Un site PAS ENCORE enrôlé n'existe que côté RH,
 * il faut donc la deviner, et SamerTrackly offre deux prises de qualité inégale :
 *
 *  * `marque`, l'intitulé explicite — mais il n'est renseigné que depuis
 *    l'arrivée d'À la Braise, les sites d'origine l'ont à NULL ;
 *  * `couleur`, le vieux marqueur (« vert » = Al Kayan) — présent partout, mais
 *    dépassé : À la Braise porte un hexadécimal or, que ce test ne sait pas lire.
 *
 * D'où l'ordre : l'intitulé quand il existe, la couleur sinon. Se contenter de
 * la couleur, comme avant, affichait À la Braise en Chez Samer — une pastille
 * orange et un mauvais nom de marque sur un site qui a les siens.
 */
function marqueDe(pos: RestoPOS | undefined, st: RestoST): Marque {
  if (pos) {
    return pos.marque === 'AL_KAYAN' || pos.marque === 'A_LA_BRAISE' ? pos.marque : 'SAMER';
  }
  const intitule = (st.marque ?? '').toLowerCase();
  if (intitule.includes('braise')) return 'A_LA_BRAISE';
  if (intitule.includes('kayan')) return 'AL_KAYAN';
  if (intitule.includes('samer')) return 'SAMER';
  return (st.couleur ?? '').toLowerCase().includes('vert') ? 'AL_KAYAN' : 'SAMER';
}

/**
 * Liste des restaurants du groupe.
 *
 * SamerTrackly fait foi pour la LISTE et les NOMS : c'est là qu'un restaurant
 * est créé, et la console n'en fige jamais le nombre — il change (« À la Braise »
 * est arrivée le 2026-09-05). Le cloud POS n'apporte qu'une chose, mais
 * essentielle : l'UUID sous lequel les ventes de ce site remontent.
 *
 * Un restaurant non enrôlé apparaît quand même, marqué comme tel. C'est
 * volontaire : une console qui masquerait les sites muets laisserait croire que
 * le groupe fait 2 restaurants alors qu'il en compte huit.
 */
async function restaurantsGroupe(admin: SupabaseClient): Promise<RestoGroupe[]> {
  const [stRows, { data: posRows, error }] = await Promise.all([
    samtrackly('restaurants?select=id,nom,couleur,marque&order=nom') as Promise<RestoST[]>,
    admin.from('restaurants').select('restaurant_id, code, nom, marque, couleur_hex, samtrackly_id, actif'),
  ]);
  if (error) throw new Error('Lecture des restaurants impossible');

  const parST = new Map<string, RestoPOS>();
  for (const r of (posRows ?? []) as RestoPOS[]) {
    if (r.samtrackly_id) parST.set(r.samtrackly_id, r);
  }

  return stRows
    .filter((r) => (r.nom ?? '').trim())
    .map((r) => {
      const pos = parST.get(r.id);
      const marque = marqueDe(pos, r);
      return {
        restaurant_id: pos?.restaurant_id ?? null,
        samtrackly_id: r.id,
        nom: r.nom!.trim(),
        marque,
        enrole: !!pos && pos.actif,
      };
    });
}

/** Trace une action du siège. Best-effort : n'échoue jamais l'action elle-même. */
async function tracer(
  admin: SupabaseClient,
  siege: Siege,
  action: string,
  details: { entite?: string; entiteId?: string; portee?: string[]; meta?: unknown },
): Promise<void> {
  try {
    await admin.from('siege_audit').insert({
      user_id: siege.userId,
      nom_complet: siege.nomComplet,
      action,
      entite: details.entite ?? null,
      entite_id: details.entiteId ?? null,
      portee: details.portee ?? [],
      meta: details.meta ?? {},
    });
  } catch {
    // Le journal ne doit jamais bloquer le travail.
  }
}

/** Bornes de période. Abidjan est à UTC+0 toute l'année — pas de décalage à gérer. */
function periode(corps: Record<string, unknown>): { debut: string; fin: string } {
  const debut = typeof corps.debut === 'string' ? corps.debut : '';
  const fin = typeof corps.fin === 'string' ? corps.fin : '';
  if (!debut || !fin) throw new Error('Période manquante');
  return { debut, fin };
}

// ---------------------------------------------------------------------------
// Meilleurs clients du mois et tirage au sort (2026-10-21).
// ---------------------------------------------------------------------------

/** Les participants d'un restaurant pour un mois, classés et départagés. */
async function participantsDuMois(admin: SupabaseClient, restaurantId: string, mois: Mois): Promise<Participant[]> {
  const { data, error } = await admin.rpc('siege_clients_mois', {
    p_restaurant_id: restaurantId,
    p_debut: mois.debut,
    p_fin: mois.fin,
    p_limite: NB_PARTICIPANTS,
  });
  if (error) throw new Error('Lecture des clients du mois impossible');
  return selectionnerParticipants((data ?? []) as DepenseClient[]);
}

const COLONNES_TIRAGE =
  'id, restaurant_id, mois, tire_le, tire_par_nom, participants, gagnant_client_id, gagnant_rang';

/** Le tirage déjà enregistré pour ce restaurant et ce mois, s'il existe. */
async function tirageDuMois(admin: SupabaseClient, restaurantId: string, mois: Mois): Promise<unknown | null> {
  const { data, error } = await admin
    .from('tirages_clients')
    .select(COLONNES_TIRAGE)
    .eq('restaurant_id', restaurantId)
    .eq('mois', mois.premier_jour)
    .maybeSingle();
  if (error) throw new Error('Lecture des tirages impossible');
  return data ?? null;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: ENTETES_CORS });
  if (req.method !== 'POST') return jsonCors({ erreur: 'Méthode non autorisée' }, 405);

  const admin = clientAdmin();

  let siege: Siege;
  let corps: Record<string, unknown>;
  try {
    siege = await verifierSiege(admin, req);
    corps = (await req.json()) as Record<string, unknown>;
  } catch (e) {
    if (e instanceof ErreurAuth) return jsonCors({ erreur: e.message }, 401);
    return jsonCors({ erreur: 'Requête invalide' }, 400);
  }

  const action = String(corps.action ?? '');

  try {
    switch (action) {
      // -- Qui suis-je : la console appelle ceci au démarrage pour savoir si la
      // -- session tient encore et si elle doit masquer les boutons d'écriture.
      case 'moi': {
        await admin.from('siege_utilisateurs').update({ vu_le: new Date().toISOString() }).eq('user_id', siege.userId);
        if (corps.connexion === true) await tracer(admin, siege, 'CONNEXION_SIEGE', {});
        return jsonCors({ ...siege });
      }

      case 'restaurants': {
        return jsonCors({ restaurants: await restaurantsGroupe(admin) });
      }

      // -- SANTÉ DES SITES : quand chaque restaurant a parlé au cloud pour la
      // -- dernière fois, ce qu'il garde en attente, quelle version il fait
      // -- tourner. Les couleurs et la règle des 24 h sont tirées dans la
      // -- console (`apps/siege/src/sante.ts`) : ici on ne rend que des faits.
      // --
      // -- `maintenant` est l'heure du CLOUD : la console calcule les âges
      // -- contre elle, pas contre l'horloge du PC de la personne connectée.
      case 'sante_sites': {
        const [restos, sante, maj] = await Promise.all([
          restaurantsGroupe(admin),
          admin.rpc('siege_sante_sites'),
          // Mise à jour à distance : la version que chaque site DEVRAIT avoir.
          // `null` tant que la migration 20261023000000 n'est pas passée.
          ciblesParSite(admin).catch(() => null),
        ]);
        // Migration pas encore passée : la liste s'affiche quand même, sans
        // données de santé, et la console dit pourquoi.
        const lignes = sante.error ? [] : ((sante.data ?? []) as { restaurant_id: string }[]);
        const parId = new Map(lignes.map((l) => [l.restaurant_id, l]));
        return jsonCors({
          maintenant: new Date().toISOString(),
          migration_absente: !!sante.error,
          maj_absente: maj === null,
          sites: restos.map((r) => {
            const m = r.restaurant_id ? maj?.get(r.restaurant_id) : undefined;
            return {
              ...r,
              sante: r.restaurant_id ? parId.get(r.restaurant_id) ?? null : null,
              maj: m
                ? {
                    cible: m.cible
                      ? { numero: m.cible.numero, version: m.cible.version, disponible_le: m.cible.disponible_le, raison: m.cible.raison }
                      : null,
                    type_site: m.reglages.type_site,
                    heure_installation: m.reglages.heure_installation,
                    anneau: m.reglages.anneau,
                    pause: m.reglages.pause,
                  }
                : null,
            };
          }),
        });
      }

      /**
       * Tableau de bord — TOUT en une requête.
       *
       * Chaque bloc est une fonction SQL `siege_*` : l'agrégation se fait dans
       * PostgreSQL, jamais ici. Un mois de ventes sur tout le groupe fait plus de
       * ~10 000 lignes de `commandes` ; les remonter dans Deno pour les
       * additionner en JavaScript serait lent et exposé à la troncature de
       * PostgREST. Agrégées, elles tiennent en quelques dizaines de lignes.
       *
       * La PÉRIODE PRÉCÉDENTE est calculée en même temps, de même durée : sans
       * elle, un chiffre d'affaires est un nombre sans repère. C'est le seul
       * calcul de comparaison que fait cet écran — aucune soustraction entre CA
       * et dépenses n'est faite nulle part, le POS ne connaît que les sorties
       * de caisse et un « bénéfice » calculé ici serait toujours optimiste.
       */
      case 'tableau_bord': {
        const { debut, fin } = periode(corps);
        // Décalage arrondi au JOUR ENTIER supérieur : des jours entiers donnent
        // toujours « la même durée juste avant », mais une plage horaire
        // (08:24 → 16:18) se compare à la même plage la veille, pas à la nuit
        // 00:30 → 08:24 qui la précède. Le décalage restant ≥ la durée, les
        // deux plages ne se chevauchent jamais.
        const duree = new Date(fin).getTime() - new Date(debut).getTime();
        const decalage = Math.ceil(duree / 86_400_000) * 86_400_000;
        const debutPrec = new Date(new Date(debut).getTime() - decalage).toISOString();
        const finPrec = new Date(new Date(fin).getTime() - decalage).toISOString();

        const bornes = { p_debut: debut, p_fin: fin };
        const restos = await restaurantsGroupe(admin);

        const [
          ventes, parJour, ventesPrec, heures, plats, modes, types,
          tables, retours, depenses, ecarts, equipe, remises, annulations, inventaire,
          livraisons, caissiers, platsHeure,
        ] = await Promise.all([
          admin.rpc('siege_ventes', bornes),
          admin.rpc('siege_ventes_jour', bornes),
          admin.rpc('siege_ventes', { p_debut: debutPrec, p_fin: finPrec }),
          admin.rpc('siege_ventes_heure', bornes),
          admin.rpc('siege_top_plats', bornes),
          admin.rpc('siege_par_mode', bornes),
          admin.rpc('siege_par_type', bornes),
          admin.rpc('siege_tables', bornes),
          admin.rpc('siege_retours', bornes),
          admin.rpc('siege_depenses', bornes),
          admin.rpc('siege_ecarts_caissier', bornes),
          admin.rpc('siege_equipe_periode', bornes),
          admin.rpc('siege_remises', bornes),
          admin.rpc('siege_annulations', bornes),
          admin.rpc('siege_inventaire', bornes),
          admin.rpc('siege_livraisons_caissier', bornes),
          admin.rpc('siege_ventes_caissier', bornes),
          admin.rpc('siege_plats_heure', bornes),
        ]);

        // Absents : état COURANT de la fiche employé, pas un historique — le
        // POS ne garde pas trace des disponibilités passées. L'écran le dit,
        // plutôt que de laisser croire à une absence sur toute la période.
        const absents = await admin
          .from('utilisateurs_site')
          .select('id, restaurant_id, nom_complet, poste, disponibilite')
          .neq('disponibilite', 'PRESENT')
          .not('disponibilite', 'is', null)
          .eq('actif', true)
          .limit(200);

        // Une fonction absente (migration pas encore passée) ne doit pas faire
        // échouer TOUT l'écran : le bloc concerné sort vide, le reste s'affiche.
        // Le siège verra un trou, pas une page d'erreur.
        const lignesDe = (r: { data: unknown; error: unknown }): Record<string, unknown>[] =>
          r.error ? [] : ((r.data ?? []) as Record<string, unknown>[]);

        if (ventes.error) throw new Error('Lecture des ventes impossible');

        type LigneVente = {
          restaurant_id: string;
          nb_commandes: number;
          ca: number;
          nb_annulees: number;
          remises: number;
          panier_moyen: number;
        };
        const parResto = new Map<string, LigneVente>();
        for (const v of (ventes.data ?? []) as LigneVente[]) parResto.set(v.restaurant_id, v);
        const precParResto = new Map<string, LigneVente>();
        for (const v of ((ventesPrec.error ? [] : ventesPrec.data) ?? []) as LigneVente[]) {
          precParResto.set(v.restaurant_id, v);
        }

        const lignes = restos.map((r) => {
          const v = r.restaurant_id ? parResto.get(r.restaurant_id) : undefined;
          const p = r.restaurant_id ? precParResto.get(r.restaurant_id) : undefined;
          return {
            ...r,
            nb_commandes: v?.nb_commandes ?? 0,
            ca: v?.ca ?? 0,
            nb_annulees: v?.nb_annulees ?? 0,
            remises: v?.remises ?? 0,
            panier_moyen: v?.panier_moyen ?? 0,
            ca_precedent: p?.ca ?? 0,
            nb_commandes_precedent: p?.nb_commandes ?? 0,
          };
        });

        return jsonCors({
          periode: { debut, fin, debut_precedent: debutPrec, fin_precedent: finPrec },
          total: lignes.reduce((s, l) => s + l.ca, 0),
          total_precedent: lignes.reduce((s, l) => s + l.ca_precedent, 0),
          restaurants: lignes,
          tendance: lignesDe(parJour),
          heures: lignesDe(heures),
          plats: lignesDe(plats),
          modes: lignesDe(modes),
          types: lignesDe(types),
          tables: lignesDe(tables),
          retours: lignesDe(retours),
          depenses: lignesDe(depenses),
          ecarts: lignesDe(ecarts),
          equipe: lignesDe(equipe),
          remises: lignesDe(remises),
          annulations: lignesDe(annulations),
          inventaire: lignesDe(inventaire),
          // Livraisons partenaires par caissier : commandes, contacts recueillis
          // et n° de commande partenaire. L'écart entre `nb` et `contacts` est
          // le nombre de courses qu'on ne saura rattacher à personne.
          livraisons: lignesDe(livraisons),
          // Ce que chaque caissier a vendu (même périmètre que `ventes`), et
          // les plats de chaque heure pour le survol des heures de pic.
          caissiers: lignesDe(caissiers),
          plats_heure: lignesDe(platsHeure),
          absents: absents.error ? [] : (absents.data ?? []),
          // Ce que la console doit dire à l'écran plutôt que d'afficher 0 F sans
          // explication : personne ne synchronise encore.
          aucun_site_enrole: lignes.every((l) => !l.enrole),
          // Le référentiel de salle ne monte qu'après `pnpm salle:republier` :
          // sans lui, `siege_tables` rend des `numero` NULL. On le dit au front
          // plutôt que de lui laisser afficher des uuid.
          salle_non_publiee: lignesDe(tables).length > 0 && lignesDe(tables).every((t) => !t.numero),
        });
      }

      case 'clotures': {
        const { debut, fin } = periode(corps);
        const { data, error } = await admin.rpc('siege_clotures', { p_debut: debut, p_fin: fin });
        if (error) throw new Error('Lecture des clôtures impossible');
        return jsonCors({ clotures: data ?? [] });
      }

      // -- Le rapport Z complet d'une clôture, à la demande (il est volumineux).
      case 'rapport_z': {
        const serviceId = String(corps.service_id ?? '');
        const restaurantId = String(corps.restaurant_id ?? '');
        if (!serviceId || !restaurantId) return jsonCors({ erreur: 'Clôture non précisée' }, 400);
        const { data, error } = await admin
          .from('services_caisse')
          .select('*')
          .eq('restaurant_id', restaurantId)
          .eq('id', serviceId)
          .maybeSingle();
        if (error) throw new Error('Lecture du rapport impossible');
        if (!data) return jsonCors({ erreur: 'Clôture introuvable' }, 404);

        // Les anciens rapports Z ne contiennent que le total des dépenses.
        // Les lignes ont toutefois été synchronisées dans `depenses` : on les
        // relit ici pour que les clôtures historiques affichent le même détail
        // que les nouvelles, sans modifier le snapshot financier figé.
        const { data: lignesDepenses, error: erreurDepenses } = await admin
          .from('depenses')
          .select('categorie, libelle, montant, agent_id, motif, created_at')
          .eq('restaurant_id', restaurantId)
          .eq('service_id', serviceId)
          .eq('supprime', false)
          .order('created_at', { ascending: true });
        if (erreurDepenses) throw new Error('Lecture des dépenses impossible');

        const agents = [...new Set(
          (lignesDepenses ?? [])
            .map((ligne) => ligne.agent_id)
            .filter((id): id is string => typeof id === 'string' && id.length > 0),
        )];
        const { data: utilisateurs, error: erreurUtilisateurs } = agents.length > 0
          ? await admin
            .from('utilisateurs_site')
            .select('id, nom_complet')
            .eq('restaurant_id', restaurantId)
            .in('id', agents)
          : { data: [], error: null };
        if (erreurUtilisateurs) throw new Error('Lecture des bénéficiaires impossible');

        const noms = new Map((utilisateurs ?? []).map((utilisateur) => [utilisateur.id, utilisateur.nom_complet]));
        const depensesDetail = (lignesDepenses ?? []).map((ligne) => ({
          categorie: ligne.categorie,
          libelle: ligne.libelle,
          montant: ligne.montant,
          agent_nom: ligne.agent_id ? noms.get(ligne.agent_id) ?? null : null,
          motif: ligne.motif,
        }));
        const rapport = data.rapport_z && typeof data.rapport_z === 'object'
          ? { ...(data.rapport_z as Record<string, unknown>), depenses_detail: depensesDetail }
          : data.rapport_z;

        return jsonCors({ cloture: { ...data, rapport_z: rapport } });
      }

      // -- Explications d'écart d'inventaire : SamerTrackly reste la source
      // -- de vérité. La console est une seconde interface sur le même état,
      // -- jamais une file qui retarde le transfert automatique du POS.
      case 'inventaire_explications': {
        const { debut, fin } = periode(corps);
        const restaurantFiltre = typeof corps.restaurant_id === 'string' ? corps.restaurant_id : '';
        const params = new URLSearchParams({
          select: [
            'id', 'point_id', 'restaurant_id', 'date', 'type_shift', 'caissier_id',
            'pos_service_id', 'heure_debut', 'heure_fin',
            'inventaire_lignes(id,produit_id,produit_nom,stock_initial,entrees,sorties,stock_reel,ecart,nombre_explique,explication,montant_deduit,explication_statut,quantite_acceptee,explication_decidee_par,explication_decidee_at)',
            'entrees_shift(id,inventaire_id,produit_id,produit_nom,quantite,fournisseur_nom,source,created_at)',
          ].join(','),
          order: 'date.desc,created_at.desc',
        });
        params.append('date', `gte.${debut.slice(0, 10)}`);
        params.append('date', `lt.${fin.slice(0, 10)}`);
        if (restaurantFiltre) params.set('restaurant_id', `eq.${restaurantFiltre}`);

        interface LigneST {
          id: string;
          produit_id: string;
          produit_nom: string | null;
          stock_initial: number | string | null;
          entrees: number | string | null;
          sorties: number | string | null;
          stock_reel: number | string | null;
          ecart: number | string | null;
          nombre_explique: number | string | null;
          explication: string | null;
          montant_deduit: number | string | null;
          explication_statut: 'en_attente' | 'validee' | 'refusee' | null;
          quantite_acceptee: number | string | null;
          explication_decidee_par: string | null;
          explication_decidee_at: string | null;
        }
        interface ShiftST {
          id: string;
          point_id: string;
          restaurant_id: string;
          date: string;
          type_shift: string;
          caissier_id: string | null;
          pos_service_id: string | null;
          heure_debut: string | null;
          heure_fin: string | null;
          inventaire_lignes: LigneST[];
          entrees_shift: EntreeShiftBrute[];
        }

        const [shifts, restaurants] = await Promise.all([
          samtrackly(`inventaires_shifts?${params.toString()}`) as Promise<ShiftST[]>,
          restaurantsGroupe(admin),
        ]);
        const caissierIds = [...new Set(shifts.map((shift) => shift.caissier_id).filter((id): id is string => !!id))];
        const utilisateurs = caissierIds.length > 0
          ? await samtrackly(`utilisateurs?select=id,nom&id=in.(${caissierIds.join(',')})`) as { id: string; nom: string | null }[]
          : [];
        const nomCaissier = new Map(utilisateurs.map((utilisateur) => [utilisateur.id, utilisateur.nom]));
        const nomRestaurant = new Map(restaurants.map((restaurant) => [restaurant.samtrackly_id, restaurant.nom]));
        const n = (valeur: unknown) => {
          const resultat = Number(valeur);
          return Number.isFinite(resultat) ? resultat : 0;
        };
        const entrees = construireEntreesJournee(shifts);

        return jsonCors({
          entrees: entrees.map((entree) => ({
            entree_id: entree.id,
            inventaire_id: entree.inventaire_id,
            restaurant_id: entree.restaurant_id,
            restaurant_nom: nomRestaurant.get(entree.restaurant_id) ?? 'Restaurant inconnu',
            date: entree.date,
            type_shift: entree.type_shift,
            caissier_id: entree.caissier_id,
            caissier_nom: entree.caissier_id
              ? nomCaissier.get(entree.caissier_id) ?? 'Caissier non identifié'
              : 'Caissier non identifié',
            produit_code: entree.produit_id,
            produit_nom: entree.produit_nom,
            quantite: entree.quantite,
            fournisseur_nom: entree.fournisseur_nom,
            origine: entree.origine,
            saisie_le: entree.created_at,
          })),
          lignes: shifts
            .filter((shift) => !!shift.pos_service_id)
            .flatMap((shift) => lignesExpliquees(shift.inventaire_lignes)
              .filter((ligne) => ligne.explication_statut !== null)
              .map((ligne) => ({
            ligne_id: ligne.id,
            inventaire_id: shift.id,
            point_id: shift.point_id,
            pos_service_id: shift.pos_service_id,
            restaurant_id: shift.restaurant_id,
            restaurant_nom: nomRestaurant.get(shift.restaurant_id) ?? 'Restaurant inconnu',
            date: shift.date,
            type_shift: shift.type_shift,
            heure_debut: shift.heure_debut,
            heure_fin: shift.heure_fin,
            caissier_id: shift.caissier_id,
            caissier_nom: shift.caissier_id ? nomCaissier.get(shift.caissier_id) ?? 'Caissier non identifié' : 'Caissier non identifié',
            produit_code: ligne.produit_id,
            produit_nom: ligne.produit_nom ?? ligne.produit_id,
            stock_theorique: n(ligne.stock_initial) + n(ligne.entrees) - n(ligne.sorties),
            stock_compte: ligne.stock_reel === null ? null : n(ligne.stock_reel),
            ecart: ligne.ecart === null ? null : n(ligne.ecart),
            quantite_expliquee: n(ligne.nombre_explique),
            explication: ligne.explication,
            montant_deduit: n(ligne.montant_deduit),
            statut: ligne.explication_statut ?? 'en_attente',
            quantite_acceptee: ligne.quantite_acceptee === null ? null : n(ligne.quantite_acceptee),
            decidee_par: ligne.explication_decidee_par,
            decidee_le: ligne.explication_decidee_at,
          }))),
        });
      }

      case 'decider_explication_inventaire': {
        exigeAdmin(siege);
        const ligneId = String(corps.ligne_id ?? '');
        const statut = String(corps.statut ?? '') as StatutDecisionInventaire;
        if (!ligneId) return jsonCors({ erreur: 'Explication non précisée' }, 400);
        if (statut !== 'validee' && statut !== 'refusee') {
          return jsonCors({ erreur: 'Décision invalide' }, 400);
        }

        interface LigneDecisionST {
          id: string;
          produit_id: string;
          explication_statut: string | null;
          inventaires_shifts: { id: string; pos_service_id: string | null; restaurant_id: string } | null;
        }
        const select = 'id,produit_id,explication_statut,inventaires_shifts(id,pos_service_id,restaurant_id)';
        const [ligne] = await samtrackly(
          `inventaire_lignes?select=${encodeURIComponent(select)}&id=eq.${encodeURIComponent(ligneId)}&limit=1`,
        ) as LigneDecisionST[];
        if (!ligne) return jsonCors({ erreur: 'Explication introuvable' }, 404);
        if (ligne.explication_statut !== 'en_attente') {
          return jsonCors({ erreur: 'Cette explication a déjà été traitée' }, 409);
        }
        const serviceId = ligne.inventaires_shifts?.pos_service_id;
        if (!serviceId) {
          return jsonCors({ erreur: 'Cette explication ne provient pas du POS ; traitez-la dans SamerTrackly' }, 409);
        }

        const { data: inventaire, error: erreurInventaire } = await admin
          .from('inventaires_service')
          .select('id')
          .eq('service_id', serviceId)
          .maybeSingle();
        if (erreurInventaire) throw new Error('Lecture de l’inventaire POS impossible');
        if (!inventaire) return jsonCors({ erreur: 'Inventaire POS introuvable' }, 404);

        const { data: snapshot, error: erreurSnapshot } = await admin
          .from('inventaire_lignes')
          .select('produit_prix')
          .eq('inventaire_id', inventaire.id)
          .eq('produit_code', ligne.produit_id)
          .maybeSingle();
        if (erreurSnapshot) throw new Error('Lecture du prix figé impossible');
        if (!snapshot || snapshot.produit_prix === null) {
          return jsonCors({ erreur: 'Prix figé du produit introuvable' }, 409);
        }

        const parametres = construireParametresDecision({
          ligneId,
          statut,
          prixSnapshot: snapshot.produit_prix,
          auteur: siege.nomComplet,
        });
        try {
          const resultat = await requeteSamtrackly('rpc/decider_ecart_inventaire_atomique', {
            method: 'POST',
            body: JSON.stringify(parametres),
          });
          await tracer(admin, siege, 'DECISION_EXPLICATION_INVENTAIRE', {
            entite: 'inventaire_lignes',
            entiteId: ligneId,
            portee: ligne.inventaires_shifts?.restaurant_id ? [ligne.inventaires_shifts.restaurant_id] : [],
            meta: { statut },
          });
          return jsonCors({ decision: Array.isArray(resultat) ? resultat[0] ?? null : resultat });
        } catch (e) {
          if (e instanceof ErreurSamerTrackly && /EXPLICATION_DEJA_TRAITEE/.test(e.message)) {
            return jsonCors({ erreur: 'Cette explication a déjà été traitée' }, 409);
          }
          if (e instanceof ErreurSamerTrackly && /EXPLICATION_INTROUVABLE/.test(e.message)) {
            return jsonCors({ erreur: 'Explication introuvable' }, 404);
          }
          throw e;
        }
      }

      // -- Équipe : lue chez SamerTrackly, qui en est maître (décision du
      // -- 2026-08-16). La console est une façade, pas une seconde source.
      case 'equipe': {
        const restos = await restaurantsGroupe(admin);
        const travailleurs = (await samtrackly(
          'travailleurs?select=id,nom,poste,contact,photo_url,actif,restaurant_id&archived_at=is.null&order=nom',
        )) as { id: string; nom: string | null; restaurant_id: string | null }[];

        const nomParST = new Map(restos.map((r) => [r.samtrackly_id, r.nom]));
        return jsonCors({
          employes: travailleurs.map((t) => ({
            ...t,
            restaurant_nom: t.restaurant_id ? nomParST.get(t.restaurant_id) ?? null : null,
          })),
        });
      }

      // -- Équipe D'UN SERVICE, nominative : qui était là, arrivé quand, parti
      // -- quand. Le rapport Z figé ne porte que les trois COMPTEURS
      // -- (présents / restent / partis) ; les noms et les heures vivent dans
      // -- `equipe_service`, qui remonte. On la lit donc à la demande, ce qui a
      // -- l'avantage de marcher aussi sur les clôtures DÉJÀ passées.
      case 'equipe_service': {
        const serviceId = String(corps.service_id ?? '');
        const restaurantId = String(corps.restaurant_id ?? '');
        if (!serviceId || !restaurantId) return jsonCors({ erreur: 'Service non précisé' }, 400);

        const { data: membres, error } = await admin
          .from('equipe_service')
          .select('utilisateur_id, poste_jour, pointe_le, reste, depart_le, secondes_absence')
          .eq('restaurant_id', restaurantId)
          .eq('service_id', serviceId);
        if (error) throw new Error('Lecture de l’équipe impossible');

        const ids = [...new Set((membres ?? []).map((m) => m.utilisateur_id).filter(Boolean))] as string[];

        // Les noms viennent de `utilisateurs_site` et NON de `utilisateurs` : le
        // siège ne mélange pas ce que les sites publient avec sa propre table
        // (SamerTrackly est maître de la fiche employé).
        const [fiches, salaires] = await Promise.all([
          ids.length
            ? admin
                .from('utilisateurs_site')
                .select('id, nom_complet, poste, taux_journalier')
                .eq('restaurant_id', restaurantId)
                .in('id', ids)
            : Promise.resolve({ data: [], error: null }),
          // L'heure de PAIE fait foi comme heure de départ pour qui est payé à
          // la journée : le paiement crée une ligne de dépense catégorie
          // SALAIRES, non supprimable, datée. Pour les autres, c'est la clôture
          // du service — la console le dit à l'écran plutôt que de laisser
          // croire à une heure pointée.
          admin
            .from('depenses')
            .select('agent_id, montant, created_at, supprime')
            .eq('restaurant_id', restaurantId)
            .eq('service_id', serviceId)
            .eq('categorie', 'SALAIRES'),
        ]);
        if (fiches.error) throw new Error('Lecture des fiches impossible');
        if (salaires.error) throw new Error('Lecture des salaires impossible');

        const parId = new Map((fiches.data ?? []).map((u) => [u.id as string, u]));
        const payePar = new Map<string, { montant: number; paye_le: string }>();
        for (const d of (salaires.data ?? []) as
          { agent_id: string | null; montant: number; created_at: string; supprime: boolean | null }[]) {
          if (!d.agent_id || d.supprime) continue;
          const dejaVu = payePar.get(d.agent_id);
          // Plusieurs lignes pour la même personne (paie + rattrapage) : on
          // additionne, et on garde la DERNIÈRE heure — c'est celle du départ.
          payePar.set(d.agent_id, {
            montant: (dejaVu?.montant ?? 0) + Number(d.montant ?? 0),
            paye_le: !dejaVu || d.created_at > dejaVu.paye_le ? d.created_at : dejaVu.paye_le,
          });
        }

        return jsonCors({
          membres: (membres ?? []).map((m) => {
            const fiche = parId.get(m.utilisateur_id as string);
            const paye = payePar.get(m.utilisateur_id as string) ?? null;
            return {
              utilisateur_id: m.utilisateur_id,
              nom_complet: (fiche?.nom_complet as string | null) ?? null,
              poste: m.poste_jour ?? (fiche?.poste as string | null) ?? null,
              taux_journalier: (fiche?.taux_journalier as number | null) ?? null,
              arrive_le: m.pointe_le,
              /** Sortie pointée à la pointeuse ; NULL = partie à la clôture (ou restée). */
              parti_le: m.depart_le ?? null,
              /** Absences Sortie → Entrée du shift, déduites des heures (pointeuse). */
              minutes_absence: Math.floor(Number(m.secondes_absence ?? 0) / 60),
              /** NULL = pas encore tranché ; à la clôture, tout ce qui n'est pas `true` est PARTI. */
              reste: m.reste,
              salaire: paye,
            };
          }),
        });
      }

      // -- CATALOGUE : les catégories de chaque site, PAR NOM.
      // --
      // -- Le nom et non l'id : chaque site a importé son catalogue localement,
      // -- ses `categories.id` lui sont propres. « Pizzas » existe partout, sous
      // -- autant d’identifiants différents. Diffuser un article suppose donc de
      // -- retrouver, restaurant par restaurant, l'id de SA catégorie — c'est ce
      // -- que cet écran prépare, et c'est déjà l'idiome du POS (la couleur de
      // -- catégorie et le routage d'impression se déduisent eux aussi du nom).
      case 'catalogue_categories': {
        const { data, error } = await admin
          .from('categories')
          .select('restaurant_id, id, nom, actif')
          .eq('actif', true)
          .order('nom');
        if (error) throw new Error('Lecture des catégories impossible');
        return jsonCors({ categories: data ?? [] });
      }

      // Consultation d'un seul restaurant. Pagination pour ne pas tronquer un
      // catalogue dépassant la limite de lignes PostgREST du projet.
      case 'catalogue_articles': {
        const restaurantId = typeof corps.restaurant_id === 'string' ? corps.restaurant_id : '';
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(restaurantId)) {
          return jsonCors({ erreur: 'Restaurant invalide' }, 400);
        }
        const { data: restaurant, error: erreurRestaurant } = await admin.from('restaurants')
          .select('restaurant_id').eq('restaurant_id', restaurantId).eq('actif', true).maybeSingle();
        if (erreurRestaurant) throw new Error('Vérification du restaurant impossible');
        if (!restaurant) return jsonCors({ erreur: 'Restaurant introuvable ou inactif' }, 404);

        const articles: unknown[] = [];
        const taille = 500;
        for (let debut = 0; ; debut += taille) {
          const { data, error } = await admin.from('articles')
            .select('id, restaurant_id, categorie_id, nom, description, prix_base, image_url, disponible, actif, updated_at, version')
            .eq('restaurant_id', restaurantId).order('id').range(debut, debut + taille - 1);
          if (error) throw new Error('Lecture des articles impossible');
          articles.push(...(data ?? []));
          if ((data ?? []).length < taille) break;
        }
        return jsonCors({ articles });
      }

      // Catalogue de comptage et recettes du restaurant choisi. Ces deux tables
      // descendent ensuite ensemble vers son POS par le flux CATALOGUE.
      case 'inventaire_catalogue': {
        const restaurantId = corps.restaurant_id;
        if (!uuidValide(restaurantId)) return jsonCors({ erreur: 'Restaurant invalide' }, 400);
        const { data: restaurant, error: erreurRestaurant } = await admin.from('restaurants')
          .select('restaurant_id').eq('restaurant_id', restaurantId).eq('actif', true).maybeSingle();
        if (erreurRestaurant) throw new Error('Vérification du restaurant impossible');
        if (!restaurant) return jsonCors({ erreur: 'Restaurant introuvable ou inactif' }, 404);

        const lire = async (table: string, colonnes: string): Promise<Record<string, unknown>[]> => {
          const lignes: Record<string, unknown>[] = [];
          for (let debut = 0; ; debut += 500) {
            const { data, error } = await admin.from(table).select(colonnes)
              .eq('restaurant_id', restaurantId).order('id').range(debut, debut + 499);
            if (error) throw new Error(`Lecture de ${table} impossible`);
            lignes.push(...((data ?? []) as Record<string, unknown>[]));
            if ((data ?? []).length < 500) break;
          }
          return lignes;
        };
        const [produits, recettes, articles] = await Promise.all([
          lire('produits_inventaire', 'id,code,categorie,nom,prix,unite,role,ratio,ordre,actif'),
          lire('inventaire_consommations', 'id,produit_id,article_id,quantite'),
          lire('articles', 'id,nom,actif'),
        ]);
        return jsonCors({ produits: produits.filter((p) => p.actif), recettes, articles });
      }

      case 'inventaire_produit_creer': {
        exigeAdmin(siege);
        const resultat = lireProduitInventaire(corps);
        if (!resultat.valeur) return jsonCors({ erreur: resultat.erreur }, 400);
        const produit = resultat.valeur;
        const { data: restaurant, error: erreurRestaurant } = await admin.from('restaurants')
          .select('restaurant_id,marque,code').eq('restaurant_id', produit.restaurant_id).eq('actif', true).maybeSingle();
        if (erreurRestaurant) throw new Error('Vérification du restaurant impossible');
        if (!restaurant) return jsonCors({ erreur: 'Restaurant introuvable ou inactif' }, 404);
        if (restaurant.marque === 'A_LA_BRAISE' || restaurant.code === 'ALA_BRAISE') {
          return jsonCors({ erreur: 'La création de produits pour À la Braise nécessite une validation particulière' }, 403);
        }

        const { data: existants, error: erreurExistants } = await admin.from('produits_inventaire')
          .select('nom,ordre').eq('restaurant_id', produit.restaurant_id).eq('categorie', produit.categorie).eq('actif', true);
        if (erreurExistants) throw new Error('Lecture des produits impossible');
        if ((existants ?? []).some((p) => p.nom?.trim().toLocaleLowerCase('fr') === produit.nom.toLocaleLowerCase('fr'))) {
          return jsonCors({ erreur: 'Ce produit existe déjà dans cette catégorie' }, 409);
        }

        const id = crypto.randomUUID();
        const { error } = await admin.from('produits_inventaire').insert({
          id,
          restaurant_id: produit.restaurant_id,
          code: `POS_${id}`,
          categorie: produit.categorie,
          nom: produit.nom,
          prix: produit.prix,
          unite: produit.unite,
          role: 'COMPTE',
          ratio: null,
          ordre: Math.max(0, ...(existants ?? []).map((p) => Number(p.ordre) || 0)) + 1,
          actif: true,
        });
        if (error) throw new Error(`Création du produit impossible : ${error.message}`);
        await tracer(admin, siege, 'INVENTAIRE_PRODUIT_CREER', {
          entite: 'produits_inventaire', entiteId: id, portee: [produit.restaurant_id], meta: produit,
        });
        return jsonCors({ id, nom: produit.nom });
      }

      case 'inventaire_recette_enregistrer': {
        exigeAdmin(siege);
        const resultat = lireLiaisonRecette(corps);
        if (!resultat.valeur) return jsonCors({ erreur: resultat.erreur }, 400);
        const liaison = resultat.valeur;
        const [restaurantRep, produitRep, articleRep] = await Promise.all([
          admin.from('restaurants').select('restaurant_id')
            .eq('restaurant_id', liaison.restaurant_id).eq('actif', true).maybeSingle(),
          admin.from('produits_inventaire').select('id,nom,role,actif')
            .eq('restaurant_id', liaison.restaurant_id).eq('id', liaison.produit_id).maybeSingle(),
          admin.from('articles').select('id,nom,actif')
            .eq('restaurant_id', liaison.restaurant_id).eq('id', liaison.article_id).maybeSingle(),
        ]);
        if (restaurantRep.error || produitRep.error || articleRep.error) throw new Error('Vérification de la recette impossible');
        if (!restaurantRep.data) return jsonCors({ erreur: 'Restaurant introuvable ou inactif' }, 404);
        if (!produitRep.data?.actif) return jsonCors({ erreur: 'Produit d’inventaire introuvable ou inactif' }, 404);
        if (!articleRep.data?.actif) return jsonCors({ erreur: 'Article vendu introuvable ou inactif' }, 404);
        const role = String(produitRep.data.role ?? '');
        if (role === 'ENTREE' || role === 'AUTO_ENT' || role === 'DARINA' || role.startsWith('TOTAL')) {
          return jsonCors({ erreur: 'Cette ligne a des sorties calculées et ne prend pas de recette' }, 400);
        }

        const { data: existante, error: erreurExistante } = await admin.from('inventaire_consommations')
          .select('id').eq('restaurant_id', liaison.restaurant_id)
          .eq('produit_id', liaison.produit_id).eq('article_id', liaison.article_id).maybeSingle();
        if (erreurExistante) throw new Error('Lecture de la recette impossible');
        const id = existante?.id ?? crypto.randomUUID();
        const { error } = await admin.from('inventaire_consommations').upsert({
          id, ...liaison,
        }, { onConflict: 'restaurant_id,id' });
        if (error) throw new Error(`Enregistrement de la recette impossible : ${error.message}`);
        await tracer(admin, siege, 'INVENTAIRE_RECETTE_ENREGISTRER', {
          entite: 'inventaire_consommations', entiteId: id, portee: [liaison.restaurant_id],
          meta: { produit: produitRep.data.nom, article: articleRep.data.nom, quantite: liaison.quantite },
        });
        return jsonCors({ id });
      }

      // -- Demander à la caisse d'un restaurant d'envoyer ses produits
      // -- d'inventaire et ses recettes au cloud. Même chemin que le rasage :
      // -- un ordre dans la file, que le site exécute à son prochain cycle
      // -- (30 s) avec le code du bouton « Envoyer les produits existants au
      // -- siège ». Sans lui, rien à lier ici tant qu'on n'est pas passé sur
      // -- chaque caisse.
      case 'inventaire_publier_demander': {
        exigeAdmin(siege);
        const restaurantId = corps.restaurant_id;
        if (!uuidValide(restaurantId)) return jsonCors({ erreur: 'Restaurant invalide' }, 400);
        const { data: restaurant, error: erreurRestaurant } = await admin.from('restaurants')
          .select('restaurant_id,nom,marque,code').eq('restaurant_id', restaurantId).eq('actif', true).maybeSingle();
        if (erreurRestaurant) throw new Error('Vérification du restaurant impossible');
        if (!restaurant) return jsonCors({ erreur: 'Restaurant introuvable ou inactif' }, 404);
        if (restaurant.marque === 'A_LA_BRAISE' || restaurant.code === 'ALA_BRAISE') {
          return jsonCors({ erreur: 'Le transfert de produits À la Braise nécessite une validation particulière' }, 403);
        }

        // Une demande qui attend encore suffit : on la rend au lieu d'en empiler.
        const { data: enAttente, error: erreurAttente } = await admin.from('ordres_site')
          .select('id').eq('restaurant_id', restaurantId).eq('type', 'PUBLIER_INVENTAIRE')
          .eq('statut', 'EN_ATTENTE').gt('expire_le', new Date().toISOString()).limit(1);
        if (erreurAttente) throw new Error('Lecture des ordres impossible');
        if (enAttente && enAttente.length > 0) return jsonCors({ ordre_id: enAttente[0]!.id, deja_en_attente: true });

        const id = crypto.randomUUID();
        const { error } = await admin.from('ordres_site').insert({
          id,
          restaurant_id: restaurantId,
          type: 'PUBLIER_INVENTAIRE',
          params: {},
          demandeur: siege.nomComplet,
          demandeur_id: siege.userId,
          // Rien de daté à protéger : on laisse une journée à un poste éteint.
          expire_le: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
        });
        if (error) throw new Error(`Création de l’ordre impossible : ${error.message}`);
        await tracer(admin, siege, 'ORDRE_PUBLIER_INVENTAIRE', {
          entite: 'ordres_site', entiteId: id, portee: [restaurantId], meta: { restaurant: restaurant.nom },
        });
        return jsonCors({ ordre_id: id, deja_en_attente: false });
      }

      // Modification EXCLUSIVEMENT d'une ligne existante d'un seul restaurant.
      // Pas d'upsert : une erreur d'ID ne doit jamais créer un plat ailleurs.
      case 'catalogue_article_modifier': {
        exigeAdmin(siege);
        const resultat = lireModificationArticle(corps);
        if (!resultat.valeur) return jsonCors({ erreur: resultat.erreur }, 400);
        const article = resultat.valeur;

        const { data: restaurant, error: erreurRestaurant } = await admin.from('restaurants')
          .select('restaurant_id').eq('restaurant_id', article.restaurant_id).eq('actif', true).maybeSingle();
        if (erreurRestaurant) throw new Error('Vérification du restaurant impossible');
        if (!restaurant) return jsonCors({ erreur: 'Restaurant introuvable ou inactif' }, 404);

        const { data: avant, error: erreurAvant } = await admin.from('articles')
          .select('id, categorie_id, nom, description, prix_base, image_url, disponible, actif, updated_at, version')
          .eq('restaurant_id', article.restaurant_id).eq('id', article.article_id).maybeSingle();
        if (erreurAvant) throw new Error('Lecture de l’article impossible');
        if (!avant) return jsonCors({ erreur: 'Article introuvable dans ce restaurant' }, 404);

        const { data: categorie, error: erreurCategorie } = await admin.from('categories')
          .select('id').eq('restaurant_id', article.restaurant_id)
          .eq('id', article.categorie_id).eq('actif', true).maybeSingle();
        if (erreurCategorie) throw new Error('Vérification de la catégorie impossible');
        if (!categorie) return jsonCors({ erreur: 'Cette catégorie n’existe pas dans ce restaurant ou est inactive' }, 400);

        const changements = {
          categorie_id: article.categorie_id,
          nom: article.nom,
          description: article.description,
          prix_base: article.prix_base,
          image_url: article.image_url,
          disponible: article.disponible,
          actif: article.actif,
          updated_at: new Date().toISOString(),
        };
        const { data: apres, error: erreurMaj } = await admin.from('articles').update(changements)
          .eq('restaurant_id', article.restaurant_id).eq('id', article.article_id)
          .eq('version', article.version_attendue).select('id, updated_at, version').maybeSingle();
        if (erreurMaj) throw new Error(`Modification impossible : ${erreurMaj.message}`);
        if (!apres) return jsonCors({ erreur: 'L’article a changé entre-temps. Rechargez le menu avant de réessayer.' }, 409);

        await tracer(admin, siege, 'CATALOGUE_ARTICLE_MODIFIER', {
          entite: 'articles', entiteId: article.article_id, portee: [article.restaurant_id],
          meta: { avant, apres: changements },
        });
        return jsonCors({ article_id: article.article_id, updated_at: apres.updated_at });
      }

      // -- Diffuser un article vers UN ou PLUSIEURS restaurants.
      // --
      // -- Écriture dans les tables du cloud, que chaque site tire par la
      // -- descente CATALOGUE (moins de 5 min). On n'invente aucun canal : un
      // -- trigger cloud bump `version`, et sync-pull sert les lignes dont
      // -- `version > N` au restaurant concerné.
      // --
      // -- L'article porte le MÊME uuid sur tous les sites visés : c'est la
      // -- convention déjà retenue pour `produits_inventaire` — l'identifiant
      // -- reste le même du siège jusqu'aux caisses, sans quoi rien ne
      // -- rattacherait le plat d'un restaurant à celui du voisin.
      case 'catalogue_diffuser': {
        exigeAdmin(siege);

        const nom = String(corps.nom ?? '').trim();
        const prix = Number(corps.prix_base ?? NaN);
        const cibles = Array.isArray(corps.cibles) ? (corps.cibles as { restaurant_id: string; categorie_id: string }[]) : [];
        const description = corps.description ? String(corps.description).trim() : null;
        const imageUrl = corps.image_url ? String(corps.image_url).trim() : null;

        if (!nom) return jsonCors({ erreur: 'Le nom de l’article est obligatoire' }, 400);
        if (!Number.isInteger(prix) || prix < 0) {
          return jsonCors({ erreur: 'Le prix doit être un entier en FCFA, sans centimes' }, 400);
        }
        if (cibles.length === 0) return jsonCors({ erreur: 'Choisissez au moins un restaurant' }, 400);
        for (const c of cibles) {
          if (!c?.restaurant_id || !c?.categorie_id) {
            return jsonCors({ erreur: 'Un des restaurants n’a pas de catégorie correspondante' }, 400);
          }
        }

        // Protection serveur, indépendamment des cases cochées dans le
        // navigateur : aucun ajout de produit à À la Braise via une diffusion.
        const idsCibles = [...new Set(cibles.map((c) => c.restaurant_id))];
        const { data: restaurantsCibles, error: erreurCibles } = await admin.from('restaurants')
          .select('restaurant_id, marque, code, actif').in('restaurant_id', idsCibles);
        if (erreurCibles) throw new Error('Vérification des restaurants impossible');
        if ((restaurantsCibles ?? []).length !== idsCibles.length || restaurantsCibles?.some((r) => !r.actif)) {
          return jsonCors({ erreur: 'Un des restaurants est introuvable ou inactif' }, 400);
        }
        if (restaurantsCibles?.some((r) => r.marque === 'A_LA_BRAISE' || r.code === 'ALA_BRAISE')) {
          return jsonCors({ erreur: 'La création de produits à À la Braise nécessite une validation particulière' }, 403);
        }
        const { data: categoriesCibles, error: erreurCategoriesCibles } = await admin.from('categories')
          .select('restaurant_id, id, actif')
          .in('restaurant_id', idsCibles).in('id', cibles.map((c) => c.categorie_id));
        if (erreurCategoriesCibles) throw new Error('Vérification des catégories impossible');
        const pairesValides = new Set((categoriesCibles ?? []).filter((c) => c.actif)
          .map((c) => `${c.restaurant_id}:${c.id}`));
        if (cibles.some((c) => !pairesValides.has(`${c.restaurant_id}:${c.categorie_id}`))) {
          return jsonCors({ erreur: 'Une catégorie ne correspond pas au restaurant choisi' }, 400);
        }

        // Un seul uuid pour tout le lot.
        const articleId = crypto.randomUUID();
        const lignes = cibles.map((c) => ({
          restaurant_id: c.restaurant_id,
          id: articleId,
          categorie_id: c.categorie_id,
          nom,
          description,
          prix_base: prix,
          image_url: imageUrl,
          disponible: true,
          actif: true,
          updated_at: new Date().toISOString(),
        }));

        // Conflit TOUJOURS préfixé par restaurant_id : les uuid du catalogue ne
        // sont uniques que PAR SITE, un upsert sur `id` seul réécrirait la ligne
        // — et le restaurant_id — d'un autre restaurant.
        const { error } = await admin.from('articles').upsert(lignes, { onConflict: 'restaurant_id,id' });
        if (error) throw new Error(`Diffusion impossible : ${error.message}`);

        await tracer(admin, siege, 'CATALOGUE_DIFFUSER', {
          entite: 'articles',
          entiteId: articleId,
          portee: cibles.map((c) => c.restaurant_id),
          meta: { nom, prix_base: prix, nb_restaurants: cibles.length },
        });

        return jsonCors({ article_id: articleId, diffuse_vers: cibles.length });
      }

      // -- RÔLES : ce que chaque restaurant donne à chaque rôle.
      // --
      // -- Les sites publient `roles` et `role_permissions` par la montée ; le
      // -- siège les relit ici pour montrer les DIVERGENCES — quel restaurant a
      // -- donné la remise à ses caissiers, lequel ne l'a pas.
      case 'roles_groupe': {
        const [roles, perms] = await Promise.all([
          admin.from('roles').select('restaurant_id, id, nom, systeme, actif'),
          admin.from('role_permissions').select('restaurant_id, role_id, permissions'),
        ]);
        if (roles.error) throw new Error('Lecture des rôles impossible');
        if (perms.error) throw new Error('Lecture des permissions impossible');

        const parRole = new Map<string, string[]>();
        for (const p of (perms.data ?? []) as { restaurant_id: string; role_id: string; permissions: unknown }[]) {
          parRole.set(
            `${p.restaurant_id}:${p.role_id}`,
            Array.isArray(p.permissions) ? (p.permissions as unknown[]).filter((x): x is string => typeof x === 'string') : [],
          );
        }
        return jsonCors({
          roles: (roles.data ?? []).map((r) => ({
            ...r,
            permissions: parRole.get(`${r.restaurant_id}:${r.id}`) ?? [],
          })),
        });
      }

      // -- Diffuser un jeu de permissions vers plusieurs restaurants.
      // --
      // -- Comme pour un article, le siège vise un rôle PAR SON NOM et la
      // -- console a résolu l'id propre à chaque site : `roles.nom` est UNIQUE
      // -- en local, y pousser un uuid étranger casserait toute la descente.
      // --
      // -- Les gardes du POS sont reprises telles quelles. Elles ne sont pas
      // -- décoratives : diffuser un mauvais jeu sur tous les restaurants d'un clic est
      // -- exactement le geste qui enferme tout le monde dehors.
      case 'roles_diffuser': {
        exigeAdmin(siege);

        const nomRole = String(corps.role_nom ?? '').trim();
        const cibles = Array.isArray(corps.cibles) ? (corps.cibles as { restaurant_id: string; role_id: string }[]) : [];
        const demandees = Array.isArray(corps.permissions)
          ? (corps.permissions as unknown[]).filter((p): p is string => typeof p === 'string')
          : [];

        if (!nomRole) return jsonCors({ erreur: 'Rôle non précisé' }, 400);
        if (cibles.length === 0) return jsonCors({ erreur: 'Choisissez au moins un restaurant' }, 400);

        // Rôles VERROUILLÉS : le propriétaire et le superviseur ne se modifient
        // pas, ici pas plus que depuis la caisse.
        if (['PROPRIETAIRE', 'SUPERVISEUR'].includes(nomRole.toUpperCase())) {
          return jsonCors({ erreur: 'Le compte propriétaire est protégé' }, 403);
        }
        // Permission PROTÉGÉE : « Rôles & accès » ne s'attribue à aucun autre
        // rôle — sinon n'importe qui peut se donner tout le reste.
        if (demandees.includes('roles.gerer')) {
          return jsonCors({ erreur: 'La permission « Rôles & accès » ne peut pas être attribuée à ce rôle' }, 403);
        }

        const permissions = [...new Set(demandees)];
        const lignes = cibles.map((c) => ({
          restaurant_id: c.restaurant_id,
          id: c.role_id, // `role_permissions.id` = role_id côté cloud
          role_id: c.role_id,
          permissions,
        }));

        const { error } = await admin.from('role_permissions').upsert(lignes, { onConflict: 'restaurant_id,id' });
        if (error) throw new Error(`Diffusion impossible : ${error.message}`);

        await tracer(admin, siege, 'ROLES_DIFFUSER', {
          entite: 'role_permissions',
          entiteId: nomRole,
          portee: cibles.map((c) => c.restaurant_id),
          meta: { role_nom: nomRole, nb_permissions: permissions.length, permissions },
        });

        return jsonCors({ diffuse_vers: cibles.length, permissions: permissions.length });
      }

      // -- Créer une CATÉGORIE et la diffuser vers un ou plusieurs restaurants.
      // --
      // -- Le catalogue COURANT ne voyage que vers le bas. Une publication
      // -- ponctuelle des catalogues historiques existe dans sync-push ; elle
      // -- rapproche les noms avant insertion puis laisse le cloud maître.
      case 'categorie_creer': {
        exigeAdmin(siege);

        const nom = String(corps.nom ?? '').trim();
        const ordre = Number.isInteger(corps.ordre) ? (corps.ordre as number) : 0;
        const restaurants = Array.isArray(corps.restaurants) ? (corps.restaurants as string[]) : [];

        if (!nom) return jsonCors({ erreur: 'Le nom de la catégorie est obligatoire' }, 400);
        if (restaurants.length === 0) return jsonCors({ erreur: 'Choisissez au moins un restaurant' }, 400);

        // Un seul uuid pour tout le lot : la catégorie créée au siège porte le
        // même identifiant sur toutes les caisses visées, comme le reste du
        // catalogue diffusé.
        const categorieId = crypto.randomUUID();
        const lignes = restaurants.map((restaurant_id) => ({
          restaurant_id,
          id: categorieId,
          parent_id: null,
          nom,
          ordre,
          actif: true,
        }));

        const { error } = await admin.from('categories').upsert(lignes, { onConflict: 'restaurant_id,id' });
        if (error) throw new Error(`Création impossible : ${error.message}`);

        await tracer(admin, siege, 'CATEGORIE_CREER', {
          entite: 'categories',
          entiteId: categorieId,
          portee: restaurants,
          meta: { nom, ordre, nb_restaurants: restaurants.length },
        });

        return jsonCors({ categorie_id: categorieId, diffuse_vers: restaurants.length });
      }

      // -- PHOTO D'ARTICLE : une URL de téléversement signée.
      // --
      // -- Le fichier ne transite PAS par cette fonction. Elle signe une URL,
      // -- le navigateur y dépose l'image en direct : une photo de 2 Mo en
      // -- base64 dans un corps JSON, c'est 2,7 Mo de payload et une fonction
      // -- qui recopie l'octet pour rien.
      // --
      // -- Le bucket est créé à la première photo. `createBucket` échoue si le
      // -- bucket existe : on avale cette erreur-là, et elle seule.
      case 'photo_signer': {
        exigeAdmin(siege);

        const extension = String(corps.extension ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'avif'];
        if (!EXTENSIONS.includes(extension)) {
          return jsonCors({ erreur: 'Format d’image non accepté (jpg, png, webp ou avif)' }, 400);
        }

        const bucket = 'photos';
        const { error: erreurBucket } = await admin.storage.createBucket(bucket, { public: true });
        // « already exists » est le cas NORMAL dès la deuxième photo.
        if (erreurBucket && !/exist/i.test(erreurBucket.message)) {
          throw new Error(`Espace de stockage indisponible : ${erreurBucket.message}`);
        }

        const chemin = `articles/${crypto.randomUUID()}.${extension}`;
        const { data, error } = await admin.storage.from(bucket).createSignedUploadUrl(chemin);
        if (error || !data) throw new Error('Impossible de préparer le téléversement');

        const { data: publique } = admin.storage.from(bucket).getPublicUrl(chemin);
        return jsonCors({
          bucket,
          chemin: data.path,
          jeton: data.token,
          url_publique: publique.publicUrl,
        });
      }

      // -- SÉQUENCES : où en est la journée de chaque restaurant.
      // --
      // -- Une séquence ouverte depuis douze heures, c'est un gérant qui a
      // -- oublié de raser. C'est ce que cet écran vient montrer — et les
      // -- shifts qu'elle contient, parce qu'on ne rase pas ce qu'on ne voit pas.
      case 'sequences_groupe': {
        const [seqs, shifts, ordres] = await Promise.all([
          admin
            .from('sequences_caisse')
            .select('restaurant_id, id, ouverte_le, cloturee_le, statut')
            .eq('statut', 'OUVERTE'),
          // Borné : sans limite, PostgREST tronque en silence sur un site qui
          // tourne depuis des mois, et la séquence perdrait des shifts.
          admin
            .from('services_caisse')
            .select('restaurant_id, id, sequence_id, caissier_id, ouvert_le, cloture_le, statut, ecart, rapport_z')
            .order('ouvert_le', { ascending: false })
            .limit(500),
          // Les ordres de RASAGE seulement : ceux de PIN portent l'empreinte
          // d'un code, qui n'a rien à faire sur un écran ouvert au niveau LECTURE.
          admin
            .from('ordres_site')
            .select('id, restaurant_id, type, params, demandeur, statut, cree_le, execute_le, erreur')
            .eq('type', 'RASER_SEQUENCE')
            .order('cree_le', { ascending: false })
            .limit(50),
        ]);
        if (seqs.error) throw new Error('Lecture des séquences impossible');
        if (shifts.error) throw new Error('Lecture des shifts impossible');
        if (ordres.error) throw new Error('Lecture des ordres impossible');

        // Le total d'un shift se lit dans son rapport Z figé : le cloud n'a pas
        // de colonne de vente sur `services_caisse`, et refaire la somme des
        // paiements ici donnerait un chiffre qui pourrait différer du ticket.
        type Shift = {
          restaurant_id: string;
          id: string;
          sequence_id: string | null;
          caissier_id: string | null;
          ouvert_le: string;
          cloture_le: string | null;
          statut: string;
          ecart: number | null;
          rapport_z: { caissier?: string; vente_totale?: number } | null;
        };

        return jsonCors({
          sequences: (seqs.data ?? []).map((sq) => ({
            restaurant_id: sq.restaurant_id,
            sequence_id: sq.id,
            ouverte_le: sq.ouverte_le,
            shifts: ((shifts.data ?? []) as Shift[])
              .filter((s) => s.restaurant_id === sq.restaurant_id && s.sequence_id === sq.id)
              .map((s) => ({
                service_id: s.id,
                caissier: s.rapport_z?.caissier ?? null,
                ouvert_le: s.ouvert_le,
                cloture_le: s.cloture_le,
                statut: s.statut,
                ecart: s.ecart,
                vente_totale: s.rapport_z?.vente_totale ?? null,
              })),
          })),
          ordres: ordres.data ?? [],
        });
      }

      // -- Créer un ORDRE pour un site. Rien n'est exécuté ici : la ligne est
      // -- posée dans la file, le site viendra la chercher à son prochain cycle
      // -- (30 s) et rendra compte. Le siège ne peut pas joindre un mini-PC
      // -- derrière la box d'un restaurant.
      case 'ordre_creer': {
        exigeAdmin(siege);

        const restaurantId = String(corps.restaurant_id ?? '');
        const type = String(corps.type ?? '');
        if (!restaurantId) return jsonCors({ erreur: 'Restaurant non précisé' }, 400);
        if (type !== 'RASER_SEQUENCE') return jsonCors({ erreur: `Ordre inconnu : ${type}` }, 400);

        const sequenceId = String((corps.params as Record<string, unknown>)?.sequence_id ?? '');
        if (!sequenceId) {
          return jsonCors({ erreur: 'La séquence à raser doit être précisée' }, 400);
        }

        // Un seul ordre de rasage en attente par site : deux ordres empilés, le
        // second raserait la séquence SUIVANTE. Le garde-fou d'obsolescence
        // côté POS le refuserait, mais mieux vaut ne pas le créer.
        const { data: dejaEnAttente } = await admin
          .from('ordres_site')
          .select('id')
          .eq('restaurant_id', restaurantId)
          .eq('type', 'RASER_SEQUENCE')
          .eq('statut', 'EN_ATTENTE')
          .limit(1);
        if (dejaEnAttente && dejaEnAttente.length > 0) {
          return jsonCors({ erreur: 'Un rasage est déjà en attente pour ce restaurant' }, 409);
        }

        const id = crypto.randomUUID();
        const { error } = await admin.from('ordres_site').insert({
          id,
          restaurant_id: restaurantId,
          type,
          params: corps.params ?? {},
          demandeur: siege.nomComplet,
          demandeur_id: siege.userId,
        });
        if (error) throw new Error(`Création de l’ordre impossible : ${error.message}`);

        await tracer(admin, siege, 'ORDRE_RASER_SEQUENCE', {
          entite: 'ordres_site',
          entiteId: id,
          portee: [restaurantId],
          meta: { sequence_id: sequenceId, service_ids: (corps.params as Record<string, unknown>)?.service_ids ?? null },
        });

        return jsonCors({ ordre_id: id });
      }

      // -- RÉINITIALISER LE PIN d'un travailleur, depuis la console.
      // --
      // -- Même chemin que le rasage : un ordre dans la file, que le site
      // -- exécute à son prochain cycle (30 s). Le CODE TEMPORAIRE est tiré
      // -- ici, montré une seule fois à l'administrateur, et ne part vers le
      // -- site que HACHÉ en argon2id : le cloud n'en garde jamais le clair.
      // -- Le travailleur le tape sur la caisse comme un code d'arrivée, puis
      // -- pose son nouveau PIN — le siège ne choisit jamais le PIN lui-même.
      case 'pin_reinitialiser': {
        exigeAdmin(siege);

        const travailleurId = String(corps.travailleur_id ?? '');
        if (!uuidValide(travailleurId)) return jsonCors({ erreur: 'Travailleur non précisé' }, 400);

        const [travailleur] = (await samtrackly(
          `travailleurs?select=id,nom,restaurant_id&archived_at=is.null&id=eq.${travailleurId}`,
        )) as { id: string; nom: string | null; restaurant_id: string | null }[];
        if (!travailleur) return jsonCors({ erreur: 'Travailleur introuvable dans SamerTrackly' }, 404);
        if (!travailleur.restaurant_id) {
          return jsonCors({ erreur: 'Ce travailleur n’est rattaché à aucun restaurant' }, 400);
        }

        const { data: resto, error: errResto } = await admin
          .from('restaurants')
          .select('restaurant_id, nom')
          .eq('samtrackly_id', travailleur.restaurant_id)
          .eq('actif', true)
          // Un poste remplacé laisse un temps son ancienne ligne : le plus récent fait foi.
          .order('enrole_le', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (errResto) throw new Error('Lecture des restaurants impossible');
        if (!resto) {
          return jsonCors({ erreur: 'La caisse de ce restaurant n’est pas encore reliée au cloud' }, 409);
        }

        // Une demande plus récente remplace celle qui attend encore : seul le
        // dernier code montré doit valoir. Si le site avait déjà pris l'ancienne,
        // la nouvelle passe derrière et l'écrase — le résultat est le même.
        await admin
          .from('ordres_site')
          .update({ statut: 'EXPIRE', erreur: 'Remplacé par une demande plus récente' })
          .eq('restaurant_id', resto.restaurant_id)
          .eq('type', 'REINIT_PIN')
          .eq('statut', 'EN_ATTENTE')
          .eq('params->>externe_id', travailleur.id);

        const code = String(crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000).padStart(6, '0');
        const codeHash = await argon2id({
          password: code,
          salt: crypto.getRandomValues(new Uint8Array(16)),
          parallelism: 1,
          iterations: 2,
          memorySize: 19456,
          hashLength: 32,
          outputType: 'encoded',
        });

        const id = crypto.randomUUID();
        const { error } = await admin.from('ordres_site').insert({
          id,
          restaurant_id: resto.restaurant_id,
          type: 'REINIT_PIN',
          params: { externe_id: travailleur.id, nom: travailleur.nom, code_hash: codeHash },
          demandeur: siege.nomComplet,
          demandeur_id: siege.userId,
          // Pas de recette à protéger ici : on laisse au site une journée pour
          // venir chercher l'ordre (poste éteint la nuit, coupure internet).
          expire_le: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
        });
        if (error) throw new Error(`Création de l’ordre impossible : ${error.message}`);

        await tracer(admin, siege, 'ORDRE_REINIT_PIN', {
          entite: 'ordres_site',
          entiteId: id,
          portee: [resto.restaurant_id],
          meta: { travailleur_id: travailleur.id, nom: travailleur.nom },
        });

        return jsonCors({ ordre_id: id, code, restaurant_nom: resto.nom });
      }

      // -- Où en est un ordre : la console interroge après une réinitialisation
      // -- de PIN, pour dire quand le code est utilisable sur la caisse.
      case 'ordre_etat': {
        exigeAdmin(siege);
        const id = String(corps.id ?? '');
        if (!uuidValide(id)) return jsonCors({ erreur: 'Ordre non précisé' }, 400);
        const { data, error } = await admin
          .from('ordres_site')
          .select('id, type, statut, execute_le, expire_le, erreur, resultat')
          .eq('id', id)
          .maybeSingle();
        if (error) throw new Error('Lecture de l’ordre impossible');
        if (!data) return jsonCors({ erreur: 'Ordre introuvable' }, 404);
        return jsonCors({ ordre: data });
      }

      // -- Meilleurs clients du mois d'UN restaurant, et son tirage s'il a eu
      // -- lieu. Lecture : ouverte au niveau LECTURE.
      case 'clients_mois': {
        if (!uuidValide(corps.restaurant_id)) return jsonCors({ erreur: 'Choisissez un restaurant' }, 400);
        const mois = lireMois(corps.mois);
        if (!mois) return jsonCors({ erreur: 'Mois invalide' }, 400);
        const [participants, tirage] = await Promise.all([
          participantsDuMois(admin, corps.restaurant_id, mois),
          tirageDuMois(admin, corps.restaurant_id, mois),
        ]);
        return jsonCors({
          mois: mois.mois,
          mois_termine: moisTermine(mois, new Date()),
          // Le classement TEL QU'IL EST AUJOURD'HUI. Une fois le tirage fait,
          // c'est la liste figée dans `tirage.participants` qui fait foi : une
          // vente montée en retard peut avoir bougé le classement depuis.
          participants,
          tirage,
        });
      }

      /**
       * Tirage au sort du gagnant d'un restaurant pour un mois.
       *
       * Tout se décide ICI : la liste des participants est recalculée (on ne
       * prend pas celle que la console a affichée — elle pourrait être forgée),
       * l'aléa est cryptographique, et la ligne est écrite dans une table
       * append-only à clé unique (restaurant, mois). Un second tirage échoue
       * donc en base, même lancé au même instant depuis deux navigateurs : on
       * ne peut pas relancer jusqu'à tomber sur le gagnant voulu.
       */
      case 'tirage_clients': {
        exigeAdmin(siege);
        if (!uuidValide(corps.restaurant_id)) return jsonCors({ erreur: 'Choisissez un restaurant' }, 400);
        const restaurantId = corps.restaurant_id;
        const mois = lireMois(corps.mois);
        if (!mois) return jsonCors({ erreur: 'Mois invalide' }, 400);
        if (!moisTermine(mois, new Date())) {
          return jsonCors({ erreur: 'Ce mois n’est pas terminé : le tirage se fait à partir du 1er du mois suivant' }, 409);
        }

        const { data: restaurant, error: erreurRestaurant } = await admin.from('restaurants')
          .select('restaurant_id, nom').eq('restaurant_id', restaurantId).maybeSingle();
        if (erreurRestaurant) throw new Error('Vérification du restaurant impossible');
        if (!restaurant) return jsonCors({ erreur: 'Restaurant introuvable' }, 404);

        const existant = await tirageDuMois(admin, restaurantId, mois);
        if (existant) {
          return jsonCors({ erreur: 'Le tirage de ce mois a déjà eu lieu pour ce restaurant', tirage: existant }, 409);
        }

        const participants = await participantsDuMois(admin, restaurantId, mois);
        if (participants.length === 0) {
          return jsonCors({ erreur: 'Aucun client fidélité n’a acheté dans ce restaurant ce mois-là' }, 409);
        }
        const gagnant = tirerAuSort(participants);

        const { data: tirage, error } = await admin.from('tirages_clients').insert({
          restaurant_id: restaurantId,
          mois: mois.premier_jour,
          tire_par: siege.userId,
          tire_par_nom: siege.nomComplet,
          participants,
          gagnant_client_id: gagnant.client_id,
          gagnant_rang: gagnant.rang,
        }).select(COLONNES_TIRAGE).single();
        if (error) {
          // Course perdue contre un autre tirage du même mois : la contrainte
          // d'unicité a tranché, on renvoie celui qui a été enregistré.
          if (error.code === '23505') {
            return jsonCors({
              erreur: 'Le tirage de ce mois a déjà eu lieu pour ce restaurant',
              tirage: await tirageDuMois(admin, restaurantId, mois),
            }, 409);
          }
          throw new Error(`Enregistrement du tirage impossible : ${error.message}`);
        }

        await tracer(admin, siege, 'TIRAGE_CLIENTS', {
          entite: 'tirages_clients',
          entiteId: (tirage as { id: string }).id,
          portee: [restaurantId],
          meta: {
            mois: mois.mois,
            nb_participants: participants.length,
            gagnant_client_id: gagnant.client_id,
            gagnant_rang: gagnant.rang,
          },
        });

        return jsonCors({ tirage });
      }

      // -- Historique des tirages, du plus récent au plus ancien. Sans
      // -- restaurant : tout le groupe (8 gagnants par mois).
      case 'tirages_clients': {
        let requete = admin.from('tirages_clients')
          .select(COLONNES_TIRAGE)
          .order('mois', { ascending: false })
          .order('tire_le', { ascending: false })
          .limit(500);
        if (corps.restaurant_id !== undefined && corps.restaurant_id !== null && corps.restaurant_id !== '') {
          if (!uuidValide(corps.restaurant_id)) return jsonCors({ erreur: 'Restaurant invalide' }, 400);
          requete = requete.eq('restaurant_id', corps.restaurant_id);
        }
        const { data, error } = await requete;
        if (error) throw new Error('Lecture des tirages impossible');
        return jsonCors({ tirages: data ?? [] });
      }

      default: {
        // Mise à jour à distance des postes : actions `maj_*` (siege/maj.ts).
        const reponse = action.startsWith('maj_')
          ? await actionMaj(admin, siege, action, corps, (a, d) => tracer(admin, siege, a, d))
          : null;
        return reponse ?? jsonCors({ erreur: `Action inconnue : ${action}` }, 400);
      }
    }
  } catch (e) {
    if (e instanceof ErreurAuth) return jsonCors({ erreur: e.message }, 403);
    return jsonCors({ erreur: e instanceof Error ? e.message : 'Erreur interne' }, 500);
  }
});
