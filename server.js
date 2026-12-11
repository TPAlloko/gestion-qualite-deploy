const express  = require('express');
const http     = require('http');
const { Server } = require('socket.io');
const path     = require('path');
const session  = require('express-session');
const bcrypt   = require('bcryptjs');
const { Pool } = require('pg');
const pgSession = require('connect-pg-simple')(session);
const webpush   = require('web-push');
const { randomUUID } = require('crypto');

// ── Géolocalisation bureau ──
const BUREAU_LAT   =  5.344125;
const BUREAU_LNG   = -4.010596;
const BUREAU_RAYON = 25; // mètres (synchroniser avec BUREAU_RAYON_C dans public/badge.html)
// Marge maximale accordée pour l'imprécision du GPS (données mobiles, intérieur) : on accepte si
// distance - min(précision, MARGE_PRECISION_MAX) <= BUREAU_RAYON
const MARGE_PRECISION_MAX = 20; // mètres (synchroniser avec MARGE_PRECISION_MAX_C dans public/badge.html)

// ── Horaires de travail ──
const HEURE_DEBUT  = 9;  // 09h
const MINUTE_DEBUT = 30; // tolérance 30 min — retard si arrivée après 09h30
const HEURE_FIN    = 17; // 17h00 — départ prévu

// Back Office : télétravail un samedi sur deux à partir du samedi 20 juin 2026 (dateStr format "DD/MM/YYYY")
function estTeletravailBOSamedi(dateStr) {
  const [d, m, y] = dateStr.split('/').map(Number);
  const dt = new Date(y, m - 1, d);
  if (dt.getDay() !== 6) return false;
  const ancre = new Date(2026, 5, 20); // samedi 20/06/2026 = 1er samedi télétravail BO
  if (dt < ancre) return false;
  const semaines = Math.round((dt - ancre) / (7 * 24 * 3600 * 1000));
  return semaines % 2 === 0;
}

function distanceMetres(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 +
            Math.cos(lat1 * Math.PI/180) * Math.cos(lat2 * Math.PI/180) * Math.sin(dLng/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const app = express();
const PORT = process.env.PORT || 3000;

// Faire confiance au proxy Railway pour les cookies secure
app.set('trust proxy', 1);

// ── Connexion PostgreSQL ──
// Pas de SSL pour les connexions internes Railway (.railway.internal)
const isInternalRailway = process.env.DATABASE_URL && process.env.DATABASE_URL.includes('.railway.internal');
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: isInternalRailway ? false : (process.env.DATABASE_URL ? { rejectUnauthorized: false } : false)
});

