import { describe, it, expect } from 'vitest';
import { resolveInput } from '../src/main/address';

describe('resolveInput', () => {
  it('adds https to bare domains', () => expect(resolveInput('example.com')).toBe('https://example.com'));
  it('keeps URLs with scheme', () => expect(resolveInput('https://a.b/c')).toBe('https://a.b/c'));
  it('searches for phrases', () =>
    expect(resolveInput('hello world')).toBe('https://duckduckgo.com/?q=hello%20world'));
  it('uses http for localhost', () => expect(resolveInput('localhost:3000')).toBe('http://localhost:3000'));
  it('empty is about:blank', () => expect(resolveInput('  ')).toBe('about:blank'));
  it('treats IP addresses as hosts', () => {
    expect(resolveInput('192.168.1.1')).toBe('https://192.168.1.1');
    expect(resolveInput('192.168.1.1:8080')).toBe('https://192.168.1.1:8080');
  });
  it('uses http for bare localhost', () => expect(resolveInput('localhost')).toBe('http://localhost'));
  it('keeps an uppercase scheme untouched', () => expect(resolveInput('HTTPS://X.COM')).toBe('HTTPS://X.COM'));
});
