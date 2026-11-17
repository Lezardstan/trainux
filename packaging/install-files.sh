#!/bin/bash
# Copie les fichiers de Trainux à leur place, sous un dossier racine donné.
# Utilisé par le paquet RPM (étape %install) ; peut aussi servir à vérifier le contenu.
# Le projet doit déjà être construit : npm ci, npm run build, npm prune --omit=dev.
set -euo pipefail

DEST="${1:?Utilisation : install-files.sh <dossier-racine>}"
SRC="$(cd "$(dirname "$0")/.." && pwd)"

[ -f "$SRC/dist/src/web/main.js" ] || { echo "dist/ absent : lancer npm run build" >&2; exit 1; }
[ -d "$SRC/node_modules/fastify" ] || { echo "node_modules/ absent : lancer npm ci" >&2; exit 1; }
[ ! -d "$SRC/node_modules/typescript" ] || { echo "node_modules/ contient les outils de développement : lancer npm prune --omit=dev" >&2; exit 1; }

APP="$DEST/opt/trainux"
install -d -m 0755 "$APP/dist"
# Le code compilé, sans les tests.
cp -a "$SRC/dist/src" "$APP/dist/src"
for dir in node_modules views public locales migrations data examples; do
  cp -a "$SRC/$dir" "$APP/$dir"
done
install -m 0644 "$SRC/package.json" "$SRC/package-lock.json" "$APP/"
# Bibliothèque d'images (sharp) : seule la version Linux glibc x86_64 sert sur Rocky Linux.
# Les variantes musl (Alpine) et WebAssembly, installées par npm comme options, sont retirées.
rm -rf "$APP"/node_modules/@img/sharp-*musl* "$APP/node_modules/@img/sharp-wasm32"
# Dossiers vides laissés par le retrait des outils de développement.
find "$APP/node_modules" -type d -empty -delete
# Rien d'inscriptible par le service dans le code.
chmod -R u=rwX,go=rX "$APP"

install -D -m 0644 "$SRC/packaging/trainux-web.service" "$DEST/usr/lib/systemd/system/trainux-web.service"
install -D -m 0644 "$SRC/packaging/trainux-admin.service" "$DEST/usr/lib/systemd/system/trainux-admin.service"
install -D -m 0755 "$SRC/packaging/trainux-setup" "$DEST/usr/sbin/trainux-setup"
install -D -m 0640 "$SRC/packaging/trainux.env" "$DEST/etc/trainux/trainux.env"
install -d -m 0750 "$DEST/etc/trainux/tls"
install -d -m 0750 "$DEST/var/lib/trainux"
install -D -m 0644 "$SRC/packaging/INSTALL.md" "$DEST/usr/share/doc/trainux/INSTALL.md"
install -m 0644 "$SRC/README.md" "$DEST/usr/share/doc/trainux/README.md"