// ── Initialisation des tables ──
async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS agents (
      id        TEXT PRIMARY KEY,
      nom       TEXT NOT NULL,
      prenom    TEXT NOT NULL,
      poste     TEXT DEFAULT '',
      service   TEXT DEFAULT '',
      nom_complet TEXT
    );

    CREATE TABLE IF NOT EXISTS users (
      id       TEXT PRIMARY KEY,
      nom      TEXT NOT NULL,
      login    TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      role     TEXT DEFAULT 'superviseur',
      actif    BOOLEAN DEFAULT true
    );

    CREATE TABLE IF NOT EXISTS pointages (
      id          TEXT PRIMARY KEY,
      agent_id    TEXT NOT NULL,
      nom         TEXT,
      prenom      TEXT,
      nom_complet TEXT,
      poste       TEXT,
      service     TEXT,
      date        TEXT,
      heure       TEXT,
      type        TEXT,
      retard      BOOLEAN DEFAULT false,
      photo       TEXT,
      source      TEXT,
      timestamp   TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS demandes (
      id             TEXT PRIMARY KEY,
      agent_id       TEXT NOT NULL,
      nom            TEXT,
      service        TEXT,
      type           TEXT,
      date_debut     TEXT,
      date_fin       TEXT,
      heure          TEXT,
      motif          TEXT,
      tel            TEXT DEFAULT '',
      pieces_jointes JSONB DEFAULT '[]',
      statut         TEXT DEFAULT 'en_attente',
      commentaire    TEXT DEFAULT '',
      traite_par     TEXT,
      traite_at      TIMESTAMPTZ,
      source         TEXT,
      created_at     TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS session (
      sid    VARCHAR NOT NULL COLLATE "default",
      sess   JSON NOT NULL,
      expire TIMESTAMP(6) NOT NULL,
      CONSTRAINT session_pkey PRIMARY KEY (sid)
    );
    CREATE INDEX IF NOT EXISTS IDX_session_expire ON session (expire);

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id           TEXT PRIMARY KEY,
      agent_id     TEXT NOT NULL,
      subscription JSONB NOT NULL,
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_pointages_date      ON pointages(date);
    CREATE INDEX IF NOT EXISTS idx_pointages_agent_id  ON pointages(agent_id);
    CREATE INDEX IF NOT EXISTS idx_pointages_timestamp ON pointages(timestamp);
    CREATE INDEX IF NOT EXISTS idx_demandes_statut     ON demandes(statut);
    CREATE INDEX IF NOT EXISTS idx_demandes_agent_id   ON demandes(agent_id);
    CREATE INDEX IF NOT EXISTS idx_demandes_date_debut ON demandes(date_debut);
    CREATE INDEX IF NOT EXISTS idx_push_subs_agent     ON push_subscriptions(agent_id);

    CREATE TABLE IF NOT EXISTS justifications_manuelles (
      id         TEXT PRIMARY KEY,
      agent_id   TEXT NOT NULL,
      date       TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_justif_agent ON justifications_manuelles(agent_id);
    CREATE INDEX IF NOT EXISTS idx_justif_date  ON justifications_manuelles(date);
  `);

  // Samedis de télétravail BO : statut validé manuellement par l'admin (aucune présence par défaut)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS teletravail_statuts (
      agent_id    TEXT NOT NULL,
      date        TEXT NOT NULL,          -- ISO YYYY-MM-DD
      statut      TEXT NOT NULL,          -- present | absent | absent_justifie
      heure_debut TEXT,                   -- HH:MM, pour le calcul du retard (présence uniquement)
      valide_par  TEXT,
      updated_at  TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (agent_id, date)
    );
  `).catch(e => console.error('Migration teletravail_statuts :', e.message));

  // Traçabilité des badgeages : position GPS + journal de toutes les tentatives (réussies ou refusées)
  await pool.query(`
    ALTER TABLE pointages ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION;
    ALTER TABLE pointages ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION;
    ALTER TABLE pointages ADD COLUMN IF NOT EXISTS precision_m DOUBLE PRECISION;
    CREATE TABLE IF NOT EXISTS tentatives_badge (
      id           SERIAL PRIMARY KEY,
      agent_id     TEXT,
      type_demande TEXT,
      resultat     TEXT,
      detail       TEXT,
      lat          DOUBLE PRECISION,
      lng          DOUBLE PRECISION,
      precision_m  DOUBLE PRECISION,
      distance_m   DOUBLE PRECISION,
      ip           TEXT,
      user_agent   TEXT,
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tentatives_agent ON tentatives_badge(agent_id, created_at);
  `).catch(e => console.error('Migration tentatives_badge :', e.message));

  // Migration : fusionner agents en double (BO006→BO05, BO016→BO09)
  await pool.query(`
    UPDATE demandes  SET agent_id='BO05', nom='Candide FOTIENHORO'                          WHERE agent_id='BO006';
    UPDATE pointages SET agent_id='BO05', nom='FOTIENHORO', prenom='Candide', nom_complet='Candide FOTIENHORO' WHERE agent_id='BO006';
    DELETE FROM push_subscriptions WHERE agent_id='BO006';
    DELETE FROM agents WHERE id='BO006';

    UPDATE demandes  SET agent_id='BO09', nom='Hawa OUATTARA'                               WHERE agent_id='BO016';
    UPDATE pointages SET agent_id='BO09', nom='OUATTARA',   prenom='Hawa',    nom_complet='Hawa OUATTARA'    WHERE agent_id='BO016';
    DELETE FROM push_subscriptions WHERE agent_id='BO016';
    DELETE FROM agents WHERE id='BO016';
  `).catch(() => {});   // silencieux si déjà fait

  // Migration : supprimer PALE et DIARRASSOUBA de la liste des agents
  await pool.query(`
    DELETE FROM agents WHERE nom = 'PALE' OR nom LIKE '%DIARRASSOUBA%';
  `).catch(() => {});

  // Migration : type de justification manuelle (absence | retard)
  await pool.query(`
    ALTER TABLE justifications_manuelles ADD COLUMN IF NOT EXISTS type TEXT DEFAULT 'absence';
  `).catch(() => {});

  // Migration : champ actif pour la gestion des congés longue durée
  await pool.query(`
    ALTER TABLE agents ADD COLUMN IF NOT EXISTS actif BOOLEAN DEFAULT true;
  `).catch(() => {});

  // Synchroniser les noms dans les pointages si un agent a été renommé
  await pool.query(`
    UPDATE pointages p
    SET prenom      = a.prenom,
        nom         = a.nom,
        nom_complet = a.nom_complet
    FROM agents a
    WHERE p.agent_id = a.id
      AND (p.prenom != a.prenom OR p.nom != a.nom)
  `);

  // Créer le compte admin par défaut s'il n'existe pas
  const { rows } = await pool.query("SELECT id FROM users WHERE login = 'admin'");
  if (rows.length === 0) {
    const hash = bcrypt.hashSync('admin123', 10);
    await pool.query(
      "INSERT INTO users (id, nom, login, password, role, actif) VALUES ($1, $2, $3, $4, $5, $6)",
      [randomUUID(), 'Administrateur', 'admin', hash, 'admin', true]
    );
    console.log('  Compte admin créé (login: admin / mdp: admin123)');
  }
}

const server = http.createServer(app);
const io = new Server(server);

// ── Middleware ──
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// ── Sessions PostgreSQL ──
app.use(session({
  store: new pgSession({ pool, tableName: 'session' }),
  secret: process.env.SESSION_SECRET || 'gestion-qualite-mafa-secret-2024',
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    maxAge: 7 * 24 * 60 * 60 * 1000
  }
}));

// ── Middleware de protection ──
function requireAuth(req, res, next) {
  if (req.session && req.session.user) return next();
  res.redirect('/login');
}
function requireAdmin(req, res, next) {
  if (req.session && req.session.user && req.session.user.role === 'admin') return next();
  res.status(403).json({ erreur: "Accès réservé à l'administrateur." });
}
function requireSuperviseur(req, res, next) {
  const token = req.query.token || req.headers['x-superviseur-token'];
  if (token === SUPERVISEUR_TOKEN) return next();
  res.status(403).json({ erreur: 'Accès refusé.' });
}

const SUPERVISEUR_TOKEN = process.env.SUPERVISEUR_TOKEN || '613f01aaac557e34545efc1c73c5337e';
if (!process.env.SUPERVISEUR_TOKEN) console.warn('⚠️  SUPERVISEUR_TOKEN non défini en variable Railway');

// ── Web Push (VAPID) ──
const VAPID_PUBLIC  = process.env.VAPID_PUBLIC_KEY || 'BPf11DjbWpHI7peYo6FaD96SRVQpm08fZpie2MYpJBwxz8fWfraTTJPlZk16mOnZMK8Z0Bvx4LQP8QwKX6X5TDc';
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || null;
if (!VAPID_PRIVATE) console.warn('⚠️  VAPID_PRIVATE_KEY non défini — notifications push désactivées');
else webpush.setVapidDetails('mailto:alloko@colibri.africa', VAPID_PUBLIC, VAPID_PRIVATE);

// ── Rate limiting (in-memory) ──
const _rateLimits = new Map();
function rateLimit(max, windowMs, keyFn = req => req.ip) {
  return (req, res, next) => {
    const key = keyFn(req);
    const now = Date.now();
    const hits = (_rateLimits.get(key) || []).filter(t => t > now - windowMs);
    hits.push(now);
    _rateLimits.set(key, hits);
    if (hits.length > max)
      return res.status(429).json({ erreur: 'Trop de requêtes. Veuillez patienter avant de réessayer.' });
    next();
  };
}

app.use(express.static(path.join(__dirname, 'public')));

// ──────────────────────────────────────────
// ROUTES API
// ──────────────────────────────────────────

