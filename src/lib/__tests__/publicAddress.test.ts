import { describe, it, expect } from 'vitest';
import { isIPAddress, isPublicAddress } from '../publicAddress';

describe('isPublicAddress', () => {
  it.each([
    '8.8.8.8',
    '93.184.216.34',
    '172.32.0.1', // just past 172.16.0.0/12
    '2606:4700:4700::1111',
    '2001:4860:4860:0:0:0:0:8888',
  ])('should accept %s', (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    '0:0:0:0:0:0:0:1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'febf::1',
    'ff02::1',
    '2001:db8::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.0.0.1',
    '0:0:0:0:0:ffff:7f00:1', // the same, written out
    '64:ff9b::7f00:1',
    'not an address',
    '',
  ])('should refuse %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it('should accept a public IPv4 address written as IPv6', () => {
    expect(isPublicAddress('::ffff:8.8.8.8')).toBe(true);
  });
});

describe('isIPAddress', () => {
  it.each([
    '1.2.3.4',
    '::',
    '::1',
    'fe80::1',
    '::ffff:1.2.3.4',
    '1:2:3:4:5:6:7:8',
  ])('should recognise %s', (text) => {
    expect(isIPAddress(text)).toBe(true);
  });

  it.each([
    'example.com',
    'cafe.be',
    'abc',
    '1.2.3',
    '1.2.3.256',
    '01.2.3.4',
    '1:2:3:4:5:6:7:8:9',
    '1::2::3',
    ':1::',
    '1.2.3.4::',
    'fe80::1%eth0',
    '',
  ])('should not take %s for an address', (text) => {
    expect(isIPAddress(text)).toBe(false);
  });
});
