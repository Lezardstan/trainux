#!/bin/bash
# Construit le paquet RPM de Trainux. À lancer sur Rocky Linux 10, depuis le clone du dépôt :
#   packaging/build-rpm.sh              (avec les tests)
#   packaging/build-rpm.sh --skip-tests
# Le clone n'est pas modifié : tout se fait dans une copie temporaire.
set -euo pipefail

SKIP_TESTS=0
[ "${1:-}" = "--skip-tests" ] && SKIP_TESTS=1

SRC="$(cd "$(dirname "$0")/.." && pwd)"
for tool in node npm rpmbuild tar; do
  command -v "$tool" >/dev/null || { echo "Outil manquant : $tool (dnf install nodejs npm rpm-build)" >&2; exit 1; }
done
major="$(node -p 'process.versions.node.split(".")[0]')"
[ "$major" -ge 22 ] || { echo "Node 22 ou plus récent est nécessaire (trouvé : $(node --version))" >&2; exit 1; }

VERSION="$(node -p "require('$SRC/package.json').version")"
# Numéro de construction : date et heure, en UTC. Toujours croissant d'une construction à l'autre.
RELEASE="$(date -u +%Y%m%d%H%M)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
TREE="$WORK/trainux-$VERSION"
mkdir -p "$TREE"

echo "== Copie du projet (version $VERSION, construction $RELEASE)"
tar -C "$SRC" --exclude=./node_modules --exclude=./dist --exclude=./.git --exclude='./*.db*' --exclude=./backups -cf - . | tar -C "$TREE" -xf -

cd "$TREE"
echo "== Dépendances (npm ci : versions exactes de package-lock.json)"
npm ci --no-audit --no-fund
echo "== Compilation"
npm run build
if [ "$SKIP_TESTS" -eq 0 ]; then
  echo "== Tests"
  npm test
fi
echo "== Contrôle des vulnérabilités connues"
npm audit --omit=dev
echo "== Retrait des outils de développement"
npm prune --omit=dev --no-audit --no-fund

echo "== Paquet"
TOP="$WORK/rpmbuild"
mkdir -p "$TOP"/{BUILD,RPMS,SOURCES,SPECS,SRPMS}
tar -C "$WORK" -czf "$TOP/SOURCES/trainux-$VERSION.tar.gz" "trainux-$VERSION"
rpmbuild -bb "$TREE/packaging/trainux.spec" --define "_topdir $TOP" --define "trainux_version $VERSION" --define "trainux_release $RELEASE"

OUT="$SRC/rpm"
mkdir -p "$OUT"
find "$TOP/RPMS" -name '*.rpm' -exec cp -v {} "$OUT/" \;
echo "== Terminé : paquet dans $OUT/"
echo "   Première installation : sudo dnf install $OUT/trainux-$VERSION-$RELEASE.*.rpm"
echo "   Mise à jour           : sudo dnf upgrade $OUT/trainux-$VERSION-$RELEASE.*.rpm"