// Infos serveur
app.get('/api/infos', (req, res) => {
  const base = process.env.PUBLIC_URL || `http://localhost:${PORT}`;
  res.json({ url: `${base}/badge` });
});


// ── Agents ──
app.get('/api/agents', async (req, res) => {
  const tous = req.query.tous === '1';
  const { rows } = await pool.query(
    tous ? 'SELECT * FROM agents ORDER BY nom'
         : 'SELECT * FROM agents WHERE actif = true ORDER BY nom'
  );
  res.json(rows);
});

app.patch('/api/agents/:id/actif', requireAuth, requireAdmin, async (req, res) => {
  const { actif } = req.body;
  await pool.query('UPDATE agents SET actif = $1 WHERE id = $2', [!!actif, req.params.id.toUpperCase()]);
  const { rows } = await pool.query('SELECT * FROM agents ORDER BY nom');
  io.emit('agents-mis-a-jour', rows);
  res.json({ ok: true });
});

app.post('/api/agents', async (req, res) => {
  const { id, nom, prenom, poste, service, actif } = req.body;
  if (!id || !nom || !prenom) return res.status(400).json({ erreur: 'Champs manquants' });
  const agent = {
    id: id.toUpperCase(), nom: nom.toUpperCase(), prenom,
    poste: poste || '', service: service || '',
    nom_complet: `${prenom} ${nom.toUpperCase()}`
  };
  await pool.query(
    `INSERT INTO agents (id, nom, prenom, poste, service, nom_complet)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (id) DO UPDATE SET nom=$2, prenom=$3, poste=$4, service=$5, nom_complet=$6`,
    [agent.id, agent.nom, agent.prenom, agent.poste, agent.service, agent.nom_complet]
  );
  if (actif !== undefined) {
    await pool.query('UPDATE agents SET actif = $1 WHERE id = $2', [!!actif, agent.id]);
  }
  const { rows } = await pool.query('SELECT * FROM agents ORDER BY nom');
  io.emit('agents-mis-a-jour', rows);
  res.json({ ok: true, agent });
});

app.delete('/api/agents/:id', async (req, res) => {
  await pool.query('DELETE FROM agents WHERE id = $1', [req.params.id.toUpperCase()]);
  const { rows } = await pool.query('SELECT * FROM agents ORDER BY nom');
  io.emit('agents-mis-a-jour', rows);
  res.json({ ok: true });
});

// ── Pointages ──
app.get('/api/pointages', async (req, res) => {
  const cols = req.query.nophoto
    ? 'id, agent_id, nom, prenom, nom_complet, poste, service, date, heure, type, retard, source, timestamp'
    : '*';
  let query = `SELECT ${cols} FROM pointages WHERE 1=1`;
  const params = [];
  if (req.query.date)    { params.push(req.query.date);    query += ` AND date = $${params.length}`; }
  if (req.query.agentId) { params.push(req.query.agentId); query += ` AND agent_id = $${params.length}`; }
  if (req.query.du) { params.push(req.query.du); query += ` AND timestamp >= $${params.length}::date`; }
  if (req.query.au) { params.push(req.query.au); query += ` AND timestamp < ($${params.length}::date + interval '1 day')`; }
  query += ' ORDER BY timestamp DESC';
  const hasDateFilter = req.query.date || req.query.du || req.query.au;
  if (req.query.limit) {
    params.push(Math.min(parseInt(req.query.limit) || 100, 1000));
    query += ` LIMIT $${params.length}`;
    params.push(parseInt(req.query.offset) || 0);
    query += ` OFFSET $${params.length}`;
  } else if (!hasDateFilter) {
    params.push(500);
    query += ` LIMIT $${params.length}`;
  }
  const { rows } = await pool.query(query, params);
  res.json(rows.map(rowToPointage));
});

app.get('/api/pointages/today', async (req, res) => {
  const today = new Date().toLocaleDateString('fr-FR');
  const { rows } = await pool.query(
    'SELECT * FROM pointages WHERE date = $1 ORDER BY timestamp DESC', [today]
  );
  res.json(rows.map(rowToPointage));
});


app.delete('/api/pointages/:id', requireAuth, requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM pointages WHERE id = $1', [req.params.id]);
  io.emit('stats-update');
  res.json({ ok: true });
});

// ── Stats ──
app.get('/api/stats', async (req, res) => {
  const today = new Date().toLocaleDateString('fr-FR');
  const { rows: agents }   = await pool.query('SELECT id, service FROM agents WHERE actif = true');
  const { rows: pointages } = await pool.query(
    'SELECT * FROM pointages WHERE date = $1', [today]
  );
  const agentsAvecSortie = new Set(pointages.filter(p => p.type === 'sortie').map(p => p.agent_id));
  const presents = new Set(pointages.filter(p => p.type === 'entree' && agentsAvecSortie.has(p.agent_id)).map(p => p.agent_id));
  const retards  = pointages.filter(p => {
    if (p.type !== 'entree' || !agentsAvecSortie.has(p.agent_id)) return false;
    const [h, m] = p.heure.split(':').map(Number);
    return h > HEURE_DEBUT || (h === HEURE_DEBUT && m > MINUTE_DEBUT);
  }).length;
  const teletravail = estTeletravailBOSamedi(today);
  const agentsAttendus = agents.filter(a => !(teletravail && a.service === 'Back Office'));
  const presentsAttendus = agentsAttendus.filter(a => presents.has(a.id)).length;
  const { rows: derniers } = await pool.query(
    'SELECT * FROM pointages WHERE date = $1 ORDER BY timestamp DESC LIMIT 5', [today]
  );
  res.json({
    date: today,
    totalAgents: agentsAttendus.length,
    presents: presents.size,
    absents: Math.max(0, agentsAttendus.length - presentsAttendus),
    retards,
    derniersPointages: derniers.map(rowToPointage)
  });
});

// ── Statut du jour pour un agent ──
app.get('/api/statut-jour/:agentId', async (req, res) => {
  const today = new Date().toLocaleDateString('fr-FR');
  const { rows } = await pool.query(
    'SELECT type, heure FROM pointages WHERE agent_id = $1 AND date = $2',
    [req.params.agentId.toUpperCase(), today]
  );
  res.set('Cache-Control', 'no-store');
  const e = rows.find(p => p.type === 'entree');
  res.json({
    aEntree: !!e,
    aSortie: rows.some(p => p.type === 'sortie'),
    heureEntree: e ? e.heure : null
  });
});

