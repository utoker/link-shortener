// Whether an IP address is on the public internet. Plain TypeScript with no
// Node.js modules, so the link form in the browser (CreateLinkFormSchema) and
// the server's link checker (linkTrace) judge addresses the same way.

// Private, loopback, link-local, carrier NAT, documentation, multicast and
// reserved ranges.
const PRIVATE_V4: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];
const PRIVATE_V6: [string, number][] = [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96], // NAT64: an IPv4 address in disguise
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
];

/** "10.1.2.3" → its 32 bits as a number, or null if it isn't an IPv4 address */
function parseIPv4(text: string): number | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    // decimal, 0 to 255, no leading zeros (like Node's net.isIP)
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255) return null;
    value = value * 256 + Number(part);
  }
  return value;
}

/** "fe80::1" → its eight 16-bit groups, or null if it isn't an IPv6 address */
function parseIPv6(text: string): number[] | null {
  if (!/^[0-9a-f:.]+$/i.test(text)) return null; // no zone ids ("%eth0")
  const gap = text.indexOf('::');
  if (gap !== -1 && text.indexOf('::', gap + 1) !== -1) return null;

  const split = (part: string) => (part ? part.split(':') : []);
  const head = gap === -1 ? split(text) : split(text.slice(0, gap));
  const tail = gap === -1 ? [] : split(text.slice(gap + 2));

  // Only the address's very last group may be an IPv4 address (::ffff:1.2.3.4).
  const toGroups = (parts: string[], mayEndInIPv4: boolean) => {
    const groups: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const v4 =
        mayEndInIPv4 && i === parts.length - 1 ? parseIPv4(parts[i]) : null;
      if (v4 !== null) groups.push(Math.floor(v4 / 65536), v4 % 65536);
      else if (/^[0-9a-f]{1,4}$/i.test(parts[i]))
        groups.push(parseInt(parts[i], 16));
      else return null;
    }
    return groups;
  };
  const first = toGroups(head, gap === -1);
  const last = toGroups(tail, true);
  if (!first || !last) return null;

  if (gap === -1) return first.length === 8 ? first : null;
  const zeros = 8 - first.length - last.length; // what "::" stands for
  if (zeros < 1) return null;
  return [...first, ...Array<number>(zeros).fill(0), ...last];
}

function inV4Range(address: number, [network, prefix]: [string, number]) {
  const size = Math.pow(2, 32 - prefix);
  return Math.floor(address / size) === Math.floor(parseIPv4(network)! / size);
}

function inV6Range(groups: number[], [network, prefix]: [string, number]) {
  const base = parseIPv6(network)!;
  for (let i = 0, bits = prefix; bits > 0; i++, bits -= 16) {
    const size = Math.pow(2, 16 - Math.min(bits, 16));
    if (Math.floor(groups[i] / size) !== Math.floor(base[i] / size)) {
      return false;
    }
  }
  return true;
}

/** True for an IPv4 or IPv6 address (written without brackets). */
export function isIPAddress(text: string): boolean {
  return parseIPv4(text) !== null || parseIPv6(text) !== null;
}

/** True for an IP address on the public internet. */
export function isPublicAddress(address: string): boolean {
  const v4 = parseIPv4(address);
  if (v4 !== null) return !PRIVATE_V4.some((range) => inV4Range(v4, range));

  const v6 = parseIPv6(address);
  if (v6 === null) return false;
  // "::ffff:127.0.0.1" (also written ::ffff:7f00:1) is the IPv4 address 127.0.0.1
  if (v6.slice(0, 5).every((group) => group === 0) && v6[5] === 0xffff) {
    const mapped = v6[6] * 65536 + v6[7];
    return !PRIVATE_V4.some((range) => inV4Range(mapped, range));
  }
  return !PRIVATE_V6.some((range) => inV6Range(v6, range));
}
