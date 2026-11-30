# Trainux — Installation sur Rocky Linux 10

Schéma visé :

```
Internet ──https──> reverse proxy ──http──> machine Trainux, port 3000 (site)
Réseau local ──https (certificat auto-signé)──> machine Trainux, port 3001 (console admin)
```

- Le reverse proxy porte le nom de domaine et le certificat HTTPS public.
- La console admin n'est jamais exposée par le reverse proxy : elle s'ouvre depuis le réseau local, par l'adresse ou le nom de la machine.
- Il n'y a pas de serveur web sur la machine Trainux.

**Rien n'est à déclarer** : ni nom de domaine, ni adresse IP. Les services écoutent sur toutes les adresses de la machine, le site se sait en https grâce au reverse proxy, et `trainux-setup` détecte les réseaux locaux. Seul le premier compte admin est à renseigner.

Dans les exemples : `<machine>` est l'adresse ou le nom de la machine Trainux sur le réseau local, `<proxy>` l'adresse du reverse proxy.

> **À retenir avant de commencer**
>
> 1. **Le reverse proxy doit transmettre les en-têtes `Host` et `X-Forwarded-Proto`** (en plus de `X-Forwarded-For`), voir l'étape 4. Sans `Host`, les formulaires du site sont refusés. Sans `X-Forwarded-Proto`, le site fonctionne mais ses cookies ne sont pas marqués `Secure` et l'en-tête HSTS n'est pas envoyé.
> 2. **La console est aussi accessible depuis la machine elle-même** (127.0.0.1). On peut donc l'ouvrir de n'importe où par un tunnel SSH, sans ouvrir le port 3001 : `ssh -L 3001:127.0.0.1:3001 utilisateur@<machine>`, puis `https://127.0.0.1:3001`. Tout compte capable de se connecter à la machine peut donc atteindre la page de connexion de la console : protéger l'accès SSH en conséquence.
> 3. **Mise à jour d'une installation antérieure à la 0.3.1** : les anciens réglages (`TRAINUX_BIND_HOST`, `TRAINUX_PUBLIC_ORIGIN`, `TRAINUX_ADMIN_ORIGINS`, `TRAINUX_TRUSTED_PROXIES`, `TRAINUX_ADMIN_ALLOWED_CIDRS`) restent acceptés : rien n'est à changer pour que le site continue de fonctionner. Pour passer aux valeurs automatiques, voir l'étape 6.

## 1. Construire le paquet

Sur la machine (les modules compilés doivent correspondre à sa version de Node) :

```
sudo dnf install nodejs npm rpm-build openssl
git clone https://github.com/Lezardstan/trainux.git
cd trainux
packaging/build-rpm.sh
```

Le script copie le projet dans un dossier temporaire, installe les dépendances (`npm ci`), compile, lance les tests et `npm audit`, retire les outils de développement, puis crée le paquet dans `rpm/`. Le clone n'est pas modifié.

Si `npm ci` doit compiler un module (pas de binaire prêt pour cette machine) : `sudo dnf install gcc-c++ make python3`, puis relancer.

## 2. Installer et ouvrir le réseau

```
sudo dnf install ./rpm/trainux-*.rpm      # crée aussi le certificat auto-signé de la console
sudo trainux-setup init --proxy <proxy>   # recommandé ; « sudo trainux-setup init » seul convient aussi
```

`trainux-setup init` :

1. détecte les réseaux locaux privés de la machine (les ponts de conteneurs et de machines virtuelles sont écartés) ;
2. crée le certificat de la console s'il manque, pour le nom et les adresses de la machine, et affiche son empreinte ;
3. limite chaque service aux adresses prévues (filtrage systemd) ;
4. pose les règles firewalld : port 3000 ouvert au reverse proxy (ou, sans `--proxy`, aux réseaux locaux), port 3001 aux réseaux locaux. Si ces ports avaient été ouverts à tous pendant les essais, ils sont refermés.

Options :