// ── Badgeage ──
// Limite par agent (et non par IP) : tous les téléphones sur le WiFi du bureau partagent la même IP publique,
// une limite par IP bloquait les badgeages à l'heure d'arrivée (au-delà de 10 badgeages par minute).
app.post('/api/badger', rateLimit(6, 60_000, req => 'badge:' + String((req.body && req.body.agentId) || req.ip).toUpperCase()), async (req, res) => {
  const { agentId, photo, source } = req.body;
  if (!agentId) return res.status(400).json({ ok: false, erreur: 'ID agent manquant' });
  const typeDemande = req.body.type === 'sortie' ? 'sortie' : (req.body.type === 'entree' ? 'entree' : null);
  const precision = req.body.accuracy != null && !isNaN(parseFloat(req.body.accuracy)) ? parseFloat(req.body.accuracy) : null;
  const journal = (resultat, detail, distance) => pool.query(
    `INSERT INTO tentatives_badge (agent_id, type_demande, resultat, detail, lat, lng, precision_m, distance_m, ip, user_agent)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [String(agentId).toUpperCase(), typeDemande, resultat, detail || null,
     req.body.lat != null ? parseFloat(req.body.lat) : null, req.body.lng != null ? parseFloat(req.body.lng) : null,
     precision, distance != null ? Math.round(distance) : null, req.ip, (req.get('user-agent') || '').slice(0, 300)]
  ).catch(() => {});

  // Validation géolocalisation
  const { lat, lng } = req.body;
  if (lat == null || lng == null) {
    journal('refus_geo_absente');
    return res.status(403).json({
      erreur: 'Localisation requise. Activez le GPS et autorisez la localisation.',
      geoRequired: true
    });
  }
  const distance = distanceMetres(parseFloat(lat), parseFloat(lng), BUREAU_LAT, BUREAU_LNG);
  const marge = precision != null ? Math.min(precision, MARGE_PRECISION_MAX) : 0;
  if (distance - marge > BUREAU_RAYON) {
    journal('refus_hors_zone', `précision ${precision != null ? Math.round(precision) + ' m' : 'inconnue'}`, distance);
    return res.status(403).json({
      erreur: `Vous devez être au bureau pour badger (position à ${Math.round(distance)} m du bureau, précision ${precision != null ? '±' + Math.round(precision) + ' m' : 'inconnue'}).`,
      geoFailed: true,
      distance: Math.round(distance)
    });
  }

  const { rows: agentRows } = await pool.query(
    'SELECT * FROM agents WHERE id = $1', [agentId.toUpperCase()]
  );
  if (!agentRows.length) return res.status(404).json({ erreur: 'Agent non trouvé' });
  const agent = agentRows[0];

  const today = new Date().toLocaleDateString('fr-FR');
  const heure = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

  const { rows: duJour } = await pool.query(
    'SELECT * FROM pointages WHERE agent_id = $1 AND date = $2', [agent.id, today]
  );
  const aEntree = duJour.some(p => p.type === 'entree');
  const aSortie = duJour.some(p => p.type === 'sortie');

  // Départ déjà enregistré → journée terminée, aucun badgeage possible
  if (aSortie) {
    journal('deja_termine', null, distance);
    return res.json({ ok: false, message: "Vous avez déjà enregistré votre départ aujourd'hui. Bonne soirée !" });
  }

  // Idempotence : l'agent redemande une arrivée déjà enregistrée (réponse perdue sur réseau mobile, double appui…)
  // → on confirme l'arrivée existante au lieu d'enregistrer un départ par erreur.
  if (typeDemande === 'entree' && aEntree) {
    const e = duJour.find(p => p.type === 'entree');
    journal('entree_deja_enregistree', e.heure, distance);
    return res.json({ ok: true, dejaEnregistre: true, type: 'entree', retard: e.retard, heure: e.heure,
      agent: { nom: agent.nom, prenom: agent.prenom, nom_complet: agent.nom_complet, poste: agent.poste } });
  }

  // Arrivée déjà enregistrée → prochain badge = départ uniquement
  const type = aEntree ? 'sortie' : 'entree';

  // Protection anti-doublon : délai minimum de 60 s entre entrée et sortie
  if (type === 'sortie') {
    const derniereEntree = duJour.find(p => p.type === 'entree');
    if (derniereEntree) {
      const diffSec = (Date.now() - new Date(derniereEntree.timestamp).getTime()) / 1000;
      if (diffSec < 60) {
        journal('sortie_trop_tot', null, distance);
        return res.status(400).json({
          ok: false,
          message: 'Votre arrivée vient d\'être enregistrée. Réessayez dans quelques instants.'
        });
      }
    }
  }
  const [h, m] = heure.split(':').map(Number);
  const retard = type === 'entree' && (h > HEURE_DEBUT || (h === HEURE_DEBUT && m > MINUTE_DEBUT));
  const pointageId = randomUUID();

  // Photo stockée en base64 dans la DB
  let photoData = null;
  if (photo && photo.startsWith('data:image')) photoData = photo;

  await pool.query(
    `INSERT INTO pointages (id, agent_id, nom, prenom, nom_complet, poste, service, date, heure, type, retard, photo, source, lat, lng, precision_m)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [pointageId, agent.id, agent.nom, agent.prenom,
     agent.nom_complet || `${agent.prenom} ${agent.nom}`,
     agent.poste, agent.service || '', today, heure, type, retard, photoData, source || 'web',
     parseFloat(lat), parseFloat(lng), precision]
  );
  journal('ok_' + type, heure, distance);

  const pointage = {
    id: pointageId, agentId: agent.id, nom: agent.nom, prenom: agent.prenom,
    nom_complet: agent.nom_complet, poste: agent.poste, service: agent.service,
    date: today, heure, type, retard, photo: photoData
  };

  io.emit('nouveau-pointage', pointage);
  io.emit('stats-update');
  envoyerPushPointageAdmin(pointage).catch(e => console.error('Push pointage admin :', e.message));

  res.json({
    ok: true, type, retard, photo: photoData,
    agent: { nom: agent.nom, prenom: agent.prenom, nom_complet: agent.nom_complet, poste: agent.poste },
    heure
  });
});

