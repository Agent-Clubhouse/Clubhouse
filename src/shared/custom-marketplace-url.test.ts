import { describe, expect, it } from 'vitest';
import { assertCustomMarketplaceUrl, customMarketplaceUrlError } from './custom-marketplace-url';

describe('custom marketplace URLs', () => {
  it.each([
    'https://example.com/registry.json',
    'HTTPS://EXAMPLE.COM/registry.json',
    'https://localhost:8443/registry.json',
    'http://localhost/registry.json',
    'http://localhost:8080/registry.json',
    'http://127.0.0.1:3000/registry.json',
    'http://[::1]:3000/registry.json',
  ])('accepts %s', (url) => {
    expect(customMarketplaceUrlError(url)).toBeNull();
    expect(() => assertCustomMarketplaceUrl(url)).not.toThrow();
  });

  it.each([
    'http://example.com/registry.json',
    'http://192.168.1.10/registry.json',
    'http://localhost.example.com/registry.json',
    'http://localhost@example.com/registry.json',
    'http://127.0.0.1.example.com/registry.json',
    'http://0.0.0.0/registry.json',
    'http://localhost./registry.json',
    'http://[::ffff:127.0.0.1]/registry.json',
    'file:///tmp/registry.json',
    'ftp://example.com/registry.json',
    'javascript:void(0)/registry.json',
    'data:application/json,{}',
    'ws://localhost/registry.json',
  ])('refuses %s', (url) => {
    expect(customMarketplaceUrlError(url)).toContain('must use https://');
    expect(() => assertCustomMarketplaceUrl(url)).toThrow('must use https://');
  });

  it.each(['', 'registry.json', 'example.com/registry.json', '//example.com/registry.json', 'https://'])('refuses %j, which is not a URL', (url) => {
    expect(customMarketplaceUrlError(url)).toContain('not a valid URL');
  });
});
