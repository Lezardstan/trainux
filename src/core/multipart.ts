// Lecture d'un formulaire avec fichier (multipart/form-data), en mémoire.
// Volontairement minimal : champs texte et fichiers texte en UTF-8, rien n'est écrit sur
// le disque. Utilisé par la console admin (imports), et sur le site pour la seule photo de
// profil, après contrôle d'accès. Un fichier binaire n'est accepté que pour les champs
// nommés dans `binaryFields`.

export interface UploadedFile {
  readonly filename: string;
  readonly content: string;
}

export interface BinaryFile {
  readonly filename: string;
  readonly data: Buffer;
}

export type MultipartBody = Record<string, string | UploadedFile | BinaryFile>;

export interface MultipartOptions {
  /** Champs de fichier gardés tels quels (octets), sans décodage en texte. */
  readonly binaryFields?: ReadonlySet<string>;
}

export class MultipartError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(`Formulaire : ${message}`);
    this.name = 'MultipartError';
  }
}

const MAX_PARTS = 20;
const MAX_HEADER_BYTES = 2048;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CRLF = Buffer.from('\r\n');
const HEADER_END = Buffer.from('\r\n\r\n');

function boundaryOf(contentType: string): string {
  const match = /;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = match?.[1] ?? match?.[2] ?? '';
  // Caractères autorisés par la RFC 2046, 70 au plus.
  if (!/^[0-9A-Za-z'()+_,\-./:=?]{1,70}$/.test(boundary)) {
    throw new MultipartError('délimiteur absent ou invalide');
  }
  return boundary;
}

/** Garde le nom seul, sans chemin ni caractère spécial. Sert à l'affichage uniquement. */
function cleanFilename(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  return base.replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 100);
}

export function parseMultipart(body: Buffer, contentType: string, options: MultipartOptions = {}): MultipartBody {
  const delimiter = Buffer.from(`--${boundaryOf(contentType)}`);
  const result = Object.create(null) as MultipartBody;
  const utf8 = new TextDecoder('utf-8', { fatal: true });

  if (!body.subarray(0, delimiter.length).equals(delimiter)) {
    throw new MultipartError('début invalide');
  }
  let position = delimiter.length;

  for (let parts = 0; ; parts++) {
    // Après un délimiteur : "--" marque la fin, sinon un retour à la ligne puis une partie.
    if (body.subarray(position, position + 2).toString('latin1') === '--') return result;
    if (!body.subarray(position, position + 2).equals(CRLF)) {
      throw new MultipartError('structure invalide');
    }
    if (parts >= MAX_PARTS) throw new MultipartError('trop de champs');
    position += 2;

    const headerEnd = body.indexOf(HEADER_END, position);
    if (headerEnd === -1 || headerEnd - position > MAX_HEADER_BYTES) {
      throw new MultipartError('en-tête de champ invalide');
    }
    const headers = body.subarray(position, headerEnd).toString('utf8');
    const disposition = headers
      .split('\r\n')
      .find((line) => /^content-disposition:\s*form-data\s*;/i.test(line));
    const name = disposition === undefined ? undefined : /;\s*name="([^"]*)"/i.exec(disposition)?.[1];
    if (name === undefined || name.length === 0 || name.length > 100 || FORBIDDEN_KEYS.has(name)) {
      throw new MultipartError('nom de champ refusé');
    }
    if (name in result) throw new MultipartError('champ en double');
    const filename = /;\s*filename="([^"]*)"/i.exec(disposition as string)?.[1];

    const contentStart = headerEnd + HEADER_END.length;
    const next = body.indexOf(Buffer.concat([CRLF, delimiter]), contentStart);
    if (next === -1) throw new MultipartError('fin de champ introuvable');

    if (filename !== undefined && options.binaryFields?.has(name) === true) {
      result[name] = { filename: cleanFilename(filename), data: Buffer.from(body.subarray(contentStart, next)) };
      position = next + CRLF.length + delimiter.length;
      continue;
    }
    let text: string;
    try {
      text = utf8.decode(body.subarray(contentStart, next));
    } catch {
      throw new MultipartError('le contenu doit être du texte en UTF-8');
    }
    result[name] = filename === undefined ? text : { filename: cleanFilename(filename), content: text };
    position = next + CRLF.length + delimiter.length;
  }
}