// ─────────────────────────────────────────
// AUTHENTIFICATION
// ─────────────────────────────────────────

app.post('/api/login', async (req, res) => {
  const { login, password } = req.body;
  const { rows } = await pool.query('SELECT * FROM users WHERE login = $1 AND actif = true', [login]);
  const user = rows[0];
  if (!user || !bcrypt.compareSync(password, user.password))
    return res.status(401).json({ erreur: 'Identifiant ou mot de passe incorrect.' });
  req.session.user = { id: user.id, nom: user.nom, login: user.login, role: user.role };
  res.json({ ok: true, role: user.role, nom: user.nom });
});

app.post('/api/logout', requireAuth, (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', requireAuth, (req, res) => {
  res.json(req.session.user);
});

app.post('/api/changer-mdp', requireAuth, async (req, res) => {
  const { ancien, nouveau } = req.body;
  if (!nouveau || nouveau.length < 6)
    return res.status(400).json({ erreur: 'Minimum 6 caractères requis.' });
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [req.session.user.id]);
  if (!rows.length || !bcrypt.compareSync(ancien, rows[0].password))
    return res.status(401).json({ erreur: 'Ancien mot de passe incorrect.' });
  await pool.query('UPDATE users SET password = $1 WHERE id = $2',
    [bcrypt.hashSync(nouveau, 10), req.session.user.id]);
  res.json({ ok: true });
});

app.get('/api/users', requireAuth, requireAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT id, nom, login, role, actif FROM users');
  res.json(rows);
});

app.post('/api/users', requireAuth, requireAdmin, async (req, res) => {
  const { nom, login, password, role } = req.body;
  if (!login || !password || !nom)
    return res.status(400).json({ erreur: 'Champs manquants.' });
  const { rows } = await pool.query('SELECT id FROM users WHERE login = $1', [login]);
  if (rows.length) return res.status(400).json({ erreur: 'Ce login existe déjà.' });
  await pool.query(
    'INSERT INTO users (id, nom, login, password, role, actif) VALUES ($1,$2,$3,$4,$5,$6)',
    [randomUUID(), nom, login, bcrypt.hashSync(password, 10), role || 'superviseur', true]
  );
  res.json({ ok: true });
});

app.delete('/api/users/:id', requireAuth, requireAdmin, async (req, res) => {
  if (req.session.user.id === req.params.id)
    return res.status(400).json({ erreur: 'Impossible de supprimer votre propre compte.' });
  await pool.query('DELETE FROM users WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

// ─────────────────────────────────────────
// DEMANDES
// ─────────────────────────────────────────

app.post('/api/demandes', rateLimit(5, 60_000), async (req, res) => {
  const { agentId, nom, service, type, dateDebut, dateFin, heure, motif, tel, piecesJointes, source } = req.body;
  if (!agentId || !nom || !type || !dateDebut || !motif)
    return res.status(400).json({ erreur: 'Champs obligatoires manquants.' });

  const demandeId = randomUUID();

  // Pièces jointes stockées en JSONB (base64)
  const pj = Array.isArray(piecesJointes)
    ? piecesJointes.map(p => ({ nom: p.nom, data: p.data }))
    : [];

  await pool.query(
    `INSERT INTO demandes
       (id, agent_id, nom, service, type, date_debut, date_fin, heure, motif, tel,
        pieces_jointes, statut, commentaire, source, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'en_attente','',$12,NOW())`,
    [demandeId, agentId.toUpperCase(), nom, service || '', type, dateDebut,
     dateFin || null, heure || null, motif, tel || '', JSON.stringify(pj), source || 'web']
  );

  const { rows } = await pool.query('SELECT * FROM demandes WHERE id = $1', [demandeId]);
  const demande = rowToDemande(rows[0]);
  io.emit('nouvelle-demande', demande);
  res.json({ ok: true, demande });
});

app.get('/api/demandes', requireAuth, async (req, res) => {
  let query = 'SELECT * FROM demandes WHERE 1=1';
  const params = [];
  if (req.query.statut) { params.push(req.query.statut); query += ` AND statut = $${params.length}`; }
  if (req.query.du) { params.push(req.query.du); query += ` AND date_debut >= $${params.length}`; }
  if (req.query.au) { params.push(req.query.au); query += ` AND date_debut <= $${params.length}`; }
  query += ' ORDER BY created_at DESC';
  if (req.query.limit) {
    params.push(Math.min(parseInt(req.query.limit) || 50, 500));
    query += ` LIMIT $${params.length}`;
    params.push(parseInt(req.query.offset) || 0);
    query += ` OFFSET $${params.length}`;
  }
  const { rows } = await pool.query(query, params);
  res.json(rows.map(rowToDemande));
});

app.patch('/api/demandes/:id', requireAuth, requireAdmin, async (req, res) => {
  const { statut, commentaire } = req.body;
  const { rows } = await pool.query(
    `UPDATE demandes SET statut = COALESCE($1, statut),
       commentaire = COALESCE($2, commentaire),
       traite_par = $3, traite_at = NOW()
     WHERE id = $4 RETURNING *`,
    [statut || null, commentaire !== undefined ? commentaire : null,
     req.session.user.nom, req.params.id]
  );
  if (!rows.length) return res.status(404).json({ erreur: 'Demande introuvable.' });
  const demande = rowToDemande(rows[0]);
  io.emit('demande-mise-a-jour', demande);
  if (statut && statut !== 'en_attente') envoyerPushDemande(demande).catch(() => {});
  res.json({ ok: true, demande });
});

app.delete('/api/demandes/:id', requireAuth, requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM demandes WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

// Saisie manuelle d'une absence/permission par l'admin (directement approuvée)
app.post('/api/admin/demande-manuelle', requireAuth, requireAdmin, async (req, res) => {
  const { agentId, type, dateDebut, dateFin, heure, motif } = req.body;
  if (!agentId || !type || !dateDebut || !motif)
    return res.status(400).json({ erreur: 'Champs obligatoires manquants.' });
  const { rows: ag } = await pool.query('SELECT * FROM agents WHERE id=$1', [agentId.toUpperCase()]);
  if (!ag.length) return res.status(404).json({ erreur: 'Agent introuvable.' });
  const a = ag[0];
  const demandeId = randomUUID();
  await pool.query(
    `INSERT INTO demandes
       (id, agent_id, nom, service, type, date_debut, date_fin, heure, motif,
        statut, commentaire, traite_par, traite_at, source, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'approuve','Saisie manuelle',$10,NOW(),'admin',NOW())`,
    [demandeId, a.id, a.nom_complet || `${a.prenom} ${a.nom}`, a.service,
     type, dateDebut, dateFin || null, heure || null, motif, req.session.user.nom]
  );
  const { rows } = await pool.query('SELECT * FROM demandes WHERE id=$1', [demandeId]);
  res.json({ ok: true, demande: rowToDemande(rows[0]) });
});

// Télécharger une pièce jointe depuis la DB
app.get('/api/demandes/:id/pj/:index', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT pieces_jointes FROM demandes WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ erreur: 'Demande introuvable.' });
  const pj = (rows[0].pieces_jointes || [])[parseInt(req.params.index)];
  if (!pj || !pj.data) return res.status(404).json({ erreur: 'Fichier introuvable.' });
  const base64 = pj.data.replace(/^data:[^;]+;base64,/, '');
  const mimeMatch = pj.data.match(/^data:([^;]+);base64,/);
  const mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
  const buf = Buffer.from(base64, 'base64');
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(pj.nom)}"`);
  res.send(buf);
});

