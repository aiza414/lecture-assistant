import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export class SSRFError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SSRFError";
  }
}

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
]);

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map(Number);
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function inCidr4(ip: string, base: string, maskBits: number): boolean {
  const ipInt = ipv4ToInt(ip);
  const baseInt = ipv4ToInt(base);
  const mask = maskBits === 0 ? 0 : (0xffffffff << (32 - maskBits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

/**
 * Return true if an IPv4 or IPv6 address belongs to loopback, private, link-local,
 * CGNAT, multicast, or unspecified space.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().split("%")[0];
  const version = net.isIP(ip);
  if (version === 4) {
    return (
      inCidr4(ip, "0.0.0.0", 8) ||
      inCidr4(ip, "10.0.0.0", 8) ||
      inCidr4(ip, "100.64.0.0", 10) || // CGNAT
      inCidr4(ip, "127.0.0.0", 8) || // Loopback
      inCidr4(ip, "169.254.0.0", 16) || // Link-local / Cloud metadata
      inCidr4(ip, "172.16.0.0", 12) || // Private RFC1918
      inCidr4(ip, "192.0.0.0", 24) ||
      inCidr4(ip, "192.0.2.0", 24) ||
      inCidr4(ip, "192.168.0.0", 16) || // Private RFC1918
      inCidr4(ip, "198.18.0.0", 15) ||
      inCidr4(ip, "224.0.0.0", 4) || // Multicast
      inCidr4(ip, "240.0.0.0", 4) // Reserved
    );
  }

  if (version === 6) {
    if (ip === "::" || ip === "::1") return true;
    // IPv4-mapped IPv6 e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1
    if (ip.startsWith("::ffff:")) {
      const tail = ip.slice("::ffff:".length);
      if (net.isIP(tail) === 4) {
        return isPrivateOrReservedIp(tail);
      }
      const hexMatch = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
      if (hexMatch) {
        const hi = parseInt(hexMatch[1], 16);
        const lo = parseInt(hexMatch[2], 16);
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateOrReservedIp(ipv4);
      }
    }
    // Unique local fc00::/7 (fc.. or fd..)
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true;
    // Link-local fe80::/10 (fe80..febf)
    if (/^fe[89ab][0-9a-f]:/i.test(ip) || /^fe[89ab][0-9a-f]$/i.test(ip)) return true;
    // Multicast ff00::/8
    if (ip.startsWith("ff")) return true;
    return false;
  }

  return true;
}

const defaultLookup: DnsLookupFn = async (hostname: string) => {
  const results = await dns.lookup(hostname, { all: true });
  return results.map((r) => ({ address: r.address, family: r.family }));
};

/**
 * Validate URL protocol (http/https only), hostname, and resolved IP addresses (anti-SSRF).
 */
export async function validateSafeUrl(
  rawUrl: string,
  lookupFn: DnsLookupFn = defaultLookup
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new SSRFError(`Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SSRFError(`Blocked URL protocol '${parsed.protocol}'. Only http and https are allowed.`);
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname) {
    throw new SSRFError("URL hostname is empty.");
  }

  if (BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    throw new SSRFError(`Blocked private/local hostname '${hostname}'.`);
  }

  if (net.isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new SSRFError(`Blocked private/reserved IP address '${hostname}'.`);
    }
    return parsed;
  }

  let resolved: Array<{ address: string; family: number }>;
  try {
    resolved = await lookupFn(hostname);
  } catch (err) {
    throw new SSRFError(
      `DNS resolution failed for '${hostname}': ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!resolved || resolved.length === 0) {
    throw new SSRFError(`No DNS records found for '${hostname}'.`);
  }

  for (const rec of resolved) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new SSRFError(`Blocked URL '${hostname}' resolving to private/reserved IP '${rec.address}'.`);
    }
  }

  return parsed;
}

/**
 * Fetch a URL with SSRF protection, manual redirect validation on every hop, and timeout.
 */
export async function safeFetch(
  rawUrl: string,
  options?: {
    timeoutMs?: number;
    maxRedirects?: number;
    headers?: Record<string, string>;
    lookupFn?: DnsLookupFn;
    fetchFn?: typeof fetch;
  }
): Promise<{ finalUrl: string; response: Response }> {
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const maxRedirects = options?.maxRedirects ?? 5;
  const lookupFn = options?.lookupFn ?? defaultLookup;
  const fetchFn = options?.fetchFn ?? fetch;

  let currentUrl = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const validated = await validateSafeUrl(currentUrl, lookupFn);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let resp: Response;
    try {
      resp = await fetchFn(validated.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": "LectureAssistant/1.0 (+https://github.com/aiza414/lecture-assistant)",
          ...(options?.headers ?? {}),
        },
      });
    } finally {
      clearTimeout(timer);
    }

    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get("location");
      if (!location) {
        throw new SSRFError(`Redirect status ${resp.status} without Location header from ${validated.hostname}.`);
      }
      if (hop === maxRedirects) {
        throw new SSRFError(`Too many redirects (> ${maxRedirects}).`);
      }
      currentUrl = new URL(location, validated).toString();
      continue;
    }

    return { finalUrl: validated.toString(), response: resp };
  }

  throw new SSRFError(`Too many redirects (> ${maxRedirects}).`);
}

