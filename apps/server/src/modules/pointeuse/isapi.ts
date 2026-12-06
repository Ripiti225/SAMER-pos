/**
 * Client ISAPI de la pointeuse Hikvision (DS-K1T320EFWX et famille MinMoe).
 *
 * L'appareil est sur le réseau local du restaurant : le serveur POS l'interroge
 * en HTTP, avec l'authentification « Digest » qu'impose Hikvision (fetch ne la
 * gère pas, d'où la petite implémentation ci-dessous, MD5 + qop=auth).
 *
 * Trois usages seulement :
 *   - identifier l'appareil (n° de série, fuseau) — sert aussi de test de connexion ;
 *   - lire les pointages depuis une date (AcsEvent, paginé) ;
 *   - créer / mettre à jour un employé dans l'appareil (le visage, lui,
 *     s'enrôle sur la pointeuse).
 */
import { createHash, randomBytes } from 'node:crypto';

export interface ConfigPointeuse {
  /** http://192.168.1.50 (sans chemin). */
  url: string;
  utilisateur: string;
  motDePasse: string;
}

export interface InfoAppareil {
  numero_serie: string;
  modele: string | null;
  nom: string | null;
}

/** Pointage brut, tel que renvoyé par l'appareil, déjà normalisé. */
export interface EvenementBrut {
  numero: number;
  employe_no: string;
  nom: string | null;
  /** null = l'appareil n'a pas dit Entrée ou Sortie (mode présence désactivé). */
  sens: 'ENTREE' | 'SORTIE' | null;
  pointe_le: Date;
}

const DELAI_MS = 10_000;

const md5 = (s: string) => createHash('md5').update(s).digest('hex');

function lireDefi(entete: string): Record<string, string> {
  const champs: Record<string, string> = {};
  for (const m of entete.replace(/^Digest\s+/i, '').matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) {
    champs[m[1]!.toLowerCase()] = m[2] ?? m[3] ?? '';
  }
  return champs;
}

