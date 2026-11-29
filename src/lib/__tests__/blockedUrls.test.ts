import { describe, it, expect } from 'vitest';
import { isOwnUrl, isShortenerUrl } from '../blockedUrls';
import { CreateLinkFormSchema } from '../schemas/CreateLinkFormSchema';

describe('isOwnUrl', () => {
  it('should match reqq.cc, its subdomains and this project on Vercel', () => {
    for (const url of [
      'https://reqq.cc/abc123',
      'https://www.reqq.cc/abc123',
      'http://REQQ.CC./abc123',
      'https://link-shortener-one-delta.vercel.app/abc123',
      'https://link-shortener-b27r1m1sx-utokers-projects.vercel.app/x',
    ]) {
      expect(isOwnUrl(url)).toBe(true);
    }
  });

  it('should not match lookalike hosts', () => {
    for (const url of [
      'https://notreqq.cc/x',
      'https://reqq.cc.example.com/x',
      'https://other-project.vercel.app/x',
      'https://example.com/?next=https://reqq.cc/x',
    ]) {
      expect(isOwnUrl(url)).toBe(false);
    }
  });
});

describe('isShortenerUrl', () => {
  it('should match shorteners and their subdomains', () => {
    for (const url of [
      'https://bit.ly/abc',
      'https://BIT.LY/abc',
      'https://bit.ly./abc',
      'https://www.tinyurl.com/abc',
      'https://t.co/abc',
      'https://leftl.ink/s/abc',
      'https://example.com@bit.ly/abc',
    ]) {
      expect(isShortenerUrl(url)).toBe(true);
    }
  });

  it('should allow other hosts, including first-party short domains', () => {
    for (const url of [
      'https://youtu.be/abc',
      'https://amzn.to/abc',
      'https://notbit.ly/abc',
      'https://bit.ly.example.com/abc',
      'https://example.com/?u=https://bit.ly/abc',
      'not a url',
    ]) {
      expect(isShortenerUrl(url)).toBe(false);
    }
  });
});

describe('CreateLinkFormSchema url', () => {
  const url = CreateLinkFormSchema.shape.url;

  it('should explain why a reqq.cc link is refused', () => {
    const result = url.safeParse('https://reqq.cc/abc123');
    expect(result.error?.issues[0].message).toBe(
      'That is already a reqq.cc link.',
    );
  });

  it('should explain why a shortener link is refused', () => {
    const result = url.safeParse('https://bit.ly/abc');
    expect(result.error?.issues[0].message).toBe(
      'Links to other URL shorteners are not allowed. Use the full destination link.',
    );
  });

  it('should accept ordinary links', () => {
    expect(url.safeParse('https://example.com/page').success).toBe(true);
    expect(url.safeParse('https://youtu.be/abc').success).toBe(true);
  });

  it('should refuse hosts with spaces however the browser encodes them', () => {
    // Node's URL parser throws on the space; Chrome's turns it into %20
    for (const input of [
      'https://exa mple.com',
      'https://exa%20mple.com',
      'https://exa"mple.com',
    ]) {
      expect(url.safeParse(input).error?.issues[0].message).toBe(
        'Please enter a valid URL (e.g., https://example.com)',
      );
    }
  });

  it('should refuse hosts without a dot or with empty parts', () => {
    // a word typed on its own becomes https://<word>, which leads nowhere
    for (const input of [
      'https://hello',
      'https://Cbnd/x',
      'https://localhost:3000/',
      'https://example..com',
      'https://.example.com',
    ]) {
      expect(url.safeParse(input).error?.issues[0].message).toBe(
        'Please enter a valid URL (e.g., https://example.com)',
      );
    }
  });

  it('should accept international, IPv6 and underscore hosts', () => {
    for (const input of [
      'https://münchen.de/',
      'https://[2606:4700:4700::1111]/',
      'https://93.184.216.34/',
      'https://my_site.example.com/',
      'https://example.com./x',
      'https://example.com/my page',
    ]) {
      expect(url.safeParse(input).success).toBe(true);
    }
  });

  it.each([
    'http://127.0.0.1/',
    'http://10.0.0.1/',
    'http://192.168.1.1/admin',
    'http://169.254.169.254/latest/meta-data/', // cloud metadata
    'http://[::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:192.168.0.1]/',
    'http://0x7f.1/', // 127.0.0.1 written in hex
    'http://127.0.0.1./',
    'http://app.localhost/',
  ])('should refuse the local or private address %s', (input) => {
    expect(url.safeParse(input).error?.issues[0].message).toBe(
      'Links to local or private network addresses are not allowed.',
    );
  });

  it('should allow names that merely contain "localhost"', () => {
    expect(url.safeParse('https://localhost.example.com/').success).toBe(true);
    expect(url.safeParse('https://mylocalhost.com/').success).toBe(true);
  });

  it('should refuse URLs longer than 2,048 characters', () => {
    const base = 'https://example.com/?q=';
    const at = (n: number) => base + 'a'.repeat(n - base.length);

    expect(url.safeParse(at(2048)).success).toBe(true);
    expect(url.safeParse(at(2049)).error?.issues[0].message).toBe(
      'Links can be up to 2,048 characters long.',
    );
  });

  it('should still report an invalid URL as invalid', () => {
    const result = url.safeParse('https://exa mple.com');
    expect(result.error?.issues.map((i) => i.message)).toEqual([
      'Please enter a valid URL (e.g., https://example.com)',
    ]);
  });
});
