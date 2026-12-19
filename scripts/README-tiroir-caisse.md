# Tiroir-caisse — pont local (Primax, Windows)

Quand on encaisse en espèces, l'appli demande au tiroir de s'ouvrir toute
seule. Le navigateur ne peut pas parler directement à l'imprimante USB :
c'est ce petit pont qui fait le lien. Il ne sert qu'au tiroir — sans lui,
l'appli marche normalement (les paiements ne sont jamais bloqués).

## Installation (une fois, sur le Primax)

1. **Copier le script** `cash-drawer-bridge.ps1` sur le Primax, par
   exemple dans `C:\CafeDugout\`.
2. **Le lancer** : clic droit sur le fichier > « Exécuter avec
   PowerShell ». Si Windows bloque l'exécution, lancez plutôt cette
   commande (Win+R > `powershell`, puis coller) :
   `powershell -ExecutionPolicy Bypass -File "C:\CafeDugout\cash-drawer-bridge.ps1"`
   Une fenêtre noire s'ouvre et dit « Pont tiroir-caisse prêt » avec le
   nom de l'imprimante. Laissez-la ouverte tant que la caisse tourne.
3. **Tester** : dans l'appli, onglet « Clôture », bouton « Tester le
   tiroir » — le tiroir doit s'ouvrir. Ou faites un vrai paiement en
   espèces : le tiroir s'ouvre après le paiement.

## Démarrage automatique (recommandé)

Pour ne pas avoir à le relancer chaque matin : Win+R, tapez
`shell:startup`, Entrée. Dans le dossier qui s'ouvre, créez un raccourci
vers `powershell.exe` avec comme cible :
`powershell.exe -WindowStyle Hidden -ExecutionPolicy Bypass -File "C:\CafeDugout\cash-drawer-bridge.ps1"`

## Si le tiroir ne s'ouvre pas

- **Le pont tourne-t-il ?** La fenêtre noire doit être ouverte et dire
  « Pont tiroir-caisse prêt ». Sinon, relancez l'étape 2.
- **Mauvais nom d'imprimante ?** Le script utilise l'imprimante par
  défaut. Si ce n'est pas l'imprimante ticket, ouvrez le script avec le
  Bloc-notes et mettez son nom exact dans `$PrinterName` en haut
  (le nom tel qu'il apparaît dans Paramètres > Imprimantes).
- **Le tiroir est-il branché dans l'imprimante ?** Le petit câble du
  tiroir doit aller dans la prise « cash drawer » de l'imprimante
  ticket, pas dans le Primax.
- **Tiroir sur la sortie 2 ?** Si le tiroir est branché sur la 2e
  sortie de l'imprimante, mettez `$DrawerPin = 1` en haut du script.
- **Erreur au lancement (« Impossible d'écouter ») ?** Lancez PowerShell
  en administrateur (clic droit > Exécuter en tant qu'administrateur),
  puis relancez la commande de l'étape 2.
- **Le bouton « Tester le tiroir » dit « injoignable » ?** Le pont ne
  tourne pas sur CE poste (le test ne marche que sur le Primax, là où
  le pont est installé — pas depuis un téléphone).