function enteteDigest(cfg: ConfigPointeuse, methode: string, uri: string, defi: Record<string, string>): string {
  const ha1 = md5(`${cfg.utilisateur}:${defi.realm}:${cfg.motDePasse}`);
  const ha2 = md5(`${methode}:${uri}`);
  const cnonce = randomBytes(8).toString('hex');
  const nc = '00000001';
  const qop = defi.qop?.split(',').map((q) => q.trim()).includes('auth') ? 'auth' : null;
  const reponse = qop
    ? md5(`${ha1}:${defi.nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
    : md5(`${ha1}:${defi.nonce}:${ha2}`);
  const parts = [
    `username="${cfg.utilisateur}"`,
    `realm="${defi.realm}"`,
    `nonce="${defi.nonce}"`,
    `uri="${uri}"`,
    `response="${reponse}"`,
    'algorithm=MD5',
  ];
  if (qop) parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  if (defi.opaque) parts.push(`opaque="${defi.opaque}"`);
  return `Digest ${parts.join(', ')}`;
}

export class ErreurPointeuse extends Error {}

/**
 * Identifiant ou mot de passe refusé. À ne JAMAIS retenter tout seul : après
 * quelques refus, l'appareil bloque l'adresse IP du POS une demi-heure, et
 * refuse alors même le bon mot de passe — y compris depuis le navigateur du
 * poste. Une boucle qui retente garde la pointeuse bloquée indéfiniment
 * (vécu le 2026-10-28, même avec une pointeuse neuve).
 */
export class ErreurAuthPointeuse extends ErreurPointeuse {}

/** Ni l'appareil ni ses identifiants ne répondent : inutile d'insister. */
export const estErreurBloquante = (e: unknown): boolean =>
  e instanceof ErreurAuthPointeuse || (e instanceof ErreurPointeuse && /injoignable/.test(e.message));

/**
 * Message d'un refus d'identifiants. L'appareil dit dans sa réponse s'il a
 * bloqué ce poste (lockStatus / unlockTime, en secondes) ou combien d'essais
 * il reste avant de le faire (retryLoginTime) — en XML ou en JSON.
 */
export function messageRefus(corps: string): string {
  const champ = (nom: string) =>
    new RegExp(`<${nom}>\\s*([^<]*?)\\s*</${nom}>`).exec(corps)?.[1] ?? new RegExp(`"${nom}"\\s*:\\s*"?([^",}]*)`).exec(corps)?.[1];
  const deblocage = Number(champ('unlockTime'));
  if (champ('lockStatus') === 'lock') {
    const minutes = Number.isFinite(deblocage) && deblocage > 0 ? Math.ceil(deblocage / 60) : null;
    return 'La pointeuse a bloqué ce poste après trop de mots de passe refusés'
      + (minutes ? ` (encore ${minutes} min)` : '')
      + ' : même le bon mot de passe est refusé d’ici là. Pour débloquer tout de suite, débranchez la pointeuse 10 secondes.';
  }
  const essais = champ('retryLoginTime');
  return 'Mot de passe de la pointeuse refusé'
    + (essais !== undefined && /^\d+$/.test(essais) ? ` — encore ${essais} essai(s) avant qu’elle bloque ce poste` : '');
}

/**
 * Ce qui a échoué sur le réseau, en clair. « Injoignable » seul mélangeait une
 * pointeuse éteinte, un serveur web bloqué et une connexion coupée — alors que
 * le ping, lui, passait (2026-12-06).
 */
export function causeReseau(e: unknown): string {
  const err = e as { name?: string; message?: string; cause?: { code?: string; name?: string; message?: string } };
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return `aucune réponse en ${DELAI_MS / 1000} s`;
  }
  const code = err?.cause?.code ?? '';
  const texte = `${err?.cause?.message ?? ''} ${err?.message ?? ''}`;
  if (code === 'ECONNREFUSED') return 'elle refuse la connexion (port web fermé ou mauvaise adresse)';
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'EHOSTDOWN') return 'adresse introuvable sur le réseau';
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET' || /other side closed|socket/i.test(texte)) {
    return 'la pointeuse a coupé la connexion';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'adresse inconnue (vérifiez l’IP saisie)';
  return code ? `erreur réseau ${code}` : 'erreur réseau';
}

/** Requête authentifiée : un premier essai pour obtenir le défi, puis la vraie. */
async function requete(cfg: ConfigPointeuse, methode: string, uri: string, corps?: unknown): Promise<string> {
  const url = cfg.url.replace(/\/+$/, '') + uri;
  // FormData (photo) : fetch pose lui-même l'en-tête multipart et sa frontière.
  const multipart = corps instanceof FormData;
  const init = (auth?: string): RequestInit => ({
    method: methode,
    headers: {
      ...(corps !== undefined && !multipart ? { 'Content-Type': 'application/json' } : {}),
      ...(auth ? { Authorization: auth } : {}),
      // Une connexion NEUVE à chaque requête. Node garde sinon les connexions
      // ouvertes pour les réutiliser ; la pointeuse, qui en accepte peu, ferme
      // sans prévenir celles qui dorment, et la lecture suivante tombait sur
      // une connexion morte : « injoignable » alors que le ping passait.
      Connection: 'close',
    },
    body: multipart ? corps : corps !== undefined ? JSON.stringify(corps) : undefined,
    signal: AbortSignal.timeout(DELAI_MS),
  });

  const echanger = async (): Promise<Response> => {
    const premiere = await fetch(url, init());
    if (premiere.status !== 401) return premiere;
    const defi = premiere.headers.get('www-authenticate');
    await premiere.arrayBuffer().catch(() => undefined);
    if (!defi || !/digest/i.test(defi)) throw new ErreurPointeuse('La pointeuse refuse la connexion (authentification inconnue)');
    return fetch(url, init(enteteDigest(cfg, methode, uri, lireDefi(defi))));
  };

  let rep: Response;
  try {
    try {
      rep = await echanger();
    } catch (e) {
      // Connexion coupée ou refusée : un second essai tout de suite, avant de
      // déclarer la pointeuse injoignable. Pas après un délai dépassé (elle ne
      // répond pas : 10 s de plus n'y changeraient rien), ni après un refus
      // d'identifiants — celui-là n'est jamais retenté (voir ErreurAuthPointeuse).
      if (e instanceof ErreurPointeuse || causeReseau(e).startsWith('aucune réponse')) throw e;
      await new Promise((ok) => setTimeout(ok, 500));
      rep = await echanger();
    }
  } catch (e) {
    if (e instanceof ErreurPointeuse) throw e;
    throw new ErreurPointeuse(`Pointeuse injoignable à ${cfg.url} : ${causeReseau(e)}`);
  }

  const texte = await rep.text();
  if (rep.status === 401) throw new ErreurAuthPointeuse(messageRefus(texte));
  if (!rep.ok) {
    const sous = /"subStatusCode"\s*:\s*"([^"]+)"/.exec(texte)?.[1] ?? /<subStatusCode>([^<]+)/.exec(texte)?.[1];
    throw new ErreurPointeuse(`La pointeuse a répondu ${rep.status}${sous ? ` (${sous})` : ''}`);
  }
  return texte;
}

export async function lireInfoAppareil(cfg: ConfigPointeuse): Promise<InfoAppareil> {
  const xml = await requete(cfg, 'GET', '/ISAPI/System/deviceInfo');
  const champ = (nom: string) => new RegExp(`<${nom}>([^<]*)</${nom}>`).exec(xml)?.[1]?.trim() || null;
  const numero = champ('serialNumber');
  if (!numero) throw new ErreurPointeuse('Réponse inattendue : ce n’est pas une pointeuse Hikvision');
  return { numero_serie: numero, modele: champ('model'), nom: champ('deviceName') };
}

/** Sens d'un pointage : les touches de la pointeuse (attendanceStatus). */
export function sensDuStatut(statut: unknown): 'ENTREE' | 'SORTIE' | null {
  switch (statut) {
    case 'checkIn':
    case 'breakIn':
    case 'overtimeIn':
      return 'ENTREE';
    case 'checkOut':
    case 'breakOut':
    case 'overtimeOut':
      return 'SORTIE';
    default:
      return null;
  }
}

/**
 * Décalage de l'horloge de l'appareil sur UTC, en minutes (Chine = 480) — lu
 * sur son heure locale, `2026-10-29T16:04:09+08:00`. null si l'appareil ne le
 * dit pas. Abidjan est à UTC+0, mais une pointeuse sortie d'usine est souvent
 * à l'heure de Chine.
 */
export async function lireDecalageAppareil(cfg: ConfigPointeuse): Promise<number | null> {
  const xml = await requete(cfg, 'GET', '/ISAPI/System/time');
  const m = /<localTime>[^<]*([+-])(\d{2}):?(\d{2})\s*<\/localTime>/.exec(xml);
  if (!m) return /<localTime>[^<]*Z\s*<\/localTime>/.test(xml) ? 0 : null;
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

/**
 * Date au format attendu par l'appareil, dans SON heure locale : il compare la
 * fenêtre de recherche à son heure à lui sans tenir compte du décalage écrit.
 * Une pointeuse à l'heure de Chine interrogée en « +00:00 » ne rendait chaque
 * pointage que 8 h plus tard (Samer Maroc, 2026-10-29).
 */
function dateIsapi(d: Date, decalageMin: number): string {
  const local = new Date(d.getTime() + decalageMin * 60_000).toISOString().slice(0, 19);
  const abs = Math.abs(decalageMin);
  const hhmm = `${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  return `${local}${decalageMin < 0 ? '-' : '+'}${hhmm}`;
}