- `--proxy <ip>` : le site n'accepte plus que le reverse proxy, et lui seul est cru pour les en-têtes `X-Forwarded-*`. Sans cette option, les proxies des réseaux privés sont crus.
- `--lan <réseau>[,<réseau>]` : réseaux autorisés, à la place de ceux détectés (ex. `--lan 10.0.0.0/24`). Nécessaire si aucun réseau privé n'est détecté.

`trainux-setup show` affiche les réglages, les réseaux détectés et l'empreinte du certificat.

## 3. Premier démarrage

1. Déclarer le premier compte admin : `sudoedit /etc/trainux/trainux.env`, puis décommenter et remplir

   ```
   TRAINUX_ADMIN_USER=root1
   TRAINUX_ADMIN_PASSWORD=<16 caractères minimum : minuscule, majuscule, chiffre, caractère spécial>
   ```

2. Démarrer : `sudo systemctl enable --now trainux-admin trainux-web`
3. Ouvrir `https://<machine>:3001`. Le navigateur signale un certificat non reconnu : c'est attendu (auto-signé). Vérifier que l'empreinte SHA-256 affichée par le navigateur est celle donnée par `sudo trainux-setup show`, puis accepter.
4. Se connecter : la console impose de changer le mot de passe.
5. Retirer les deux lignes `TRAINUX_ADMIN_USER` et `TRAINUX_ADMIN_PASSWORD` du fichier de configuration.

Reprendre les données des essais (facultatif), avant l'étape 2 :

```
sudo install -o trainux -g trainux -m 600 ~/trainux/dev.db /var/lib/trainux/trainux.db
```

## 4. Régler le reverse proxy

Sur le reverse proxy, pour le nom de domaine du site :

- relayer vers `http://<machine>:3000` ;
- transmettre le nom demandé (`Host`), l'adresse du visiteur (`X-Forwarded-For`) et le protocole (`X-Forwarded-Proto`) ;
- ne rien relayer vers le port 3001.

Exemple pour nginx :

```
location / {
    proxy_pass http://<machine>:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_http_version 1.1;
}
```

**Ces trois en-têtes sont indispensables.** Pourquoi :

- `Host` : le site accepte les formulaires venant de l'adresse par laquelle la page a été ouverte. Sans lui, il croirait être à l'adresse du proxy et refuserait les formulaires.
- `X-Forwarded-Proto` : le site sait qu'il est vu en https, et pose alors des cookies `Secure` et l'en-tête HSTS. Sans lui, la connexion marche mais les cookies ne sont pas marqués `Secure`.
- `X-Forwarded-For` avec `$remote_addr` (et non `$proxy_add_x_forwarded_for`) : le proxy n'envoie que l'adresse qu'il voit lui-même, un visiteur ne peut pas en glisser une autre. Sans lui, tous les visiteurs partagent la même limite de débit.

Pour n'accepter qu'un seul nom de domaine (facultatif) : `TRAINUX_PUBLIC_ORIGIN=https://<nom>` dans `/etc/trainux/trainux.env`.

## 5. Vérifier

```
systemctl status trainux-web trainux-admin
journalctl -u trainux-admin -n 30          # au premier démarrage : questions, exercices et explications de départ chargés
curl -s http://127.0.0.1:3000/healthz      # {"status":"ok"}
curl -sk https://127.0.0.1:3001/healthz
sudo firewall-cmd --list-rich-rules
```

Puis, depuis un navigateur : le nom de domaine du site, et `https://<machine>:3001` pour la console.

## 6. Vie courante

