# Notifications de run vers l'app (UnifiedPush + ntfy)

L'app my-claw-app reçoit une notification système quand un run de session ou un job cron se
termine. Le canal est **UnifiedPush**, avec un serveur **ntfy self-hosté** comme serveur push
**aucun Firebase, aucun Google**, cohérent avec le reste de l'infra.

## Architecture

```
┌──────────────┐   POST JSON plaintext    ┌─────────────────┐   connexion persistante   ┌──────────────┐
│  my-claw     │ ───────────────────────► │  ntfy (VPS)     │ ◄──────────────────────── │  app ntfy    │
│  (serveur)   │    endpoint /up/<secret> │  (serveur push) │     socket websocket     │  (distributeur│
└──────────────┘                          └─────────────────┘                          │   sur le tel) │
                                                                                      └──────┬───────┘
                                                                                             │ broadcast local
                                                                                             ▼
                                                                                    ┌──────────────┐
                                                                                    │  my-claw-app │
                                                                                    │  (notif système│
                                                                                    │  rendue en Kotlin│
                                                                                    └──────────────┘
```

1. **Serveur push** : un ntfy (docker ou binaire) tournant sur le VPS. C'est lui qui détient
   la connexion avec les téléphones. Il n'y a rien à configurer de particulier : les topics
   UnifiedPush (`/up/…`) sont supportés nativement.
2. **Distributeur** : l'application **ntfy** (ou NextPush) installée sur le téléphone et
   sélectionnée dans les paramètres de l'app. C'est elle qui maintient la connexion au serveur
   push, donc elle doit rester autorisée en arrière-plan (exemption de batterie recommandée
   dans les paramètres système).
3. **Enregistrement** : à chaque démarrage, l'app appelle `registerDevice(vapidPublicKey)`
   avec la clé VAPID publique que le serveur my-claw lui envoie (frame `notifications.info`,
   envoyée dès la connexion du socket). Le distributeur répond par une *subscription* de forme
   Web-Push : `{ url, pubKey, auth }`. L'app l'envoie au serveur via la frame
   `notifications.register`.
4. **Publication** : quand un run se termine, le serveur envoie le payload **chiffré Web Push
   (RFC 8291)** à l'endpoint `url` reçu, avec une signature VAPID. Le connecteur Android du
   téléphone déchiffre avec les clés `p256dh`/`auth` qu'il a générées à l'enregistrement et
   **jette tout ce qu'il ne peut pas déchiffrer** : un plaintext n'est jamais affiché. C'est
   pourquoi `web-push` (la bibliothèque npm) construit la requête (body chiffré + en-têtes
   VAPID), le transport restant un simple POST. Un endpoint qui répond 404/410 est considéré
   mort et retiré de la liste, au lieu d'être retenté à chaque run. Le secret de l'endpoint
   (`/up/<secret>`) authentifie le push côté ntfy.
5. **Rendu** : `expo-unified-push` (côté app) rend la notification système à partir du JSON
   `{ id, title, body, url }`. Le tap ouvre le deep link `url` (voir plus bas).

## Payload publié

```json
{
  "id": 1185530383,
  "type": "runs",
  "title": "<nom de session ou de job>",
  "body": "Run finished in 42s: <extrait de la réponse>",
  "url": "myclaw://thread/<threadId>" | "myclaw://job/<jobId>"
}
```