interface ReponseAcsEvent {
  AcsEvent?: {
    responseStatusStrg?: string;
    numOfMatches?: number;
    InfoList?: Array<{
      serialNo?: number;
      employeeNoString?: string;
      employeeNo?: number | string;
      name?: string;
      time?: string;
      attendanceStatus?: string;
    }>;
  };
}

/**
 * Pointages enregistrés depuis `depuis`. Seuls les événements qui portent un
 * n° d'employé sont gardés : un visage non reconnu ou une ouverture de porte
 * n'en ont pas.
 */
export async function lireEvenements(
  cfg: ConfigPointeuse,
  depuis: Date,
  jusqua = new Date(),
  decalageMin: number | null = 0,
): Promise<EvenementBrut[]> {
  const resultat: EvenementBrut[] = [];
  const searchID = randomBytes(8).toString('hex');
  let position = 0;
  // Garde-fou : 100 pages de 30 = 3 000 pointages par lecture.
  for (let page = 0; page < 100; page++) {
    const texte = await requete(cfg, 'POST', '/ISAPI/AccessControl/AcsEvent?format=json', {
      AcsEventCond: {
        searchID,
        searchResultPosition: position,
        maxResults: 30,
        major: 5, // événements de contrôle d'accès
        minor: 0, // tous
        startTime: dateIsapi(depuis, decalageMin ?? 0),
        endTime: dateIsapi(jusqua, decalageMin ?? 0),
      },
    });
    const rep = JSON.parse(texte) as ReponseAcsEvent;
    const liste = rep.AcsEvent?.InfoList ?? [];
    for (const ev of liste) {
      const employe = String(ev.employeeNoString ?? ev.employeeNo ?? '').trim();
      if (!employe || ev.serialNo === undefined || !ev.time) continue;
      const date = new Date(ev.time);
      if (Number.isNaN(date.getTime())) continue;
      resultat.push({
        numero: ev.serialNo,
        employe_no: employe,
        nom: ev.name?.trim() || null,
        sens: sensDuStatut(ev.attendanceStatus),
        pointe_le: date,
      });
    }
    position += rep.AcsEvent?.numOfMatches ?? liste.length;
    if (rep.AcsEvent?.responseStatusStrg !== 'MORE' || liste.length === 0) break;
  }
  return resultat.sort((a, b) => a.numero - b.numero);
}

