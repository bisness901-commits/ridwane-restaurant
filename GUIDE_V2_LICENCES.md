# Ridwane Restaurant v2 — Guide licences à vie & BYOD

Plateforme commerciale : chaque restaurant a **son propre Supabase gratuit**
et **son propre déploiement Vercel gratuit**. Eod n'héberge aucune donnée
restaurant (ni menu, ni commandes, ni photos). Seul le serveur central des
licences appartient à Eod.

## 1. Côté Eod — serveur central des licences (à faire une seule fois)

1. Crée un projet Supabase (gratuit) dédié aux licences.
2. SQL Editor → colle `supabase/central_licences.sql` → Run.
   Tables créées : `licences`, `appareils_licence`, RPC `claim_device` /
   `release_device`.
3. Authentication → Users → Add user : crée le compte Super-Admin avec
   l'email indiqué dans `.env.local.example` (`NEXT_PUBLIC_SUPER_ADMIN_EMAIL`).
   Choisis un mot de passe fort, ne le mets nulle part dans le code.
4. Dans `.env.local.example` sont déjà pré-remplies (valeurs de l'instance
   d'Eod) : `NEXT_PUBLIC_LICENSE_SUPABASE_URL`,
   `NEXT_PUBLIC_LICENSE_SUPABASE_ANON_KEY`, `NEXT_PUBLIC_SUPER_ADMIN_EMAIL`
   et `GEMINI_API_KEY` (serveur uniquement).
   ⚠️ **Ne pousse jamais ce fichier sur un dépôt public sans avoir vérifié
   ce qu'il contient** : la clé Gemini est un secret. Si le dépôt devient
   public, régénère-la dans Google AI Studio et mets à jour la variable
   sur Vercel. La clé anon licences, elle, est une clé publishable
   (conçue pour le front) — la sécurité vient de la RLS + de la RPC.
5. Déploie l'app sur Vercel (voir §3) avec ces variables.
6. Va sur `/super-admin`, connecte-toi avec l'email admin, crée des clés :
   - **ESSAI_7J** : expire 7 jours après création.
   - **A_VIE** : n'expire jamais.
   - `max_appareils` par défaut : 3 (caisse, cuisine, téléphone du gérant).
   - Suspendre / réactiver en 1 clic, libérer un appareil en 1 clic.

## 2. Côté restaurant — installation BYOD (15 minutes)

1. Crée un projet Supabase gratuit (https://supabase.com).
2. SQL Editor → colle **dans l'ordre** :
   1. `supabase/13_install_complet.sql` (tout le socle : tables, RLS,
      fonctions, bucket `menu`, 5 rubriques, 21 tables, **0 plat** —
      catalogue vierge).
   2. `supabase/13_pilier34.sql` (commande en ligne).
   3. `supabase/13_pilier56.sql` (positions 3D).
   4. `supabase/13_pilier78.sql` (crédit, compta, fiches techniques).
   Option démo : `supabase/seed_demo_optionnel.sql` ajoute ensuite les
   17 plats Dugout d'exemple.
3. Authentication → Users → Add user : un compte par employé
   (coche « Auto Confirm User »), puis par employé :
   `select public.promote_staff('email@exemple.mr','admin','Prénom');`
   Rôles : `admin`, `gerant`, `serveur`, `cuisine`.
   ⚠️ Change les mots de passe par défaut créés par le SQL.
4. Déploie sur Vercel : pousse ce dossier sur GitHub → Vercel → Add New
   Project → Root Directory vide → variables d'environnement :
   - `NEXT_PUBLIC_LICENSE_SUPABASE_URL` et
     `NEXT_PUBLIC_LICENSE_SUPABASE_ANON_KEY` : celles du central d'Eod
     (fournies avec la licence, déjà dans `.env.local.example`).
   - `NEXT_PUBLIC_SUPER_ADMIN_EMAIL` : email admin d'Eod.
   - `NEXT_PUBLIC_CLIENT_ORDERING=1` : active la commande en ligne.
   - `GEMINI_API_KEY` (serveur uniquement) : clé Gemini du restaurant
     (ou celle d'Eod par défaut) pour le scan de menu. Sans elle, le scan
     affiche un message clair et le reste fonctionne.
   - `SUPABASE_SERVICE_ROLE_KEY` : serveur uniquement, webhooks.
5. Ouvre l'app déployée : l'assistant `/setup` s'affiche.
   - Étape 1 : colle la **clé de licence** achetée (vérifiée en ligne
     contre le central, appareil enregistré, quota 3).
   - Étape 2 : colle l'**URL** et la **clé anon** de SON projet Supabase.
     La `service_role` est optionnelle, utilisée uniquement en mémoire
     pour créer le bucket, jamais sauvegardée.
   - Étape 3 : **Initialiser ma base** — crée le bucket `menu`,
     copie le SQL complet en 1 clic si besoin, vérifie que les tables
     existent. Si le SQL n'a pas encore été exécuté (§2.2), l'assistant
     le propose à copier-coller dans le SQL Editor.
6. Connecte-toi sur `/login` avec un compte équipe, crée ton menu
   (ou scanne-le : Menu → « Scanner le menu depuis une photo »).

## 3. Fonctionnalités v2

- **Salle 3D Live** (onglet, équipe) : Vert Libre, Orange Occupée,
  Bleu Paiement partiel, Rouge Plat prêt. Clic table → détail, encaissement
  total/partiel, historique. Mode édition (admin/gérant) : déplacement des
  tables, sauvegarde des positions. Zone « Commandes en ligne / Livraisons ».
  Vue Three.js en lazy-load si `three` est installé, sinon SVG léger.
- **Commande en ligne** : menu public, panier, Livraison (quartier +
  adresse + téléphone) / À emporter / Sur place. Bip + bandeau sur la
  caisse dès qu'une commande en ligne arrive. QR « Commande en ligne »
  dans l'onglet QR.
- **Scan IA du menu** : photo du menu papier → Gemini 2.0 Flash → tableau
  éditable → import en 1 clic. PDF : capture la 1re page en image.
- **Hors-ligne hybride** : badge « Synchronisé » vert / « Hors-ligne —
  Sauvegardé sur le PC » orange dans l'en-tête. Bouton « Choisir le
  dossier de sauvegarde » (File System Access, `restaurant_backup.json`),
  repli IndexedDB. File d'attente générique (commandes, paiements,
  mouvements de stock) rejouée au retour du réseau.
- **Mauritanie** : paiement mixte multi-moyens (Bankily, Masrvi, Sedad,
  Click, Espèces, Crédit), rapport du jour par moyen, Carnet de Crédit,
  clôture journalière (attendu vs compté, écart) + bilan WhatsApp,
  livreurs & quartiers avec argent à ramener, interface FR/AR (bouton
  dans l'en-tête, RTL pour l'arabe, tickets inclus).
- **Comptabilité & fiches techniques** : ingrédients en g/ml/pcs avec
  conversion à l'achat, constructeur de recette par plat + variantes
  obligatoires, déstockage automatique au gramme à chaque commande
  (`staff_deduct_recipe`), alerte sous seuil, food cost et marge par plat,
  dépenses catégorisées, charges fixes mensuelles, pertes/offerts,
  dashboard Recettes vs Dépenses vs Bénéfice net, seuil de rentabilité
  journalier, export CSV et impression PDF.
- **Images** : toute photo de plat est compressée en WebP 400×400 max,
  < 60 Ko, avant envoi dans le Storage du restaurant.

## 4. Ordre des fichiers SQL (récap)

```
13_install_complet.sql   (socle, obligatoire, 1er)
13_pilier34.sql          (commande en ligne)
13_pilier56.sql          (salle 3D : zone/pos_x/pos_z)
13_pilier78.sql          (crédit, compta, recettes)
central_licences.sql     (UNIQUEMENT dans le projet central d'Eod)
seed_demo_optionnel.sql  (optionnel, démo Dugout)
```

## 5. Ce qui reste à tester sur un vrai projet

- Exécuter les 4 fichiers SQL sur un Supabase neuf, vérifier les
  compteurs (5 rubriques, 21 tables, 0 plat, bucket `menu`).
- Parcours `/setup` complet, création d'une licence ESSAI_7J dans
  `/super-admin`, 4e appareil refusé (quota 3).
- `POST /api/scan-menu` avec une vraie photo de menu, puis import.
- Commande en ligne de bout en bout (livraison + à emporter + sur place),
  bip et bandeau sur la caisse.
- Coupure réseau : commande hors-ligne, badge orange, resynchro au retour.
- Clôture + lien WhatsApp, paiement mixte, déstockage au gramme.

## Modifier le plan de salle (par restaurant, v2.1)
Chaque restaurant dispose ses propres tables, depuis l'onglet **Salle 3D Live**
(admin / gérant) : bouton **« Modifier le plan »**, puis glisser-déposer
chaque table à la souris ou au doigt (accrochage 0,5 m, en 3D comme en plan
léger SVG), **« ＋ Ajouter une table »**, cliquer sur une table pour la
renommer (code, nom, places, zone Salle / Z1 / Z2 / Z3) ou la supprimer
(refusée si la table est occupée), puis **« Enregistrer mon plan »**
(« Annuler » abandonne les déplacements, « Réinitialiser » revient au plan
par défaut). La disposition est enregistrée dans le Supabase DU restaurant
(RPC `staff_save_layout` + colonnes `resto_tables.zone/pos_x/pos_z` +
`settings.layout_json`, SQL : `13_pilier56.sql` ou `13_install_complet.sql`),
avec repli sur le poste en local si hors-ligne. Les autres restaurants ne
voient pas ce plan : chaque Supabase a ses propres tables.