`id` est **dérivé du deep link** (`notificationIdFor`, FNV-1a replié sur 31 bits positifs, la
taille d'un Int Android). Deux conséquences voulues : un deuxième run sur le même thread
**remplace** sa propre notification au lieu d'en empiler une seconde, et l'app peut **effacer**
la notification d'une conversation quand on l'ouvre, sans être passé par la notif. L'app ne
reçoit jamais cet id (le push arrive le plus souvent app tuée), elle le **recalcule** avec la
même fonction (`src/core/notifications.ts` côté app) : les deux implémentations sont un contrat
de fil, verrouillé des deux côtés par les mêmes vecteurs de test. Une notification sans `url`
n'est adressable par personne : elle garde un compteur unique.

`type` nomme le canal Android (`<package>:unified_push_channel:<type>`). L'app pré-crée ses
canaux en `IMPORTANCE_HIGH` au boot (les deux par défaut, plus un par son choisi, section
suivante), ce qui rend la notification affichable en bannière en haut de l'écran ; la lib
expo-unified-push ne le crée qu'en `IMPORTANCE_DEFAULT` (son sans bannière), mais les réglages
d'un canal sont figés à sa première création, donc la pré-création gagne. `type` doit rester
stable pour que le canal ne change pas : renommer un canal le dégrade en silence pour toutes
les notifications qui le portent.

| `type` | Canal | Ce qu'il fait |
| --- | --- | --- |
| `runs` | ordinaire, à l'écran | `IMPORTANCE_HIGH`, son de notification système : bannière, et **suit le mode sonnerie** comme n'importe quelle notification (silencieux = rien, vibreur = vibreur). |
| `ring` | sonnerie | `IMPORTANCE_HIGH`, sonnerie d'alarme système, vibration longue, **sur le flux notification** : plus fort et plus long que l'ordinaire, mais le mode du téléphone décide comme pour n'importe quelle notification (muet en silencieux, vibreur en vibreur). |

## Choix du son côté app

Le son est un réglage **de l'appareil**, pas du serveur : deux appareils du même owner peuvent
en vouloir deux différents. Chaque choix correspond à un canal Android que l'app **pré-crée** sur
le téléphone, et un canal Android est figé à sa création : le nom du canal **est** le contrat,
donc le serveur ne fait que retenir les noms que l'app lui donne. C'est pour ça que le `type` est
le seul champ du payload construit **par appareil**.

- Après connexion, et à chaque changement de son, l'app envoie sa **sélection complète** : frame
  `notifications.channels { deviceId, channels: { ordinary?, ring? } }`. Un nom hors du format
  `^[a-z][a-z0-9_-]{0,40}$` (les noms sont dérivés côté app et servent d'identifiant de canal)
  est ignoré, avec un warn : le son retombe sur le canal par défaut. Le `deviceId` du socket
  authentifié fait foi plutôt que celui du message, et un appareil non enregistré (pas
  d'endpoint dans `endpoints.json`) n'a rien à quoi rattacher un choix : la frame ne fait rien.
- Le serveur stocke la sélection à côté de l'endpoint, dans `endpoints.json`.
- À la publication, le `type` est résolu **par appareil** : `channels.ring ?? "ring"` pour une
  sonnerie, sinon `channels.ordinary ?? "runs"`. Le reste du payload est identique pour tous, et
  le plafond de dix minutes de la sonnerie reste global : il se décide une fois, pour toutes les
  cibles, avant que chaque payload ne soit construit.

## Le tool `notify`

L'agent peut notifier lui-même, sans attendre la fin d'un run : `body` requis, `title` optionnel,
`ring` optionnel (faux par défaut). Le tool n'est donné qu'à l'**orchestrateur** et à l'agent
**cron** (`SUBAGENT_EXCLUDED_TOOLS` dans `tools/registry.ts`) : un sous-agent est un travailleur
délégué, ses résultats sont rapportés par celui qui l'a lancé, et rien qui puisse sonner un
téléphone ne doit être à portée de cinquante sous-agents.

Le tap suit le run : le lien se lit dans le contexte du run (`utils/run-context.ts`), qui porte
désormais le fil de la conversation et l'id du job cron. Un job l'emporte sur un fil, parce que
le résultat d'un job se lit dans le job et que la session où il a tourné est un détail
d'implémentation. Hors run, il n'y a pas de lien : la notification ouvre l'app.

La sonnerie est **plafonnée à une par dix minutes** (`RING_COOLDOWN_MS`). Un agent qui boucle
sinon sonnerait le téléphone chaque seconde, ce qui apprend surtout à couper les notifications.
Passé le délai, la sonnerie est **rétrogradée** en notification ordinaire, jamais jetée : ce que
l'agent avait à dire arrive quand même, il arrête juste de crier.

## Événements notifiés

| Événement serveur | Titre | Body | Deep link |
| --- | --- | --- | --- |
| `message:route:complete` (conversation seulement) | titre de session (ou premiers mots du message) | `Run finished in <durée>: <extrait>` | `myclaw://thread/<id>` |
| `message:route:error` (conversation seulement) | idem | `Run failed after <durée>: <erreur>` | `myclaw://thread/<id>` |
| `cron:job:end` | nom du job | `Job finished` / `Job failed` | `myclaw://thread/cron-<job>-<ts>` (le run) |
| `cron:job:error` | nom du job | `Job failed: <erreur>` | le run |
| `cron:job:long` | nom du job | `Still running after …` | le run |
| question en attente | titre de session | l'intitulé de la question | le fil de la session |
| tool `notify` | `my-claw` ou le titre donné | le texte de l'agent | le fil de la session du run (un run cron : le run) |

**La cible est typée et dérivée de la session** (`src/notifications/target.ts`) :
`PushNotification.target` est une union `{ kind: "thread" } | { kind: "job" }`, et `linkOf` est le
seul endroit qui écrit un `myclaw://`. Il n'y a plus de champ `url` libre : une adresse bricolée par
un émetteur ne compile pas. Pourquoi (29/09/2026) : un run cron passait aussi par le hook générique
`message:route:complete`, qui construisait `myclaw://thread/${message.threadId ?? "default"}` ; un
message cron n'a pas de fil, donc chaque fin de job envoyait une seconde notification qui ouvrait la
conversation `default`, vide. Les notifications de job, elles, n'ouvraient que la liste des jobs.
Une session qu'aucun écran ne montre (un sous-agent) ne donne pas de cible : la notification ouvre
l'app telle quelle plutôt qu'un mauvais fil. `tests/notifications/targets.test.ts` joue les vrais
hooks et lit le lien de chaque notification.

Règles :

- **Job silencieux** (`[SILENT]`) : pas de notification, comme pas de livraison : la sortie est
  supprimée par choix.
- **Tour ouvert par une machine** (`message.from` : follow-up de cron, fin de job, retour de
  sous-agent) : son reflet dans le fil est du travail que l'owner n'a pas déclenché, donc une
  réponse qui commence par `[SILENT]` n'envoie aucune notification « Run finished » ; le texte
  reste dans le fil. Une **erreur notifie toujours** (`message:route:error`). Un tour de l'owner
  n'est jamais filtré par `[SILENT]`.
- **Session ouverte au premier plan** : l'app envoie en continu son état
  (`notifications.state { foreground, threadId }` sur chaque changement AppState/thread
  actif). Le serveur **saute** la notification de run de session pour un device qui est au
  premier plan sur le thread concerné (la réponse défile déjà à l'écran). Les notifications de
  jobs ne sont jamais sautées.
- **Compaction : aucune notification, aucun son, quelle qu'en soit l'origine.** Ni la fin d'un
  `/compact`, ni une porte automatique. Une compaction n'est pas un événement dont l'owner doit
  être averti : c'est de l'entretien, il l'a demandé ou pas, et dans les deux cas la seule chose
  qui l'intéresse est de la **voir tourner**. C'est ce que fait la frame d'état `chat.compacting`
  (`docs/compaction.md`), qui pose la même bulle d'attente que `/compact` dans toutes les fenêtres
  et la rejoue à celle qui recharge en plein milieu. Aucun hook de compaction ne publie :
  `session:compact:finished` ne sert plus qu'à rafraîchir la jauge de contexte de l'en-tête, et
  `session:compact:boundary` qu'à dessiner la frontière (frame `chat.compaction`,
  `docs/my-claw-app-channel.md`). Côté app, `playAlertSound` n'a que deux appelants, une question
  et une fin de run sur le thread affiché : une compaction n'est ni l'une ni l'autre. Témoin :
  « an automatic compaction stays silent: no notification, no ring » dans
  `tests/agent/bridge-mid-run-compaction.test.ts`.
- Publication **best-effort** : un endpoint mort ou un push server injoignable ne fait jamais
  échouer le run (warn dans les logs seulement).

## Files et stockage (`~/.my-claw/push/`)

- `vapid.json` : la paire de clés VAPID générée au premier boot (publique + privée). La clé
  publique part à l'app via `notifications.info` et identifie notre serveur dans la signature
  VAPID ; la privée signe chaque push.
- `endpoints.json` : endpoints UnifiedPush par device id (`notifications.register` /
  endpoint vide = désinscription), plus la sélection de sons de chaque appareil
  (`notifications.channels`).
- `foreground.json` : dernier état premier-plan par device.

## Frame du canal my-claw-app

| Sens | Frame | Contenu |
| --- | --- | --- |
| serveur → app | `notifications.info` | `{ vapidPublicKey }`, envoyé à la connexion |
| app → serveur | `notifications.register` | `{ endpoint, pubKey?, auth? }` ; endpoint vide = désinscription |
| app → serveur | `notifications.state` | `{ foreground, threadId? }` |
| app → serveur | `notifications.channels` | `{ deviceId, channels: { ordinary?, ring? } }` ; noms validés (`^[a-z][a-z0-9_-]{0,40}$`), un nom refusé retombe sur le canal par défaut |

## Tap → ouverture

Le rendu natif d'expo-unified-push met le champ `url` dans le PendingIntent d'ouverture :
un tap ouvre le deep link (schéma `myclaw://`, intent-filter déclaré dans l'AndroidManifest).
L'app résout au démarrage (`Linking.getInitialURL`) ou en direct (listener) :
- `myclaw://thread/<threadId>` → ouvre la session ; un run cron (`cron-<job>-<ts>`) s'ouvre comme un
  chat, avec son résultat, ses outils et Continue ;
- `myclaw://job/<jobId>` → ouvre la page des runs de ce job (la page Jobs si l'app ne le connaît pas).
  Ce n'est plus qu'un repli, pour un job dont le run n'a pas de session.

L'app lit la cible par un `switch` exhaustif sur la même union : une nouvelle forme non traitée ne
compile pas.

Limitation connue : le rendu natif relance l'activité avec `FLAG_ACTIVITY_CLEAR_TASK`, donc un
tap alors que l'app est déjà ouverte **recharge** l'écran (état de navigation perdu). À
corriger dans le module natif si ça dérange.

## Ouverture → effacement

Un tap efface sa propre notification (`setAutoCancel`). Ouvrir la conversation **autrement**
(tiroir, retour au premier plan sur le thread déjà ouvert) l'effaçait pas : le tiroir de
notifications continuait d'annoncer un run qu'on est en train de lire. L'app annule donc
`notificationIdFor("myclaw://thread/<id>")` à l'ouverture d'un thread et au retour au premier
plan. En arrière-plan la notification reste : elle est légitime tant que personne ne la regarde.

## Limites (à connaître avant de brancher)

- **Android uniquement** : UnifiedPush est un standard Android. Un futur build iOS ne pourra
  pas recevoir de push sans passer par APNs (donc Firebase/Expo push pour iOS) ; les
  notifications locales restent possibles app vivante. Un futur build web utiliserait la
  Notification API/Web Push (VAPID), que ntfy supporte côté serveur.
- **Force-stop** : si l'utilisateur force l'arrêt de l'app dans les paramètres Android, plus
  rien ne peut être délivré (limite Android officielle, même avec FCM) : l'app doit être
  rouverte une fois.
- **App tuée par swipe** : couvert (le distributeur reçoit et l'app affiche via le service
  natif), tant que le distributeur (app ntfy) est autorisé en arrière-plan.
- **Émulateur** : les notifications UP ne fonctionnent pas sur émulateur (l'API de la lib le
  refuse explicitement).

## Setup d'une installation neuve

1. **Serveur ntfy** sur le VPS (docker `binwiederhier/ntfy`, port 80/443, volume de données).
   Pas de configuration particulière pour UnifiedPush.
2. **Téléphone** : installer l'app **ntfy** (F-Droid ou Play), l'ouvrir une fois, l'autoriser
   en arrière-plan (paramètres → batterie → non optimisée).
3. **L'app my-claw-app** : au premier démarrage connecté au serveur, la frame
   `notifications.info` arrive, l'app demande la permission notification, détecte le
   distributeur ntfy et s'enregistre (`registerDevice`). L'endpoint part au serveur via
   `notifications.register`. Vérifiable dans les logs serveur (`push publish …`) et en
   envoyant un message depuis une session.
4. VAPID : généré automatiquement au premier boot serveur, rien à faire.

## Implémentation

- Serveur : `src/notifications/push.ts` (clés, stores, publication Web Push chiffrée via `web-push`), frames dans
  `src/channels/my-claw-app/{types,adapter}.ts`, câblage des hooks dans `src/index.ts`.
- App : `expo-unified-push` (enregistrement + rendu natif), voir `docs/notifications.md`
  dans le dépôt my-claw-app pour le côté client.