export async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number,
  timeoutMs = 120_000
): Promise<string> {
  const contentLen = Number(response.headers.get("content-length") ?? "0");
  if (contentLen > maxBytes) {
    throw new Error(`Response size (${contentLen} bytes) exceeds limit (${maxBytes} bytes).`);
  }
  const deadline = Date.now() + timeoutMs;
  const reader = response.body?.getReader();
  if (!reader) {
    const txt = await response.text();
    if (Buffer.byteLength(txt, "utf8") > maxBytes) {
      throw new Error(`Response text exceeds limit (${maxBytes} bytes).`);
    }
    return txt;
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      await reader.cancel().catch(() => {});
      throw new Error(`Download timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    const { done, value } = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Download timed out after ${Math.round(timeoutMs / 1000)}s.`)), remaining)
      ),
    ]);
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Response exceeded max allowed size (${maxBytes} bytes).`);
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf-8");
}

export async function streamResponseToFile(
  response: Response,
  destPath: string,
  maxBytes: number,
  timeoutMs = 120_000
): Promise<number> {
  const contentLen = Number(response.headers.get("content-length") ?? "0");
  if (contentLen > maxBytes) {
    throw new Error(`Download size (${contentLen} bytes) exceeds limit (${maxBytes} bytes).`);
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const ws = fs.createWriteStream(destPath);
  const deadline = Date.now() + timeoutMs;
  let total = 0;

  try {
    const reader = response.body?.getReader();
    if (!reader) {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw new Error(`Downloaded body (${buf.byteLength} bytes) exceeds limit (${maxBytes} bytes).`);
      }
      fs.writeFileSync(destPath, buf);
      return buf.byteLength;
    }

    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        await reader.cancel().catch(() => {});
        throw new Error(`Download timed out after ${Math.round(timeoutMs / 1000)}s.`);
      }
      const { done, value } = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Download timed out after ${Math.round(timeoutMs / 1000)}s.`)), remaining)
        ),
      ]);
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error(`Download exceeded max size limit (${maxBytes} bytes).`);
        }
        await new Promise<void>((resolve, reject) => {
          ws.write(Buffer.from(value), (err) => (err ? reject(err) : resolve()));
        });
      }
    }
  } catch (err) {
    ws.destroy();
    fs.rmSync(destPath, { force: true });
    throw err;
  }

  await new Promise<void>((resolve, reject) => {
    ws.end((err?: Error | null) => (err ? reject(err) : resolve()));
  });
  return total;
}
