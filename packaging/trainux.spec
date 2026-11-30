# Paquet RPM de Trainux pour Rocky Linux 10.
# Se construit avec packaging/build-rpm.sh, qui prépare l'archive (code compilé et dépendances).

%global debug_package %{nil}
# Les dépendances Node sont embarquées telles quelles : pas de retouche ni d'analyse automatique.
%undefine __brp_mangle_shebangs
%global __os_install_post %{nil}
%define _build_id_links none
AutoReqProv: no

Name:           trainux
Version:        %{?trainux_version}%{!?trainux_version:0.1.0}
# Numéro de construction donné par build-rpm.sh (date et heure) : chaque paquet construit est
# plus récent que le précédent, ce qui permet « dnf upgrade » sans changer la version.
Release:        %{?trainux_release}%{!?trainux_release:1}%{?dist}
Summary:        Site d'entraînement Linux : quizz et terminal simulé
License:        Proprietary
URL:            https://github.com/Lezardstan/trainux
Source0:        %{name}-%{version}.tar.gz
ExclusiveArch:  x86_64 aarch64

# Node 22 ou plus récent (celui de Rocky Linux 10). Les modules compilés sont liés à la
# version majeure de Node utilisée pour construire le paquet : construire sur la machine cible.
Requires:       nodejs
Requires:       openssl
Requires:       systemd
Requires(pre):  shadow-utils
Recommends:     firewalld
%{?systemd_requires}
BuildRequires:  systemd-rpm-macros

%description
Trainux : quizz et exercices Linux dans un terminal simulé. Deux services :
trainux-web (site public, derrière un reverse proxy) et trainux-admin (console
d'administration, réservée au réseau local).

%prep
%setup -q

%build
# Rien : l'archive contient déjà le code compilé (voir build-rpm.sh).

%install
rm -rf %{buildroot}
bash packaging/install-files.sh %{buildroot}

%pre
# Compte de service sans mot de passe ni shell.
getent group trainux >/dev/null || groupadd -r trainux
getent passwd trainux >/dev/null || useradd -r -g trainux -d /var/lib/trainux -s /sbin/nologin -c "Trainux" trainux
exit 0

%post
%systemd_post trainux-web.service trainux-admin.service
# Étiquettes SELinux par défaut sur les fichiers installés.
if command -v restorecon >/dev/null 2>&1; then
  restorecon -R /opt/trainux /etc/trainux /var/lib/trainux >/dev/null 2>&1 || :
fi
# Certificat auto-signé de la console, pour le nom et les adresses de la machine, s'il manque.
/usr/sbin/trainux-setup cert --if-missing >/dev/null 2>&1 || :
if [ "$1" -eq 1 ]; then
  echo "Trainux installé. Étape suivante : trainux-setup init (pare-feu et filtrage réseau)"
  echo "Notice : /usr/share/doc/trainux/INSTALL.md"
fi

%preun
%systemd_preun trainux-web.service trainux-admin.service

%postun
# Mise à jour : les services en marche sont relancés avec le nouveau code.
%systemd_postun_with_restart trainux-web.service trainux-admin.service

%files
# Chemins écrits en clair : ce sont ceux de Rocky Linux, et ils ne dépendent d'aucune macro.
/opt/trainux
/usr/lib/systemd/system/trainux-web.service
/usr/lib/systemd/system/trainux-admin.service
%attr(0755,root,root) /usr/sbin/trainux-setup
%dir %attr(0750,root,trainux) /etc/trainux
%config(noreplace) %attr(0640,root,trainux) /etc/trainux/trainux.env
%dir %attr(0750,root,trainux) /etc/trainux/tls
%dir %attr(0750,trainux,trainux) /var/lib/trainux
%doc /usr/share/doc/trainux/INSTALL.md
%doc /usr/share/doc/trainux/README.md

%changelog
* Sat Nov 14 2026 Trainux <root@localhost> - 0.1.0-1
- Premier paquet : site, console, quizz, Test live.