// ── Samedis de télétravail BO : validation manuelle ──
app.get('/api/teletravail', requireAuth, async (req, res) => {
  let query = 'SELECT * FROM teletravail_statuts WHERE 1=1';
  const params = [];
  if (req.query.du) { params.push(req.query.du); query += ` AND date >= $${params.length}`; }
  if (req.query.au) { params.push(req.query.au); query += ` AND date <= $${params.length}`; }
  const { rows } = await pool.query(query, params);
  res.json(rows.map(r => ({ agentId: r.agent_id, date: r.date, statut: r.statut, heureDebut: r.heure_debut, validePar: r.valide_par })));
});

app.post('/api/teletravail', requireAuth, requireAdmin, async (req, res) => {
  const { agentId, date, statut } = req.body;
  if (!agentId || !/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !['present', 'absent', 'absent_justifie'].includes(statut))
    return res.status(400).json({ erreur: 'agentId, date (AAAA-MM-JJ) et statut valides requis.' });
  let heure = null;
  if (statut === 'present') {
    heure = String(req.body.heureDebut || '').trim();
    if (!/^\d{2}:\d{2}$/.test(heure)) return res.status(400).json({ erreur: 'Heure de début requise (HH:MM) pour valider une présence.' });
  }
  await pool.query(
    `INSERT INTO teletravail_statuts (agent_id, date, statut, heure_debut, valide_par, updated_at)
     VALUES ($1,$2,$3,$4,$5,NOW())
     ON CONFLICT (agent_id, date) DO UPDATE SET statut=$3, heure_debut=$4, valide_par=$5, updated_at=NOW()`,
    [String(agentId).toUpperCase(), date, statut, heure, req.session.user.nom || req.session.user.login]
  );
  res.json({ ok: true });
});

app.delete('/api/teletravail/:agentId/:date', requireAuth, requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM teletravail_statuts WHERE agent_id = $1 AND date = $2',
    [req.params.agentId.toUpperCase(), req.params.date]);
  res.json({ ok: true });
});

// ── Justifications manuelles ──
app.get('/api/justifications', requireAuth, async (req, res) => {
  let query = 'SELECT * FROM justifications_manuelles WHERE 1=1';
  const params = [];
  if (req.query.agentId) { params.push(req.query.agentId); query += ` AND agent_id = $${params.length}`; }
  if (req.query.du)      { params.push(req.query.du);      query += ` AND date >= $${params.length}`; }
  if (req.query.au)      { params.push(req.query.au);      query += ` AND date <= $${params.length}`; }
  const { rows } = await pool.query(query, params);
  res.json(rows.map(r => ({ id: r.id, agentId: r.agent_id, date: r.date, type: r.type || 'absence' })));
});

app.post('/api/justifications', requireAuth, requireAdmin, async (req, res) => {
  const { agentId, date } = req.body;
  const type = req.body.type === 'retard' ? 'retard' : 'absence';
  if (!agentId || !date) return res.status(400).json({ erreur: 'agentId et date requis.' });
  // Éviter les doublons
  const { rows: existing } = await pool.query(
    "SELECT id FROM justifications_manuelles WHERE agent_id = $1 AND date = $2 AND COALESCE(type, 'absence') = $3", [agentId, date, type]
  );
  if (existing.length) return res.json({ id: existing[0].id, agentId, date, type });
  const id = randomUUID();
  await pool.query(
    'INSERT INTO justifications_manuelles (id, agent_id, date, type) VALUES ($1, $2, $3, $4)',
    [id, agentId, date, type]
  );
  res.json({ id, agentId, date, type });
});

app.delete('/api/justifications/:id', requireAuth, requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM justifications_manuelles WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

// ─────────────────────────────────────────
// SUPERVISEUR
// ─────────────────────────────────────────

app.get('/api/superviseur/stats', requireSuperviseur, async (req, res) => {
  const today = new Date().toLocaleDateString('fr-FR');
  const { rows: agents }   = await pool.query('SELECT id, service FROM agents WHERE actif = true');
  const { rows: pointages } = await pool.query('SELECT * FROM pointages WHERE date = $1', [today]);
  const avecSortieS = new Set(pointages.filter(p => p.type === 'sortie').map(p => p.agent_id));
  const presents = new Set(pointages.filter(p => p.type === 'entree' && avecSortieS.has(p.agent_id)).map(p => p.agent_id));
  const retards  = pointages.filter(p => {
    if (p.type !== 'entree' || !avecSortieS.has(p.agent_id)) return false;
    const [h, m] = p.heure.split(':').map(Number);
    return h > HEURE_DEBUT || (h === HEURE_DEBUT && m > MINUTE_DEBUT);
  }).length;
  const teletravail = estTeletravailBOSamedi(today);
  const agentsAttendus = agents.filter(a => !(teletravail && a.service === 'Back Office'));
  const presentsAttendus = agentsAttendus.filter(a => presents.has(a.id)).length;
  res.json({ totalAgents: agentsAttendus.length, presents: presents.size, absents: Math.max(0, agentsAttendus.length - presentsAttendus), retards });
});

app.get('/api/superviseur/agents', requireSuperviseur, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM agents WHERE actif = true ORDER BY nom');
  res.json(rows);
});

