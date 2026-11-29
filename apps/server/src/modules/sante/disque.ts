/**
 * GARDE-FOU DISQUE (29/11/2026).
 *
 * Ce jour-là, un poste ne démarrait plus : 76 Go de fichiers laissés dans
 * %TEMP% par un autre programme (≈ 200 copies de 380 Mo depuis décembre 2025),
 * disque à 0 octet libre. pnpm, PostgreSQL et la caisse échouent alors sans
 * message clair (« disk I/O error »). Le POS n'était pas en cause — PosSamer.exe
 * se décompresse toujours dans le même `%TEMP%\PosSamerApp` et le vide — mais
 * c'est lui qui s'arrête.
 *
 * Deux protections, une fois par jour :
 *  1. Nettoyage de %TEMP% : tout ce qui n'a pas bougé depuis 7 jours part, comme
 *     le fait l'« Assistant Stockage » de Windows. Un dossier dont UN fichier a
 *     bougé récemment est gardé (un programme s'en sert encore). Le dossier de
 *     la caisse et ses journaux ne sont jamais touchés.
 *  2. Alerte « disque presque plein » dans la page Santé, avant la panne.
 *
 * Un gros nettoyage est lui-même signalé, avec les noms et les premiers
 * fichiers de ce qui a été supprimé : c'est ce qui permettra de reconnaître le
 * programme qui remplit le disque, le jour où il recommence.
 */
