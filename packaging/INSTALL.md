# Trainux — Installation sur Rocky Linux 10

Schéma retenu :

```
Internet ──https──> reverse proxy (192.168.1.250) ──http──> VM Trainux, port 3000 (site)
Réseau local ──https (certificat auto-signé)──────────────> VM Trainux, port 3001 (console admin)
```

- Le reverse proxy porte le nom de domaine `trainux.glld.zip` et le certificat HTTPS public.
- La console admin n'est jamais exposée par le reverse proxy : elle s'ouvre par l'adresse IP de la VM, depuis le réseau local.
- Il n'y a pas de nginx sur la VM.

Dans les exemples, la VM a l'adresse `192.168.1.50`. Remplacer par la vraie.

## 1. Construire le paquet

Sur la VM (les modules compilés doivent correspondre à sa version de Node) :

```
sudo dnf install nodejs npm rpm-build openssl
cd ~/trainux            # le clone du dépôt
packaging/build-rpm.sh
```

Le script copie le projet dans un dossier temporaire, installe les dépendances (`npm ci`), compile, lance les tests et `npm audit`, retire les outils de développement, puis crée le paquet dans `rpm/`. Le clone n'est pas modifié.

Si `npm ci` doit compiler un module (pas de binaire prêt pour cette machine) : `sudo dnf install gcc-c++ make python3`, puis relancer.

## 2. Installer et régler

```
sudo dnf install ./rpm/trainux-*.rpm      # le paquet le plus récent du dossier rpm/
sudo trainux-setup init 192.168.1.50 192.168.1.250
```

`trainux-setup init <ip-de-la-VM> <ip-du-reverse-proxy> [réseau-local]` fait quatre choses :

1. écrit les adresses dans `/etc/trainux/trainux.env` ;
2. crée le certificat auto-signé de la console (`/etc/trainux/tls/`, valable 10 ans) et affiche son empreinte ;
3. limite chaque service aux adresses prévues (filtrage systemd) ;
4. pose les règles firewalld : port 3000 ouvert au reverse proxy seulement, port 3001 au réseau local seulement. Si ces ports avaient été ouverts à tous pendant les essais, ils sont refermés.

Le réseau local vaut `192.168.1.0/24` par défaut. `trainux-setup show` affiche les réglages.

## 3. Premier démarrage

1. Déclarer le premier compte admin : `sudoedit /etc/trainux/trainux.env`, puis décommenter et remplir

   ```
   TRAINUX_ADMIN_USER=root1
   TRAINUX_ADMIN_PASSWORD=<16 caractères minimum : minuscule, majuscule, chiffre, caractère spécial>
   ```

2. Démarrer : `sudo systemctl enable --now trainux-admin trainux-web`
3. Ouvrir `https://192.168.1.50:3001`. Le navigateur signale un certificat non reconnu : c'est attendu (auto-signé). Vérifier que l'empreinte SHA-256 affichée par le navigateur est celle donnée par `sudo trainux-setup show`, puis accepter.
4. Se connecter : la console impose de changer le mot de passe.
5. Retirer les deux lignes `TRAINUX_ADMIN_USER` et `TRAINUX_ADMIN_PASSWORD` du fichier de configuration.

Reprendre les données des essais (facultatif), avant l'étape 2 :

```
sudo install -o trainux -g trainux -m 600 ~/trainux/dev.db /var/lib/trainux/trainux.db
```

## 4. Régler le reverse proxy

Sur `192.168.1.250`, pour `trainux.glld.zip` :

- relayer vers `http://192.168.1.50:3000` ;
- transmettre l'adresse du visiteur dans l'en-tête `X-Forwarded-For` (sinon tous les visiteurs partagent la même limite de débit) ;
- ne rien relayer vers le port 3001.

Exemple pour nginx :

```
location / {
    proxy_pass http://192.168.1.50:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_http_version 1.1;
}
```

