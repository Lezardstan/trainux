// Photos de profil (« ~/.face »).
//
// Une image envoyée par un joueur n'est jamais gardée telle quelle :
//  1. taille limitée (1 Mio) et signature vérifiée : PNG ou JPEG seulement, avant tout décodage ;
//  2. décodée par sharp (libvips) avec une limite de pixels, une seule image (pas d'animation) ;
//  3. recadrée en 128 × 128 et réencodée en WebP : les données jointes (position GPS, appareil,
//     commentaires, profils) disparaissent, tout comme un éventuel contenu caché dans le fichier.
// Le résultat (quelques Kio) est rangé en base, dans user_avatars, et servi seulement comme image.

import sharp from 'sharp';
import type { Db } from './db.js';

export const AVATAR_MAX_BYTES = 1024 * 1024;
export const AVATAR_SIZE = 128;
/** Au-delà, l'image est refusée sans être décodée entièrement (5000 × 5000). */
const MAX_PIXELS = 25_000_000;

// Une image à la fois, sans cache : la mémoire du service reste bornée.
sharp.cache(false);
sharp.concurrency(1);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);

export type AvatarResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

function signature(data: Buffer): 'png' | 'jpeg' | null {
  if (data.length >= PNG.length && data.subarray(0, PNG.length).equals(PNG)) return 'png';
  if (data.length >= JPEG.length && data.subarray(0, JPEG.length).equals(JPEG)) return 'jpeg';
  return null;
}

/**
 * Contrôle et réencode une image envoyée. Les erreurs sont des clés de traduction.
 * Ne touche pas à la base : voir saveAvatar.
 */
export async function processAvatar(data: Buffer): Promise<{ ok: true; image: Buffer } | { ok: false; error: string }> {
  if (data.length === 0) return { ok: false, error: 'avatar.error.empty' };
  if (data.length > AVATAR_MAX_BYTES) return { ok: false, error: 'avatar.error.size' };
  const kind = signature(data);
  if (kind === null) return { ok: false, error: 'avatar.error.type' };
  try {
    const input = sharp(data, { limitInputPixels: MAX_PIXELS, failOn: 'error', pages: 1, animated: false });
    const meta = await input.metadata();
    // Le décodeur doit confirmer le type annoncé par la signature.
    if (meta.format !== kind) return { ok: false, error: 'avatar.error.type' };
    const image = await input
      .rotate() // suit l'orientation de l'appareil photo, puis l'information est retirée
      .resize(AVATAR_SIZE, AVATAR_SIZE, { fit: 'cover', position: 'attention' })
      .webp({ quality: 82 })
      .toBuffer();
    return { ok: true, image };
  } catch {
    return { ok: false, error: 'avatar.error.invalid' };
  }
}

export async function saveAvatar(db: Db, userId: number, data: Buffer, now = Date.now()): Promise<AvatarResult> {
  const result = await processAvatar(data);
  if (!result.ok) return result;
  db.prepare(
    `INSERT INTO user_avatars (user_id, image, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET image = excluded.image, updated_at = excluded.updated_at`,
  ).run(userId, result.image, now);
  return { ok: true };
}

export function deleteAvatar(db: Db, userId: number): boolean {
  return db.prepare('DELETE FROM user_avatars WHERE user_id = ?').run(userId).changes > 0;
}

/** Date de la photo (sert de version dans l'adresse de l'image), ou null. */
export function avatarVersion(db: Db, userId: number): number | null {
  const row = db.prepare('SELECT updated_at FROM user_avatars WHERE user_id = ?').get(userId) as
    | { updated_at: number }
    | undefined;
  return row?.updated_at ?? null;
}

export function getAvatar(db: Db, userId: number): Buffer | null {
  const row = db.prepare('SELECT image FROM user_avatars WHERE user_id = ?').get(userId) as { image: Buffer } | undefined;
  return row?.image ?? null;
}