import { lstat, readdir, rm, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const JOUR_MS = 24 * 3600 * 1000;
const GO = 1024 ** 3;

/** Âge minimal (dernière modification dans tout l'élément) avant suppression. */
export const AGE_MIN_TEMP_MS = 7 * JOUR_MS;
/** Sous ce seuil, la page Santé alerte. */
export const SEUIL_ALERTE_DISQUE_OCTETS = 5 * GO;
/** Au-delà, un nettoyage n'est plus « ordinaire » : un programme remplit le disque. */
export const SEUIL_SIGNALEMENT_NETTOYAGE_OCTETS = 1 * GO;
/** Cadence de la vérification. */
export const INTERVALLE_VERIFICATION_DISQUE_MS = JOUR_MS;

/** Ce qui appartient à la caisse elle-même (apps/desktop/main.js, package.json « unpackDirName »). */
const PROTEGES: RegExp[] = [/^PosSamerApp$/i, /^possamer-/i];
const NOMBRE_APERCU = 5;
const NOMBRE_DETAIL = 15;

export interface ElementSupprime {
  nom: string;
  octets: number;
  modifie_le: string;
  /** Premiers noms trouvés dedans (dossier) — pour reconnaître le programme. */
  apercu: string[];
}

export interface BilanNettoyage {
  dossier: string;
  supprimes: ElementSupprime[];
  octets_liberes: number;
  /** Éléments anciens qu'on n'a pas pu supprimer (fichier ouvert…). */
  ignores: number;
}

interface Mesure {
  octets: number;
  /** Dernière modification la plus récente, dans tout l'arbre. */
  plusRecentMs: number;
}

/** Taille et date la plus récente d'un élément. Liens non suivis ; erreurs ignorées. */
async function mesurer(chemin: string): Promise<Mesure> {
  const st = await lstat(chemin);
  if (!st.isDirectory()) return { octets: st.isFile() ? st.size : 0, plusRecentMs: st.mtimeMs };
  let octets = 0;
  let plusRecentMs = st.mtimeMs;
  const entrees = await readdir(chemin).catch(() => [] as string[]);
  for (const nom of entrees) {
    const m = await mesurer(path.join(chemin, nom)).catch(() => null);
    if (!m) continue;
    octets += m.octets;
    plusRecentMs = Math.max(plusRecentMs, m.plusRecentMs);
  }
  return { octets, plusRecentMs };
}

async function apercu(chemin: string): Promise<string[]> {
  const st = await lstat(chemin);
  if (!st.isDirectory()) return [];
  const noms = await readdir(chemin).catch(() => [] as string[]);
  return noms.slice(0, NOMBRE_APERCU);
}

export interface OptionsNettoyage {
  dossier?: string;
  maintenant?: Date;
  ageMinMs?: number;
}

export async function nettoyerTemp(options: OptionsNettoyage = {}): Promise<BilanNettoyage> {
  const dossier = options.dossier ?? tmpdir();
  const limite = (options.maintenant ?? new Date()).getTime() - (options.ageMinMs ?? AGE_MIN_TEMP_MS);
  const bilan: BilanNettoyage = { dossier, supprimes: [], octets_liberes: 0, ignores: 0 };

  const noms = await readdir(dossier).catch(() => null);
  if (!noms) return bilan;

  for (const nom of noms) {
    if (PROTEGES.some((motif) => motif.test(nom))) continue;
    const chemin = path.join(dossier, nom);
    const mesure = await mesurer(chemin).catch(() => null);
    if (!mesure || mesure.plusRecentMs > limite) continue;
    const contenu = await apercu(chemin).catch(() => []);
    try {
      await rm(chemin, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      bilan.ignores += 1;
      continue;
    }
    bilan.supprimes.push({
      nom,
      octets: mesure.octets,
      modifie_le: new Date(mesure.plusRecentMs).toISOString(),
      apercu: contenu,
    });
    bilan.octets_liberes += mesure.octets;
  }
  return bilan;
}

/** « 3,2 Go », « 12 Go » — français, une décimale au plus. */
export function enGo(octets: number): string {
  const go = Math.round((octets / GO) * 10) / 10;
  return `${go.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Go`;
}

function detailNettoyage(bilan: BilanNettoyage): string {
  const lignes = [...bilan.supprimes]
    .sort((a, b) => b.octets - a.octets)
    .slice(0, NOMBRE_DETAIL)
    .map((s) => `${enGo(s.octets).padStart(8)}  ${s.modifie_le.slice(0, 10)}  ${s.nom}`
      + (s.apercu.length ? `  [${s.apercu.join(', ')}]` : ''));
  return [
    `Nettoyage de ${bilan.dossier} : ${bilan.supprimes.length} élément(s), ${enGo(bilan.octets_liberes)} libérés, ${bilan.ignores} en cours d'utilisation.`,
    'Les plus gros :',
    ...lignes,
  ].join('\n');
}

/** Même signature que `enregistrerIncident` (sante/incidents.ts). */
export type Signaler = (
  origine: string,
  erreur: unknown,
  contexte: Record<string, unknown>,
  messageFr?: string,
) => Promise<unknown>;

export interface DependancesDisque {
  signaler: Signaler;
  /** Nettoyer %TEMP% (sur les postes Windows seulement, voir `demarrerSurveillanceDisque`). */
  nettoyer: boolean;
  dossier?: string;
  mesurerLibre?: (chemin: string) => Promise<number | null>;
  nettoyage?: (options: OptionsNettoyage) => Promise<BilanNettoyage>;
}

async function octetsLibres(chemin: string): Promise<number | null> {
  try {
    const s = await statfs(chemin);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

export async function verifierDisque(d: DependancesDisque): Promise<void> {
  const dossier = d.dossier ?? tmpdir();

  if (d.nettoyer) {
    const bilan = await (d.nettoyage ?? nettoyerTemp)({ dossier });
    if (bilan.octets_liberes >= SEUIL_SIGNALEMENT_NETTOYAGE_OCTETS) {
      await d.signaler(
        'DISQUE',
        new Error(detailNettoyage(bilan)),
        { operation: 'nettoyage des fichiers temporaires', octets_liberes: bilan.octets_liberes },
        `Le POS a supprimé ${enGo(bilan.octets_liberes)} de fichiers temporaires laissés par un autre programme. `
          + 'Rien à faire tout de suite ; si ce message revient chaque semaine, prévenez l’administrateur.',
      );
    }
  }

  const libre = await (d.mesurerLibre ?? octetsLibres)(dossier);
  if (libre !== null && libre < SEUIL_ALERTE_DISQUE_OCTETS) {
    await d.signaler(
      'DISQUE',
      new Error(`Espace libre : ${libre} octets sur le volume de ${dossier}`),
      { operation: 'surveillance du disque', octets_libres: libre },
      `Il ne reste que ${enGo(libre)} sur le disque du POS. Sous 1 Go, la caisse peut s’arrêter : prévenez l’administrateur.`,
    );
  }
}

/**
 * Lance la vérification au démarrage (après une minute, pour ne pas ralentir
 * l'ouverture de la caisse) puis chaque jour. Le nettoyage ne tourne que sous
 * Windows — un poste de développement Mac garde son dossier temporaire — et se
 * coupe avec NETTOYAGE_TEMP=0.
 */
export function demarrerSurveillanceDisque(
  signaler: Signaler,
  journal: { warn: (obj: object, msg: string) => void },
): void {
  const nettoyer = process.platform === 'win32' && process.env.NETTOYAGE_TEMP !== '0';
  const lancer = () => {
    verifierDisque({ signaler, nettoyer }).catch((e) => {
      journal.warn({ e: String(e) }, 'Surveillance du disque échouée');
    });
  };
  setTimeout(lancer, 60_000).unref();
  setInterval(lancer, INTERVALLE_VERIFICATION_DISQUE_MS).unref();
}