`$remote_addr` (et non `$proxy_add_x_forwarded_for`) : le proxy n'ajoute alors que l'adresse qu'il voit lui-même, un visiteur ne peut pas en glisser une autre.

Le site refuse les formulaires qui n'arrivent pas par `https://trainux.glld.zip` (valeur de `TRAINUX_PUBLIC_ORIGIN`). Si le nom change, modifier cette ligne.

## 5. Vérifier

```
systemctl status trainux-web trainux-admin
journalctl -u trainux-admin -n 30          # au premier démarrage : « exercices de départ : 38 créé(s) », « exercices lot2.yaml : 37 créé(s) »
curl -s http://192.168.1.50:3000/healthz   # depuis la VM : {"status":"ok"}
curl -sk https://192.168.1.50:3001/healthz
sudo firewall-cmd --list-rich-rules
```

Puis, depuis un navigateur : `https://trainux.glld.zip` (site) et `https://192.168.1.50:3001` (console).

## 6. Vie courante

| Besoin | Commande |
|---|---|
| Mettre à jour | `git pull`, `packaging/build-rpm.sh`, puis `sudo dnf upgrade` avec le paquet indiqué à la fin du script (les services sont relancés, la base est mise à niveau au démarrage). Chaque construction reçoit un numéro plus récent (date et heure). Pour réinstaller un paquet de même numéro : `sudo dnf reinstall` |
| Changer un réglage | `sudoedit /etc/trainux/trainux.env`, puis `sudo systemctl restart trainux-web trainux-admin` |
| Changer d'adresse ou de réseau local | `sudo trainux-setup init <ip> <proxy> 192.168.0.0/24`, puis relancer les deux services |
| Refaire le certificat | `sudo trainux-setup cert <ip>`, puis `sudo systemctl restart trainux-admin` |
| Voir les journaux | `journalctl -u trainux-web -f` |
| Sauvegardes | automatiques, chaque jour, dans `/var/lib/trainux/backups` ; gestion dans la console |
| Désinstaller | `sudo dnf remove trainux` (la base, les sauvegardes et la configuration restent ; les supprimer à la main : `/var/lib/trainux`, `/etc/trainux`, `/etc/systemd/system/trainux-*.service.d`) |

Le fichier `/etc/trainux/trainux.env` n'est jamais écrasé par une mise à jour.

## 7. Ce qui protège l'installation

- **Réseau** : trois barrières pour chaque port. firewalld (adresse source), systemd (`IPAddressAllow`), puis l'application (réseau autorisé pour la console, adresse publique exigée pour les formulaires).
- **Services** : compte `trainux` sans shell ni mot de passe ; aucun droit root ; système en lecture seule (`ProtectSystem=strict`) ; écriture possible seulement dans `/var/lib/trainux` ; pas d'accès à `/home`, aux périphériques ni au noyau ; appels système filtrés ; mémoire plafonnée.
- **Fichiers** : le code (`/opt/trainux`) appartient à root, le service ne peut pas le modifier. La configuration et la clé du certificat ne sont lisibles que par root et le groupe `trainux`.
- **SELinux** : reste en mode « enforcing », rien n'est désactivé. Les services tournent dans le domaine générique des services (`unconfined_service_t`) : il n'y a pas de module SELinux propre à Trainux. Le cloisonnement vient de systemd (point précédent).
- **Console en HTTPS** : le mot de passe admin ne circule pas en clair, même sur le réseau local.

### Console en http simple (non recommandé)

Possible si l'avertissement du certificat gêne : dans `/etc/trainux/trainux.env`, retirer les lignes `TRAINUX_ADMIN_TLS_CERT` et `TRAINUX_ADMIN_TLS_KEY`, mettre `TRAINUX_ADMIN_ORIGINS=http://192.168.1.50:3001`, relancer `trainux-admin`. Les mots de passe et le cookie de session circulent alors en clair sur le réseau local ; le service l'écrit dans son journal à chaque démarrage.
