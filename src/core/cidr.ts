// Plages d'adresses IPv4 (notation CIDR), pour limiter la console admin au réseau local.
// Écrit à la main : pas de dépendance, pas d'expression régulière complexe.

export interface Cidr {
  readonly base: number; // adresse réseau, entier non signé 32 bits
  readonly mask: number; // masque, entier non signé 32 bits
  readonly text: string; // forme d'origine, pour les messages
}

/** Convertit "192.168.1.10" en entier. Retourne null si le format est invalide. */
export function parseIpv4(input: string): number | null {
  const parts = input.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    // Chiffres seulement, 1 à 3 caractères, sans zéro en tête ("01" refusé).
    if (!/^[0-9]{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value;
}

/** Analyse "192.168.1.0/24". Lève une erreur si le format est invalide. */
export function parseCidr(input: string): Cidr {
  const text = input.trim();
  const slash = text.indexOf('/');
  if (slash === -1) throw new Error(`Plage invalide (préfixe manquant) : "${text}"`);
  const ip = parseIpv4(text.slice(0, slash));
  const prefixText = text.slice(slash + 1);
  if (ip === null || !/^[0-9]{1,2}$/.test(prefixText)) {
    throw new Error(`Plage invalide : "${text}"`);
  }
  const prefix = Number(prefixText);
  if (prefix > 32) throw new Error(`Plage invalide (préfixe > 32) : "${text}"`);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  if ((ip & mask) >>> 0 !== ip) {
    throw new Error(`Plage invalide (l'adresse n'est pas une adresse réseau) : "${text}"`);
  }
  return { base: ip, mask, text };
}

/** Analyse une liste séparée par des virgules. Au moins une plage est exigée. */
export function parseCidrList(input: string): Cidr[] {
  const items = input
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (items.length === 0) throw new Error('Aucune plage réseau fournie');
  return items.map(parseCidr);
}

/** Vrai si l'adresse appartient à l'une des plages. Toute adresse non IPv4 est refusée. */
export function ipInCidrs(ip: string, cidrs: readonly Cidr[]): boolean {
  // Forme "::ffff:192.168.1.10" (IPv4 vue par une socket IPv6).
  const plain = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const value = parseIpv4(plain);
  if (value === null) return false;
  return cidrs.some((c) => (value & c.mask) >>> 0 === c.base);
}
