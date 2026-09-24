import { describe, expect, it } from 'vitest';
import { matchName, matchPerson, normalizeName } from '../../shared/nameMatch';

describe('normalizeName', () => {
  it('lowercases, strips accents and punctuation, collapses whitespace', () => {
    expect(normalizeName('Brayan Hernández Escobar')).toBe('brayan hernandez escobar');
    expect(normalizeName('  Jorge   Martin  ')).toBe('jorge martin');
  });
});

describe('matchPerson', () => {
  const candidates = [
    { index: 0, fullName: 'Abbey Litschke' },
    { index: 1, fullName: 'David Peralta Santoyo' },
    { index: 2, fullName: 'Divya Gupta' },
    { index: 3, fullName: 'Christian Luna Rodríguez' },
  ];

  it('matches an exact normalized full name', () => {
    expect(matchPerson('Abbey', 'Litschke', candidates)).toEqual({ index: 0, confidence: 'exact' });
  });

  it('matches via a known nickname when last-name tokens all appear', () => {
    expect(matchPerson('Divs', 'Gupta', candidates)).toEqual({ index: 2, confidence: 'token' });
  });

  it('matches a compound surname where the report drops a middle surname', () => {
    expect(matchPerson('Christian', 'Rodriguez', candidates)).toEqual({ index: 3, confidence: 'token' });
  });

  it('does not match a different person who happens to share a surname', () => {
    expect(matchPerson('Carmela', 'Peralta', candidates)).toBeNull();
  });

  it('returns null when nothing matches', () => {
    expect(matchPerson('Nobody', 'Unknown', candidates)).toBeNull();
  });
});

describe('matchName', () => {
  const candidates = [
    { index: 0, fullName: 'Maria Rivera' },
    { index: 1, fullName: 'Kevin Tan' },
    { index: 2, fullName: 'Divya Gupta' },
    { index: 3, fullName: 'Christian Luna Rodriguez' },
  ];

  it('matches an exact normalized full name', () => {
    expect(matchName('Maria Rivera', candidates)).toEqual({ index: 0, confidence: 'exact' });
  });

  it('matches despite accents, case, and extra whitespace (normalizeName handles it at tier 1)', () => {
    expect(matchName('  MARÍA   rivera ', candidates)).toEqual({ index: 0, confidence: 'exact' });
  });

  it('matches via the token/nickname fallback for a shortened first name', () => {
    expect(matchName('Divs Gupta', candidates)).toEqual({ index: 2, confidence: 'token' });
  });

  it('returns null for a single-word query (nothing to use as a last-name token)', () => {
    expect(matchName('Maria', candidates)).toBeNull();
  });

  it('returns null when nothing matches', () => {
    expect(matchName('Nobody Unknown', candidates)).toBeNull();
  });

  it('matches a compound surname where the manager text drops a middle surname', () => {
    expect(matchName('Christian Rodriguez', candidates)).toEqual({ index: 3, confidence: 'token' });
  });

  it('does not match when the query carries a middle token the roster name lacks', () => {
    expect(matchName('Maria Elena Rivera', candidates)).toBeNull();
  });
});
