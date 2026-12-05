import { expect, it } from 'vitest';
import { trustProxySetting } from './trust-proxy.js';

it('keeps peer-address semantics unless a deployment opts in', () => {
  expect(trustProxySetting(undefined)).toBeUndefined();
  expect(trustProxySetting('')).toBeUndefined();
  expect(trustProxySetting('  ')).toBeUndefined();
  expect(trustProxySetting('0')).toBeUndefined();
  expect(trustProxySetting('false')).toBeUndefined();
  expect(trustProxySetting(' , ')).toBeUndefined();
});

it('accepts the built-in trust scopes and explicit hop lists', () => {
  expect(trustProxySetting('true')).toBe(true);
  expect(trustProxySetting('loopback')).toBe('loopback');
  expect(trustProxySetting('linklocal')).toBe('linklocal');
  expect(trustProxySetting('uniquelocal')).toBe('uniquelocal');
  expect(trustProxySetting('10.0.0.0/8, 172.16.0.0/12')).toEqual(['10.0.0.0/8', '172.16.0.0/12']);
});