app.get('/api/superviseur/pointages-today', requireSuperviseur, async (req, res) => {
  const today = new Date().toLocaleDateString('fr-FR');
  const { rows } = await pool.query(
    'SELECT * FROM pointages WHERE date = $1 ORDER BY timestamp DESC', [today]
  );
  res.json(rows.map(rowToPointage));
});

app.get('/api/superviseur/pointages', requireSuperviseur, async (req, res) => {
  let query = 'SELECT * FROM pointages WHERE 1=1';
  const params = [];
  if (req.query.date) { params.push(req.query.date); query += ` AND date = $${params.length}`; }
  query += ' ORDER BY timestamp DESC';
  const { rows } = await pool.query(query, params);
  res.json(rows.map(rowToPointage));
});

app.get('/api/superviseur/demandes', requireSuperviseur, async (req, res) => {
  let query = 'SELECT * FROM demandes WHERE 1=1';
  const params = [];
  if (req.query.statut)  { params.push(req.query.statut);  query += ` AND statut = $${params.length}`; }
  if (req.query.service) { params.push(req.query.service); query += ` AND service = $${params.length}`; }
  query += ' ORDER BY created_at DESC';
  const { rows } = await pool.query(query, params);
  res.json(rows.map(rowToDemande));
});

// ─────────────────────────────────────────
// WEB PUSH
// ─────────────────────────────────────────

async function envoyerPushDemande(demande) {
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) return;
  const { rows: subs } = await pool.query(
    'SELECT id, subscription FROM push_subscriptions WHERE agent_id = $1',
    [demande.agentId]
  );
  if (!subs.length) return;
  const labels = { approuve: '✅ approuvée', refuse: '❌ refusée', acceptee: '✅ acceptée', refusee: '❌ refusée' };
  const label = labels[demande.statut] || demande.statut;
  const payload = JSON.stringify({
    title: 'Décision — Crystal Solutions',
    body: `Votre demande du ${demande.dateDebut} a été ${label}.`
      + (demande.commentaire ? ` "${demande.commentaire}"` : '')
  });
  for (const sub of subs) {
    try {
      await webpush.sendNotification(sub.subscription, payload, { urgency: 'high', TTL: 3600 });
    } catch (e) {
      if (e.statusCode === 410 || e.statusCode === 404) {
        await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id]);
      }
    }
  }
}

// ── Notifications admin : arrivées des agents Back Office ──
const ADMIN_PUSH_ID = '__ADMIN__';

function estAgentBO(agent) {
  return agent.service === 'Back Office' || (!agent.service && (agent.poste || '').includes('Back Office'));
}

// Envoie une notification à tous les appareils admin abonnés ; renvoie le bilan (utile pour le test)
async function envoyerPushAdmin(payloadObj) {
  const bilan = { abonnes: 0, envoyes: 0, erreurs: [] };
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) { bilan.erreurs.push('VAPID non configuré'); return bilan; }
  const { rows: subs } = await pool.query(
    'SELECT id, subscription FROM push_subscriptions WHERE agent_id = $1', [ADMIN_PUSH_ID]
  );
  bilan.abonnes = subs.length;
  const payload = JSON.stringify(payloadObj);
  for (const sub of subs) {
    try {
      await webpush.sendNotification(sub.subscription, payload, { urgency: 'high', TTL: 3600 });
      bilan.envoyes++;
    } catch (e) {
      console.error('Push admin échoué :', e.statusCode, e.body || e.message);
      bilan.erreurs.push(`${e.statusCode || ''} ${e.body || e.message}`.trim());
      if (e.statusCode === 410 || e.statusCode === 404) {
        await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id]);
      }
    }
  }
  return bilan;
}

// Tous les pointages (arrivées et départs, tous services), comme les bannières de la page admin
async function envoyerPushPointageAdmin(pointage) {
  const nom = pointage.nom_complet || `${pointage.prenom} ${pointage.nom}`;
  const entree = pointage.type === 'entree';
  const service = pointage.service || 'Agent';
  await envoyerPushAdmin({
    title: entree
      ? (pointage.retard ? `⚠️ Arrivée en retard — ${service}` : `🟢 Arrivée — ${service}`)
      : `🔴 Départ — ${service}`,
    body: `${nom} a badgé à ${pointage.heure}` + (pointage.retard ? ' (retard)' : ''),
    tag: 'pointage-' + pointage.id,
    url: '/admin'
  });
}

app.post('/api/admin/push/test', requireAuth, requireAdmin, async (req, res) => {
  const bilan = await envoyerPushAdmin({
    title: '🔔 Notification de test',
    body: 'Les notifications de pointage sont bien actives sur cet appareil.',
    tag: 'test-' + Date.now(),
    url: '/admin'
  });
  res.json(bilan);
});

app.post('/api/admin/push/subscribe', requireAuth, requireAdmin, async (req, res) => {
  const { subscription } = req.body;
  if (!subscription || !subscription.endpoint) return res.status(400).json({ erreur: 'Données manquantes.' });
  if (!VAPID_PRIVATE) return res.status(503).json({ erreur: 'Notifications non configurées sur le serveur.' });
  const { rows: existing } = await pool.query(
    "SELECT id FROM push_subscriptions WHERE subscription->>'endpoint' = $1", [subscription.endpoint]
  );
  if (existing.length) {
    await pool.query(
      'UPDATE push_subscriptions SET agent_id = $1, subscription = $2, created_at = NOW() WHERE id = $3',
      [ADMIN_PUSH_ID, JSON.stringify(subscription), existing[0].id]
    );
  } else {
    await pool.query(
      'INSERT INTO push_subscriptions (id, agent_id, subscription) VALUES ($1, $2, $3)',
      [randomUUID(), ADMIN_PUSH_ID, JSON.stringify(subscription)]
    );
  }
  res.json({ ok: true });
});