/**
 * Crée l'employé dans la pointeuse, ou met à jour son nom s'il y est déjà.
 * Le nom est tronqué : l'appareil refuse au-delà de 32 octets.
 */
export async function enregistrerEmploye(cfg: ConfigPointeuse, employeNo: string, nom: string): Promise<void> {
  let court = nom.trim();
  while (Buffer.byteLength(court, 'utf8') > 32) court = court.slice(0, -1);
  const fiche = {
    UserInfo: {
      employeeNo: employeNo,
      name: court,
      userType: 'normal',
      Valid: { enable: true, beginTime: '2026-01-01T00:00:00', endTime: '2037-12-31T23:59:59', timeType: 'local' },
      doorRight: '1',
      RightPlan: [{ doorNo: 1, planTemplateNo: '1' }],
    },
  };
  try {
    // SetUp = « ajoute ou modifie » (micrologiciels récents).
    await requete(cfg, 'PUT', '/ISAPI/AccessControl/UserInfo/SetUp?format=json', fiche);
  } catch (e) {
    // Mot de passe refusé : surtout ne pas l'essayer sur les autres adresses.
    if (!(e instanceof ErreurPointeuse) || estErreurBloquante(e)) throw e;
    try {
      await requete(cfg, 'POST', '/ISAPI/AccessControl/UserInfo/Record?format=json', fiche);
    } catch {
      await requete(cfg, 'PUT', '/ISAPI/AccessControl/UserInfo/Modify?format=json', fiche);
    }
  }
}

/** La pointeuse refuse les photos au-delà de 200 Ko, et n'accepte que le JPEG. */
export const TAILLE_MAX_PHOTO = 200 * 1024;

/**
 * Enregistre le visage d'un employé à partir d'une photo JPEG, à la place
 * d'un enrôlement devant l'appareil. La pointeuse peut la refuser (visage
 * flou, de profil, trop petit) : le message de l'appareil est remonté tel quel.
 */
export async function enregistrerVisage(cfg: ConfigPointeuse, employeNo: string, jpeg: Buffer): Promise<void> {
  const formulaire = () => {
    const f = new FormData();
    f.append('FaceDataRecord', JSON.stringify({ faceLibType: 'blackFD', FDID: '1', FPID: employeNo }));
    f.append('img', new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }), 'visage.jpg');
    return f;
  };
  try {
    // FDSetUp = « ajoute ou remplace » (micrologiciels récents).
    await requete(cfg, 'PUT', '/ISAPI/Intelligent/FDLib/FDSetUp?format=json', formulaire());
  } catch (e) {
    if (!(e instanceof ErreurPointeuse) || estErreurBloquante(e)) throw e;
    await requete(cfg, 'POST', '/ISAPI/Intelligent/FDLib/FaceDataRecord?format=json', formulaire());
  }
}
