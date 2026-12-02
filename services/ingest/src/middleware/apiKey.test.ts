import { describe, expect, it } from 'vitest';
import { originForKey, safeEqual } from './apiKey.js';

describe('safeEqual', () => {
  it('matches equal strings and rejects different ones, whatever the length', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('', 'abc')).toBe(false);
  });
});

describe('originForKey', () => {
  const keys = { runtime: 'r'.repeat(32), watcher: 'w'.repeat(32) };
  it('maps each key to its origin and anything else to null', () => {
    expect(originForKey(keys.runtime, keys)).toBe('runtime');
    expect(originForKey(keys.watcher, keys)).toBe('k8s-watch');
    expect(originForKey('x'.repeat(32), keys)).toBeNull();
    expect(originForKey(undefined, keys)).toBeNull();
    expect(originForKey('', keys)).toBeNull();
  });
  it('accepts only the runtime key when no watcher key is configured', () => {
    expect(originForKey(keys.watcher, { runtime: keys.runtime })).toBeNull();
  });
});
