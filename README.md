# ColisSûr — appli + serveur (tout en un)

Ce dossier contient TOUT : l'appli (index.html…) et le serveur (server.js).
Une fois en ligne, tu ouvres UNE adresse et tout marche : liens courts,
boutiques avec vraies photos, suivi du colis automatique entre vendeuse et cliente.

## Fichiers (13) — à mettre TOUS à la racine du dépôt GitHub
server.js, package.json, render.yaml, README.md,
index.html, manifest.json, sw.js, icon-192.png, icon-512.png,
cardigan.jpg, sac.jpg, sneakers.jpg, collier.jpg

## Les 4 étapes
1. GitHub : créer le dépôt `colissur-api` et y déposer les 13 fichiers
2. Neon : créer la base de données gratuite et copier son adresse
3. Render : créer le service depuis le dépôt, coller l'adresse de la base
4. Ouvrir l'adresse Render, créer ton compte vendeur, tester

## Réglages (variables Render)
- DATABASE_URL    : adresse de la base Neon (OBLIGATOIRE, sinon les données s'effacent)
- PAYMENT_MODE    : simulation (par défaut) ou live (vrai argent — seulement après tests)
- PAYMENT_PROVIDER: campay ou camerpay (ajoutable dans server.js)
- PAYMENT_BASE_URL: adresse de l'API de l'agrégateur
- PAYMENT_API_KEY : ta clé (à ajouter plus tard, jamais dans GitHub)

## Vérifier
Ouvre  https://TON-ADRESSE.onrender.com/api/health
Tu dois voir "stockage":"postgres" et "permanent":true.
Si tu vois "fichier (non permanent...)" : DATABASE_URL est absente ou fausse.
