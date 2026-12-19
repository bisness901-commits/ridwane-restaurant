# Ridwane Restaurant — dossier de passation (pour une autre IA ou un développeur)

Application de gestion de café-restaurant à Nouakchott (monnaie : MRU). Identité : vert foncé + jaune néon, slogan « Saveurs • Qualité • Accueil ».
**Rien n'a pu être lancé dans l'environnement de création** (pas de réseau : `npm install` / `next build` jamais exécutés). Le code a été relu et analysé syntaxiquement ;
le premier vrai build est celui de Vercel. Toute erreur de build ou de SQL est à corriger en priorité.

## Pile technique
Next.js 14 (App Router, JavaScript), Tailwind, Supabase (Postgres + Auth + Storage), PWA, déploiement Vercel. Pas de TypeScript.

## Règles métier
- **Pas de commande client, pas de QR** pour l'instant (`CLIENT_ORDERING=false` dans `lib/config.js` ; l'API `/api/orders` répond 403 ; fonctions SQL `client_place_order*` révoquées).
  Le menu public est en lecture seule. Réactivation possible : `NEXT_PUBLIC_CLIENT_ORDERING=1` + ré-autoriser les fonctions SQL.
- **Rôles** (table `staff`) : `admin`, `gerant`, `serveur`, `cuisine`. Un compte par rôle (e-mails `…@dugout.mr`, voir `supabase/8_comptes_et_bons.sql`).
  | Action | admin | gérant | serveur | cuisine |
  |---|---|---|---|---|
  | Prendre une commande, encaisser | oui | oui | oui | non |
  | Annuler / supprimer | oui | oui | non | non |
  | Écran cuisine : Attente ↔ Prêt | oui | oui | oui | oui (seulement ces 2 statuts) |
  | Stock magasin | oui | oui | non | non |
  | Stock cuisine | oui | oui | non | oui |
  | Statistiques, menu, photos, icônes de rubriques | oui | non | non | non |
- Le contrôle des rôles est **dans la base** (fonctions `security definer` + RLS), pas seulement dans l'interface.
- Paiements : `bankily`, `masrivi` (orthographe de la base), `sedad`, `click`, `especes`. Saisie manuelle par le personnel ; les webhooks opérateurs existent (`app/api/…`, secrets `PAYMENT_SECRET_*`) mais ne sont pas branchés.
- **Bon d'impression** automatique à chaque commande (numéro, table, heure, qui l'a lancée, plats) : table `order_tickets`, poste d'impression = `components/pos/PrintStation.js` (impression silencieuse : Chrome lancé avec `--kiosk-printing`).
- **Actualisation toutes les 2 s** : `rpc('orders_signature')` (petite empreinte) ; les commandes ne sont rechargées que si elle change (`components/pos/PosProvider.js`).
- **Deux stocks** : magasin (grand stock : entrées fournisseurs → sorties vers la cuisine) et cuisine (alimentée uniquement par le magasin, consommée / perdue / cassée).

## Ordre d'exécution du SQL (Supabase > SQL Editor, un fichier à la fois)
1_schema → 2_seed → 4_security_hardening → 5_category_icons → 6_inventory → 7_staff_only → 8_comptes_et_bons → 9_stock_cuisine → 10_actualisation → 12_reparer_droits
(3_migration_choix_table : seulement pour une ancienne base).
`11_vider_donnees_test.sql` : **supprime toutes les commandes**, à lancer une seule fois avant la première vraie journée.
Point d'attention connu : `1_schema.sql` retirait les droits d'écriture ; `12_reparer_droits.sql` les rend à l'admin (la RLS reste restrictive).

## Variables d'environnement (Vercel) — noms seulement, aucune valeur dans ce dossier
`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` (clé `sb_publishable_…` acceptée), `SUPABASE_SERVICE_ROLE_KEY` (secrète, serveur seulement),
`TABLE_TOKEN_SECRET` (utile seulement si les QR reviennent), `NEXT_PUBLIC_SITE_URL`, `PAYMENT_SECRET_*`, `UPSTASH_REDIS_REST_URL/TOKEN` (optionnel).
Ne jamais coller la clé `service_role` dans un chat ni dans GitHub.

## Cartographie du code
- `app/pos`, `components/pos/*` : espace équipe (onglets définis dans `lib/config.js` : `TABS` + `can(role, niveau)` ; niveaux `g` tous, `o` prise de commande, `m` magasin, `k` cuisine, `a` admin).
- `components/pos/PosProvider.js` : état partagé (commandes, menu, tables…), actions via RPC SQL.
- `components/client/ClientMenu.js` : menu public (lecture seule), héros néon + liquide, pastilles de rubriques.
- `lib/api/stock.js`, `lib/orders.js`, `lib/config.js`, `lib/security/*` (limiteur, en-têtes), `middleware.js` (tolérant aux pannes Supabase).
- `supabase/*.sql`, `app/diagnostic` (page de test de connexion — à supprimer une fois en production), `tests/` (tests de sécurité avec mock), `extras/` (aperçus HTML autonomes).

## À faire / en attente
1. **Plan 3D du restaurant (non intégré à l'app)** :
   - Croquis du patron : une **salle** (intérieur) ; **Z1** et **Z2** = 9 tables chacune (3 × 3, séparées par une allée) ; **Z3** = 4 tables alignées le long de la route (goudron).
     Nombre de tables de la salle : **inconnu** (6 par défaut dans l'aperçu — à confirmer).
   - Moteur déjà écrit et testé visuellement : `lib/plan3d.js` (fonctions pures `renderSvg`, `camera`, `defaultPos`, `tableStatus`), aperçu : `extras/apercu-plan3d.html`
     (rotation, zoom, vue de dessus, déplacement des tables à la souris/au doigt, badges de commande par table).
   - Reste à faire : composant React `FloorPlan` (dangerouslySetInnerHTML du SVG + gestes, copier le contrôleur de l'aperçu), onglet « Plan 3D » (niveau `g`) alimenté par les `orders` du provider
     (`o.tableCode`, `o.status`, `o.items`, `o.subtotal`, `o.paid`, `o.closed`), préréglage de la table dans `NewOrderTab`, et SQL `13` : colonnes `resto_tables.zone/pos_x/pos_z`
     (+ `grant select (zone,pos_x,pos_z) … to authenticated`), nouvelles tables aux codes `Z1T1..Z1T9`, `Z2T1..Z2T9`, `Z3T1..Z3T4`, `S1..S6` (regex de code : `^[A-Z0-9]{2,8}$`),
     désactivation des anciennes `T01..T20`, RPC `staff_save_layout(jsonb)` réservée admin/gérant pour enregistrer les positions.
2. Premier vrai test de bout en bout (commande → bon → prêt → paiement), puis `11_vider_donnees_test.sql`.
3. Changer les mots de passe initiaux (définis dans `8_comptes_et_bons.sql`, trop faibles pour la production) ; supprimer `app/diagnostic`.
4. Optionnel : une compte par personne (le bon affiche « Pris par » = nom du compte), webhooks de paiement, Realtime Supabase si l'empreinte toutes les 2 s ne suffit pas.

## Limites connues
- Aucun build ni test de bout en bout réel n'a été exécuté ; le SQL n'a pas été rejoué sur un Postgres de test.
- Supabase gratuit : pas de sauvegarde automatique (exporter régulièrement `orders` et `payments` en CSV) ; mise en pause après une semaine d'inactivité.