| Besoin | Commande |
|---|---|
| Mettre à jour | `git pull`, `packaging/build-rpm.sh`, puis `sudo dnf upgrade` avec le paquet indiqué à la fin du script (les services sont relancés, la base est mise à niveau au démarrage). Chaque construction reçoit un numéro plus récent (date et heure). Pour réinstaller un paquet de même numéro : `sudo dnf reinstall`. Avant une mise à jour depuis une version antérieure à la 0.3.1, lire le paragraphe sous ce tableau. |
| Changer un réglage | `sudoedit /etc/trainux/trainux.env`, puis `sudo systemctl restart trainux-web trainux-admin` |
| Changer de réseau ou de reverse proxy | `sudo trainux-setup firewall [--proxy <ip>] [--lan <réseau>]`, puis relancer les deux services |
| Refaire le certificat (nouveau nom ou nouvelle adresse) | `sudo trainux-setup cert`, puis `sudo systemctl restart trainux-admin` |
| Voir les journaux | `journalctl -u trainux-web -f` |
| Sauvegardes | automatiques, chaque jour, dans `/var/lib/trainux/backups` ; gestion dans la console |
| Désinstaller | `sudo dnf remove trainux` (la base, les sauvegardes et la configuration restent ; les supprimer à la main : `/var/lib/trainux`, `/etc/trainux`, `/etc/systemd/system/trainux-*.service.d`) |

Le fichier `/etc/trainux/trainux.env` n'est jamais écrasé par une mise à jour.

**Mise à jour depuis une version antérieure à la 0.3.1.** Les anciennes installations avaient inscrit leurs adresses dans `/etc/trainux/trainux.env` ; ces réglages restent acceptés et le site continue de fonctionner sans rien changer. Pour passer aux valeurs automatiques :

1. vérifier d'abord que le reverse proxy transmet `Host` et `X-Forwarded-Proto` (étape 4). Tant que ce n'est pas le cas, garder la ligne `TRAINUX_PUBLIC_ORIGIN` : c'est elle qui indique au site qu'il est en https ;
2. mettre en commentaire les lignes `TRAINUX_BIND_HOST`, `TRAINUX_PUBLIC_ORIGIN`, `TRAINUX_ADMIN_ORIGINS` et `TRAINUX_TRUSTED_PROXIES` ;
3. relancer `sudo trainux-setup init --proxy <proxy>` (qui réécrit `TRAINUX_ADMIN_ALLOWED_CIDRS`), puis `sudo systemctl restart trainux-web trainux-admin`.

## 7. Ce qui protège l'installation

- **Réseau** : trois barrières pour chaque port. firewalld (adresse source), systemd (`IPAddressAllow`), puis l'application (réseaux autorisés pour la console, formulaires acceptés seulement depuis l'adresse du site lui-même).
- **En-têtes du proxy** : `X-Forwarded-For`, `-Proto` et `-Host` ne sont crus que s'ils viennent d'un proxy autorisé (`--proxy`, ou à défaut d'un réseau privé). Envoyés par un client d'Internet, ils sont ignorés.
- **Services** : compte `trainux` sans shell ni mot de passe ; aucun droit root ; système en lecture seule (`ProtectSystem=strict`) ; écriture possible seulement dans `/var/lib/trainux` ; pas d'accès à `/home`, aux périphériques ni au noyau ; appels système filtrés ; mémoire plafonnée.
- **Fichiers** : le code (`/opt/trainux`) appartient à root, le service ne peut pas le modifier. La configuration et la clé du certificat ne sont lisibles que par root et le groupe `trainux`.
- **SELinux** : reste en mode « enforcing », rien n'est désactivé. Les services tournent dans le domaine générique des services (`unconfined_service_t`) : il n'y a pas de module SELinux propre à Trainux. Le cloisonnement vient de systemd (point précédent).
- **Console en HTTPS** : le mot de passe admin ne circule pas en clair, même sur le réseau local.
- **Console depuis la machine elle-même** : 127.0.0.1 fait partie des adresses autorisées (accès par tunnel SSH). La console reste protégée par son mot de passe, le blocage après échecs et la limitation de débit ; pour l'interdire, fixer `TRAINUX_ADMIN_ALLOWED_CIDRS` sans `127.0.0.0/8` (par exemple au seul réseau local).

### Console en http simple (non recommandé)

Possible si l'avertissement du certificat gêne : dans `/etc/trainux/trainux.env`, mettre en commentaire les lignes `TRAINUX_ADMIN_TLS_CERT` et `TRAINUX_ADMIN_TLS_KEY`, puis relancer `trainux-admin`. Les mots de passe et le cookie de session circulent alors en clair sur le réseau local ; le service l'écrit dans son journal à chaque démarrage.