app.post('/api/admin/push/unsubscribe', requireAuth, requireAdmin, async (req, res) => {
  const { endpoint } = req.body;
  if (endpoint) await pool.query("DELETE FROM push_subscriptions WHERE subscription->>'endpoint' = $1", [endpoint]);
  res.json({ ok: true });
});

app.get('/api/push/vapid-key', (req, res) => {
  res.json({ key: VAPID_PUBLIC });
});

app.post('/api/push/subscribe', async (req, res) => {
  const { agentId, subscription } = req.body;
  if (!agentId || !subscription || !subscription.endpoint)
    return res.status(400).json({ erreur: 'Données manquantes.' });
  const { rows: agentRows } = await pool.query(
    'SELECT id FROM agents WHERE id = $1', [agentId.toUpperCase()]
  );
  if (!agentRows.length) return res.status(404).json({ erreur: 'Agent introuvable.' });
  const endpoint = subscription.endpoint;
  const { rows: existing } = await pool.query(
    "SELECT id FROM push_subscriptions WHERE subscription->>'endpoint' = $1", [endpoint]
  );
  if (existing.length) {
    await pool.query(
      'UPDATE push_subscriptions SET agent_id = $1, subscription = $2, created_at = NOW() WHERE id = $3',
      [agentId.toUpperCase(), JSON.stringify(subscription), existing[0].id]
    );
  } else {
    await pool.query(
      'INSERT INTO push_subscriptions (id, agent_id, subscription) VALUES ($1, $2, $3)',
      [randomUUID(), agentId.toUpperCase(), JSON.stringify(subscription)]
    );
  }
  res.json({ ok: true });
});

// ── Historique de demandes d'un agent (public) ──
app.get('/api/mes-demandes/:agentId', async (req, res) => {
  const agentId = req.params.agentId.toUpperCase();
  const { rows: agentRows } = await pool.query(
    'SELECT id, nom, prenom, nom_complet FROM agents WHERE id = $1', [agentId]
  );
  if (!agentRows.length) return res.status(404).json({ erreur: 'Agent introuvable.' });
  const { rows } = await pool.query(
    `SELECT id, type, date_debut, date_fin, heure, motif, statut, commentaire,
            traite_par, traite_at, created_at
     FROM demandes WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 30`,
    [agentId]
  );
  res.json({
    agent: agentRows[0],
    demandes: rows.map(r => ({
      id: r.id, type: r.type, dateDebut: r.date_debut, dateFin: r.date_fin,
      heure: r.heure, motif: r.motif, statut: r.statut, commentaire: r.commentaire,
      traitePar: r.traite_par, traiteAt: r.traite_at, createdAt: r.created_at
    }))
  });
});

// Stub tunnel-info (pas de tunnel sur Railway — URL publique fixe)
app.get('/api/tunnel-info', (req, res) => {
  const base = process.env.PUBLIC_URL || '';
  res.json({
    badge:    base ? `${base}/badge`    : null,
    demandes: base ? `${base}/demandes` : null,
    actif:    !!base
  });
});

app.get('/api/public-url', requireAuth, (req, res) => {
  const base = process.env.PUBLIC_URL || '';
  res.json({
    urlLocale:   `${base}/demandes`,
    urlPublique: base ? `${base}/demandes` : null,
    tunnel:      !!base
  });
});

// ─────────────────────────────────────────
// PAGES
// ─────────────────────────────────────────
app.get('/login',            (_, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/mes-demandes',    (_, res) => res.sendFile(path.join(__dirname, 'public', 'mes-demandes.html')));
app.get('/badge',            (_, res) => res.sendFile(path.join(__dirname, 'public', 'badge.html')));
app.get('/affichage',        (_, res) => res.sendFile(path.join(__dirname, 'public', 'affichage.html')));
app.get('/demandes',         (_, res) => res.sendFile(path.join(__dirname, 'public', 'demandes.html')));
app.get('/affichage-mobile', (_, res) => res.sendFile(path.join(__dirname, 'public', 'affichage-mobile.html')));
app.get('/superviseur',      (_, res) => res.sendFile(path.join(__dirname, 'public', 'superviseur.html')));
app.get('/admin', requireAuth, (_, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/', (req, res) => req.session && req.session.user ? res.redirect('/admin') : res.redirect('/login'));

// ── WebSocket ──
io.on('connection', (socket) => {
  socket.on('disconnect', () => {});
});

// ── Helpers de conversion lignes DB → objets ──
function rowToPointage(r) {
  // Recalcul dynamique du retard selon HEURE_DEBUT (ignore la valeur stockée)
  let retard = false;
  if (r.type === 'entree' && r.heure) {
    const [h, m] = r.heure.split(':').map(Number);
    retard = h > HEURE_DEBUT || (h === HEURE_DEBUT && m > MINUTE_DEBUT);
  }
  return {
    id: r.id, agentId: r.agent_id, nom: r.nom, prenom: r.prenom,
    nom_complet: r.nom_complet, poste: r.poste, service: r.service,
    date: r.date, heure: r.heure, type: r.type, retard,
    photo: r.photo, source: r.source, timestamp: r.timestamp
  };
}

function rowToDemande(r) {
  return {
    id: r.id, agentId: r.agent_id, nom: r.nom, service: r.service,
    type: r.type, dateDebut: r.date_debut, dateFin: r.date_fin,
    heure: r.heure, motif: r.motif, tel: r.tel,
    piecesJointes: r.pieces_jointes || [],
    statut: r.statut, commentaire: r.commentaire,
    traitePar: r.traite_par, traiteAt: r.traite_at,
    source: r.source, createdAt: r.created_at
  };
}

// ── Démarrage ──
initDB().then(() => {
  server.listen(PORT, () => {
    console.log(`\n  Serveur démarré sur le port ${PORT}`);
    console.log(`  Admin    : /admin`);
    console.log(`  Badge    : /badge`);
    console.log(`  Demandes : /demandes\n`);
  });
}).catch(err => {
  console.error('Erreur initialisation DB:', err.message);
  process.exit(1);
});
