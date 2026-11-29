import { describe, expect, it } from 'vitest';
import { actionsPossibles, apercuNotes, libelleEvenement, resumeDetail, taille, versionsEpinglables, type VersionMaj } from './maj';

const v = (numero: number, statut: VersionMaj['statut'], purge = false) =>
  ({ numero, statut, fichiers_purges_le: purge ? '2026-10-01T00:00:00Z' : null }) as VersionMaj;

describe('écran Mises à jour', () => {
  it('cycle de vie : actions proposées au propriétaire', () => {
    expect(actionsPossibles({ statut: 'BROUILLON' })).toEqual(['PILOTE', 'RETIRER']);
    expect(actionsPossibles({ statut: 'PILOTE' })).toEqual(['GENERALE', 'RETIRER']);
    expect(actionsPossibles({ statut: 'GENERALE' })).toEqual(['RETIRER']);
    expect(actionsPossibles({ statut: 'RETIREE' })).toEqual([]);
  });

  it('épinglage : seulement pilote ou générale, fichiers encore là', () => {
    expect(versionsEpinglables([v(1, 'BROUILLON'), v(2, 'PILOTE'), v(3, 'GENERALE'), v(4, 'RETIREE'), v(5, 'GENERALE', true)]).map((x) => x.numero))
      .toEqual([2, 3]);
  });

  it('libellés des événements du contrat', () => {
    expect(libelleEvenement('INSTALLE')).toEqual({ texte: 'Installée', grave: false });
    expect(libelleEvenement('ECHEC_RETOUR_ARRIERE').grave).toBe(true);
    expect(libelleEvenement('NOUVEAU').texte).toBe('NOUVEAU');
  });

  it('résumé du détail et tailles', () => {
    expect(resumeDetail({ etape: 'MIGRATIONS', cause: 'Migration 0044 en échec' })).toBe('Migration 0044 en échec');
    expect(resumeDetail({ duree_s: 120 })).toBeNull();
    expect(taille(3 * 1024 * 1024 + 400 * 1024)).toBe('3,4 Mo');
    expect(taille(2048)).toBe('2 Ko');
    expect(taille(null)).toBe('—');
  });
});

describe('notes de version dans le tableau', () => {
  it('une note courte s’affiche telle quelle, sans bouton', () => {
    expect(apercuNotes('Correctif pnpm.')).toEqual({ apercu: 'Correctif pnpm.', complet: 'Correctif pnpm.', repliable: false });
  });

  it('une note de plusieurs lignes est repliée sur sa première ligne', () => {
    const r = apercuNotes('Garde-fou disque\n- nettoyage de Temp\n- alerte au siège');
    expect(r.apercu).toBe('Garde-fou disque');
    expect(r.repliable).toBe(true);
    expect(r.complet).toContain('alerte au siège');
  });

  it('une seule ligne trop longue est coupée', () => {
    const r = apercuNotes('x'.repeat(200));
    expect(r.repliable).toBe(true);
    expect(r.apercu.length).toBeLessThanOrEqual(81);
    expect(r.apercu.endsWith('…')).toBe(true);
  });

  it('une note vide affiche un tiret', () => {
    expect(apercuNotes('   ')).toEqual({ apercu: '—', complet: '—', repliable: false });
  });
});
