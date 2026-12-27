// SSRF and outbound URL validation helpers

function parseIpv4Parts(hostname: string): number[] | null {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return null;
  const parts = hostname.split('.').map(Number);
  if (parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return null;
  return parts;
}

function isPrivateIpv4Parts(parts: number[]): boolean {
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

export function isPrivateOrLocalHostname(hostname: string): boolean {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;

  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === 'metadata.google.internal'
  ) {
    return true;
  }

  // IPv4 check
  const ipv4 = parseIpv4Parts(h);
  if (ipv4) {
    return isPrivateIpv4Parts(ipv4);
  }

  // IPv6 check
  if (h.includes(':')) {
    // Loopback, unspecified, unique-local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8), NAT64
    if (
      h === '::1' ||
      h === '::' ||
      /^0*:0*:0*:0*:0*:0*:0*:[01]$/.test(h) ||
      /^f[cd][0-9a-f]{2}:/i.test(h) ||
      /^fe[89ab][0-9a-f]:/i.test(h) ||
      /^ff[0-9a-f]{2}:/i.test(h) ||
      h.startsWith('64:ff9b:')
    ) {
      return true;
    }

    // IPv4-mapped IPv6 (dotted or hex form normalized by WHATWG URL, e.g. ::ffff:7f00:1 or ::ffff:127.0.0.1)
    if (h.startsWith('::ffff:')) {
      const rest = h.slice(7);
      const mappedIpv4 = parseIpv4Parts(rest);
      if (mappedIpv4) {
        return isPrivateIpv4Parts(mappedIpv4);
      }
      const hexMatch = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
      if (hexMatch) {
        const hi = parseInt(hexMatch[1], 16);
        const lo = parseInt(hexMatch[2], 16);
        const parts = [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
        return isPrivateIpv4Parts(parts);
      }
      // Block unrecognized ::ffff: forms conservatively
      return true;
    }
  }

  return false;
}

export function isSafeExternalUrl(raw: string, { allowHttp = false }: { allowHttp?: boolean } = {}): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  try {
    const parsed = new URL(trimmed);
    const allowedProtocol = parsed.protocol === 'https:' || (allowHttp && parsed.protocol === 'http:');
    if (!allowedProtocol) return false;
    if (!parsed.hostname) return false;
    if (parsed.username || parsed.password) return false;
    return !isPrivateOrLocalHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export function isValidDiscordWebhookUrl(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    const allowedHosts = new Set([
      'discord.com',
      'discordapp.com',
      'canary.discord.com',
      'ptb.discord.com',
    ]);
    if (!allowedHosts.has(host)) return false;
    return /^\/api\/(?:v\d+\/)?webhooks\/\d+\/[A-Za-z0-9._-]+$/.test(parsed.pathname);
  } catch {
    return false;
  }
}
