// Session logic: locations, bag labels, bag sessions, enrollment of operator phones.
// worker.js does the login checks. A handler here gets the checked identity in its context.
import { sha256Hex } from '../public/jpeg.js';

// Headers for each API answer: no cache, no use inside a frame, no referrer.
const API_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
export const json = (body, status = 200, headers = {}) =>
  Response.json(body, { status, headers: { ...API_HEADERS, ...headers } });

// Each refusal has a short code. The screens translate the code. The text here is the English form.
export const ERRORS = {
  cross_site: 'Request from a different site refused.',
  not_found: 'Not found.',
  server: 'Server error.',
  mod_login: 'Moderator login required.',
  op_none: 'This phone has no session. Scan the code on the moderator screen.',
  op_removed: 'The moderator removed this phone from the bag.',
  op_closed: 'This bag is closed.',
  body_size: 'Request body: JSON of 4096 bytes or less, with a length header.',
  body_json: 'Request body: a JSON object.',
  location_code: 'Location code: 2 to 6 capital letters or digits. The first is a letter.',
  location_name: 'Location name: 1 to 80 characters.',
  location_used: 'This location code is in use.',
  location_unknown: 'Location not found.',
  count: 'Count: 1 to 200.',
  label: 'This is not a valid bag label.',
  material: 'Material: shredded, crosscut or torn.',
  bag_unknown: 'Bag not found. Only a printed label works.',
  mod_has_bag: 'You have an open bag. Close it first.',
  bag_open: 'A different moderator has this bag open.',
  reopen_reason: 'This bag was closed before. Write a reason (10 characters or more) to open it again.',
  open_race: 'This bag or this moderator already has an open session.',
  no_bag: 'You have no open bag.',
  force_reason: 'Force close: write a reason of 10 characters or more.',
  blocked: 'Close is blocked.',
  tray: 'Confirm that the source tray is empty.',
  phone_unknown: 'Phone not found in this session.',
  code: 'This code is not valid. Scan the code on the moderator screen again.',
  name: 'Name: 1 to 40 characters.',
  phone_id: 'Phone ID is not valid.',
  phone_holds: 'This phone holds photos of a different bag. Join that bag first.',
  photo_hash: 'Photo: the SHA-256 is not valid.',
  photo_size: 'Photo: a file of 1 byte to 64 MB, with a length header.',
  photo_pixels: 'Photo: 48 MP or more.',
  wrong_bag: 'This photo is from a different bag.',
  archive: 'The archive did not confirm the photo.',
  photo_unknown: 'Photo not found in the open bag.',
  review: 'Review: a photo of the open bag and a decision (approved or rejected).',
};
export class Refusal extends Error {
  constructor(status, code, extra = {}) { super(ERRORS[code]); this.status = status; this.code = code; this.extra = extra; }
}
const refuse = (status, code, extra) => { throw new Refusal(status, code, extra); };
export const refusal = (status, code, extra = {}) => json({ error: ERRORS[code], code, ...extra }, status);

// Contents of a bag: "shredded" is paper in strips, "crosscut" is paper in small pieces, "torn" is paper torn by hand.
// The list lives here only. The database has no rule for it (migration 0006).
export const MATERIALS = ['shredded', 'crosscut', 'torn'];
export const OPERATOR_COOKIE = '__Host-op';
const CODE_LIFE_MS = 120_000;   // a one-time enrollment code works for 2 minutes
const MIN_PIXELS = 48e6;        // camera specification: 48 MP or more
const MAX_PHOTO_BYTES = 64 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 1024 * 1024;
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

const hash = text => sha256Hex(new TextEncoder().encode(text));
const randomToken = bytes => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes))))
  .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

// Check character of a bag label (Luhn mod 36 over the letters and digits).
// It finds each single wrong character and most swaps of two neighbor characters.
export function checkChar(text) {
  let factor = 2, sum = 0;
  for (const c of [...text.replace(/[^0-9A-Z]/g, '')].reverse()) {
    const addend = factor * ALPHABET.indexOf(c);
    factor = factor === 2 ? 1 : 2;
    sum += Math.floor(addend / 36) + (addend % 36);
  }
  return ALPHABET[(36 - (sum % 36)) % 36];
}

// Bag label: location code, bag ID, check character. Example: L01-B000123-K.
export const bagLabel = (location, bag) => `${location}-${bag}-${checkChar(location + bag)}`;
export function parseLabel(label) {
  const m = /^([A-Z][A-Z0-9]{1,5})-(B\d{6})-([0-9A-Z])$/.exec(String(label));
  return m && checkChar(m[1] + m[2]) === m[3] ? { location: m[1], bag: m[2] } : null;
}

// Folder of one bag in the archive. A location whose code starts with TEST is a trial location:
// its files go under test/, where the lock rule of the archive does not apply, so they can be deleted.
const bagFolder = (location, bag) => `${location.startsWith('TEST') ? 'test' : 'locations'}/${location}/bags/${bag}`;
// Small copies of the photos for the check screen of the moderator. They are a help to look at, not a record:
// they stay outside the locked part of the archive.
const previewFolder = (location, bag) => `preview/${bagFolder(location, bag)}`;
const hex = buffer => Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2, '0')).join('');
// The archive stores a file only if its name is free. A stored file never changes.
const WRITE_ONCE = { etagDoesNotMatch: '*' };

// One line in the append-only event record.
const event = (db, at, session, actor, type, detail = null) =>
  db.prepare('INSERT INTO events (at, session_id, actor, type, detail) VALUES (?, ?, ?, ?, ?)')
    .bind(at, session, actor, type, detail && JSON.stringify(detail));

const openSession = (db, moderator) => db.prepare(
  `SELECT s.id, s.bag_id, b.location_code, s.material, s.opened_at
   FROM sessions s JOIN bags b ON b.id = s.bag_id WHERE s.moderator = ? AND s.closed_at IS NULL`).bind(moderator).first();
const mustHaveOpen = async (db, moderator) => (await openSession(db, moderator)) ?? refuse(409, 'no_bag');

// Bag whose photos a moderator reads. With no label: the open bag of this moderator. With a label: each bag that exists,
// to look at only. "mine" is false for a bag that this moderator does not have open. Such a look goes into the event
// record (who, which bag, when), one line per hour. The decision endpoint does not use this: it needs the own open bag.
// A screen loads many photos at the same time, and many Worker instances answer. Each instance keeps the time of
// its last try, so it asks the database one time per hour. The database writes the line only if it has none of the
// last hour.
// ponytail: the database looks at the newest 300 lines only (no index on this table). More than 300 lines in one
// hour can give a second line. Add an index on (type, actor, at) if that matters.
const viewed = new Map();   // "moderator label" -> time of the last try of this instance
async function bagToView(db, moderator, label, now) {
  const own = await openSession(db, moderator);
  if (label === null) return own ? { ...own, mine: true } : refuse(409, 'no_bag');
  const bag = parseLabel(label);
  if (!bag) refuse(400, 'label');
  if (own && own.bag_id === bag.bag && own.location_code === bag.location) return { ...own, mine: true };
  if (!await db.prepare('SELECT 1 FROM bags WHERE id = ? AND location_code = ?').bind(bag.bag, bag.location).first()) refuse(404, 'bag_unknown');
  const key = `${moderator} ${label}`, at = Date.parse(now);
  if (!(at - viewed.get(key) < 3_600_000)) {
    viewed.set(key, at);
    // A write that the database refuses stops the answer: no look without its record.
    await db.prepare(
      `INSERT INTO events (at, session_id, actor, type, detail) SELECT ?1, NULL, ?2, 'view', ?3
       WHERE NOT EXISTS (SELECT 1 FROM events WHERE id > (SELECT MAX(id) FROM events) - 300
                           AND type = 'view' AND actor = ?2 AND detail = ?3 AND at > ?4)`)
      .bind(now, moderator, JSON.stringify({ bag: label }), new Date(at - 3_600_000).toISOString()).run()
      .catch(e => { viewed.delete(key); throw e; });
  }
  return { bag_id: bag.bag, location_code: bag.location, mine: false };
}

// Phones of one session. The counters come from the enrollment row: the database keeps them (migration 0002).
// "silent" is the number of full minutes since the last report of the phone.
const phonesOf = async (db, session, now) => (await db.prepare(
  `SELECT rowid AS id, operator_name AS name, enrolled_at, done_at, removed_at, images, verified, flagged, approved, rejected, flags_open,
     queue_len AS queue, seen_at
   FROM enrollments WHERE session_id = ? ORDER BY enrolled_at, rowid`).bind(session).all()).results
  .map(({ seen_at, ...p }) => ({ ...p, silent: seen_at ? Math.max(0, Math.floor((Date.parse(now) - Date.parse(seen_at)) / 60000)) : null }));

// Reasons that block a normal close. An empty list means that the close rule holds:
// each phone is Done, no phone holds a photo, each image record is verified,
// and each photo that an operator kept after a quality warning has a decision of the moderator.
const blockersOf = phones => [
  ...phones.filter(p => !p.removed_at && !p.done_at).map(p => ({ kind: 'not_done', name: p.name })),
  ...phones.filter(p => p.queue > 0).map(p => ({ kind: 'queue', name: p.name, count: p.queue })),
  ...phones.filter(p => p.images > p.verified).map(p => ({ kind: 'not_verified', name: p.name, count: p.images - p.verified })),
  ...phones.filter(p => p.flags_open > 0).map(p => ({ kind: 'review', name: p.name, count: p.flags_open })),
];

// Manifest: one JSON file in the bag folder, written when a session of the bag closes. It holds the session record,
// and the phones and image records of the bag up to that moment: this session and each earlier session of the bag.
// A reader can check the bag folder with the newest manifest and needs no access to the database.
// The earlier sessions are in it because a decision of the moderator can change a photo record of an earlier session.
const UP_TO = `(SELECT o.id FROM sessions o JOIN sessions s ON s.bag_id = o.bag_id WHERE s.id = ?1 AND o.opened_at <= s.opened_at)`;
async function writeManifest(env, db, id) {
  const [[s], phones, images] = (await db.batch([
    db.prepare(
      `SELECT s.id AS session, b.location_code AS location, s.bag_id AS bag, s.material, s.moderator, s.opened_at, s.closed_at, s.close_type, s.force_reason
       FROM sessions s JOIN bags b ON b.id = s.bag_id WHERE s.id = ? AND s.closed_at IS NOT NULL`).bind(id),
    db.prepare(
      `SELECT rowid AS phone, session_id AS session, phone_id, operator_name AS name, enrolled_at, done_at, removed_at,
         images, verified, flagged, approved, rejected, queue_len AS left_on_phone
       FROM enrollments WHERE session_id IN ${UP_TO} ORDER BY enrolled_at, rowid`).bind(id),
    // ponytail: all image records of the bag in one read. Page the read if a bag passes about 5000 photos.
    db.prepare(
      `SELECT i.sha256, i.session_id AS session, i.bytes, i.width, i.height, i.captured_at, i.created_at, i.verified_at, i.state, i.flagged, i.blur_score, i.clipped, i.dark,
         i.review, i.reviewed_by, i.reviewed_at, e.rowid AS phone
       FROM images i JOIN enrollments e ON e.token_hash = i.token_hash WHERE i.session_id IN ${UP_TO} ORDER BY i.created_at, i.sha256`).bind(id),
  ])).map(r => r.results);
  if (!s) return false;
  const file = JSON.stringify({ format: 2, label: bagLabel(s.location, s.bag), ...s, phones, images }, null, 1);
  const key = `${bagFolder(s.location, s.bag)}/manifest-${s.session}.json`;
  // A write that the archive refuses is not a failure if the file is there from an earlier try.
  await env.ARCHIVE.put(key, file, { onlyIf: WRITE_ONCE, httpMetadata: { contentType: 'application/json' } })
    .catch(async e => { if (!await env.ARCHIVE.head(key)) throw e; });
  await db.prepare('UPDATE sessions SET manifest_at = ? WHERE id = ?').bind(new Date().toISOString(), id).run();
  return true;
}

const reportQueue = (db, operator, queue, now) =>
  db.prepare('UPDATE enrollments SET queue_len = ?, seen_at = ? WHERE token_hash = ?').bind(queue, now, operator.token_hash);

// Session of the operator phone that sent the request, from its cookie. Null if there is none.
export async function operatorFor(request, db) {
  const m = new RegExp(`(?:^|;\\s*)${OPERATOR_COOKIE}=([A-Za-z0-9_-]{43})(?:;|$)`).exec(request.headers.get('Cookie') ?? '');
  return m && db.prepare(
    `SELECT e.token_hash, e.session_id, e.operator_name AS name, e.done_at, e.removed_at, e.verified,
       s.closed_at, s.material, s.bag_id, b.location_code
     FROM enrollments e JOIN sessions s ON s.id = e.session_id JOIN bags b ON b.id = s.bag_id
     WHERE e.token_hash = ?`).bind(await hash(m[1])).first();
}

// One entry per endpoint: "METHOD /path". A path that is not in this table does not exist.
// /api/mod/ needs a moderator login, /api/op/ needs an operator phone session. worker.js checks both.
export const routes = {
  'GET /api/mod/whoami': ({ moderator }) => ({ email: moderator.email, amr: moderator.amr ?? null }),

  'GET /api/mod/locations': async ({ db }) =>
    ({ locations: (await db.prepare('SELECT code, name FROM locations ORDER BY code').all()).results }),

  'POST /api/mod/locations': async ({ db, body, moderator, now }) => {
    const code = String(body.code ?? ''), name = String(body.name ?? '').trim();
    if (!/^[A-Z][A-Z0-9]{1,5}$/.test(code)) refuse(400, 'location_code');
    if (!name || name.length > 80) refuse(400, 'location_name');
    if (await db.prepare('SELECT 1 FROM locations WHERE code = ?').bind(code).first()) refuse(409, 'location_used');
    await db.batch([
      db.prepare('INSERT INTO locations (code, name, created_at) VALUES (?, ?, ?)').bind(code, name, now),
      event(db, now, null, moderator.email, 'location', { code, name }),
    ]);
    return { code, name };
  },

  // Makes new bags for a label sheet. A bag ID is unique in the full project.
  // Only a bag from this endpoint can be opened, so a label that nobody printed does not work.
  'POST /api/mod/bags': async ({ db, body, moderator, now }) => {
    const location = String(body.location ?? ''), count = body.count;
    if (!Number.isInteger(count) || count < 1 || count > 200) refuse(400, 'count');
    if (!await db.prepare('SELECT 1 FROM locations WHERE code = ?').bind(location).first()) refuse(404, 'location_unknown');
    const [made] = await db.batch([
      db.prepare(
        `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?1)
         INSERT INTO bags (id, location_code, created_at)
         SELECT printf('B%06d', (SELECT COALESCE(MAX(CAST(SUBSTR(id, 2) AS INTEGER)), 0) FROM bags) + n), ?2, ?3 FROM seq
         RETURNING id`).bind(count, location, now),
      event(db, now, null, moderator.email, 'labels', { location, count }),
    ]);
    return { labels: made.results.map(r => bagLabel(location, r.id)).sort() };
  },

  // Overview of the bags of one location: state of each bag (new, open, closed, forced) and its photo counts.
  'GET /api/mod/bags': async ({ db, url }) => {
    const location = url.searchParams.get('location') ?? '';
    const [bags, sessions] = (await db.batch([
      db.prepare('SELECT id FROM bags WHERE location_code = ? ORDER BY id').bind(location),
      db.prepare(
        `SELECT s.bag_id, s.moderator, s.opened_at, s.closed_at, s.close_type,
           COALESCE(SUM(e.images), 0) AS images, COALESCE(SUM(e.verified), 0) AS verified, COALESCE(SUM(e.flagged), 0) AS flagged
         FROM sessions s JOIN bags b ON b.id = s.bag_id LEFT JOIN enrollments e ON e.session_id = s.id
         WHERE b.location_code = ? GROUP BY s.id ORDER BY s.opened_at`).bind(location),
    ])).map(r => r.results);
    // Image records of closed sessions that are not verified. A photo that reached the archive in a later session
    // of the same bag does not count. The read runs only if a counter shows such a record.
    const missing = !sessions.some(s => s.closed_at && s.images > s.verified) ? [] : (await db.prepare(
      `SELECT s.bag_id, COUNT(DISTINCT i.sha256) AS n
       FROM enrollments e JOIN sessions s ON s.id = e.session_id JOIN bags b ON b.id = s.bag_id
         JOIN images i ON i.session_id = s.id AND i.token_hash = e.token_hash AND i.state <> 'verified'
       WHERE b.location_code = ? AND s.closed_at IS NOT NULL AND e.images > e.verified
         AND NOT EXISTS (SELECT 1 FROM sessions o JOIN images v ON v.session_id = o.id AND v.sha256 = i.sha256
                         WHERE o.bag_id = s.bag_id AND v.state = 'verified')
       GROUP BY s.bag_id`).bind(location).all()).results;
    // The last session of a bag gives its state and its time. The counts are the sums of all its sessions.
    const of = Map.groupBy(sessions, s => s.bag_id);
    return { bags: bags.map(({ id }) => {
      const all = of.get(id) ?? [], last = all.at(-1);
      return {
        label: bagLabel(location, id),
        state: !last ? 'new' : !last.closed_at ? 'open' : last.close_type === 'forced' ? 'forced' : 'closed',
        moderator: last?.moderator ?? null, at: last ? last.closed_at ?? last.opened_at : null, sessions: all.length,
        photos: all.reduce((n, s) => n + s.verified, 0), flagged: all.reduce((n, s) => n + s.flagged, 0),
        missing: missing.find(m => m.bag_id === id)?.n ?? 0,
      };
    }) };
  },

  // Contents of one bag, for the open form. They are set when the bag opens the first time and never change.
  // "material" is null for a bag that was never opened.
  'GET /api/mod/bag': async ({ db, url }) => {
    const bag = parseLabel(url.searchParams.get('label'));
    if (!bag) refuse(400, 'label');
    const found = await db.prepare(
      `SELECT (SELECT material FROM sessions WHERE bag_id = b.id ORDER BY opened_at LIMIT 1) AS material
       FROM bags b WHERE b.id = ? AND b.location_code = ?`).bind(bag.bag, bag.location).first();
    if (!found) refuse(404, 'bag_unknown');
    return { label: bagLabel(bag.location, bag.bag), material: found.material };
  },

  // Open session of this moderator with its phones, for the moderator screen. The screen polls it.
  'GET /api/mod/session': async ({ db, moderator, now }) => {
    const s = await openSession(db, moderator.email);
    if (!s) return { session: null };
    const phones = await phonesOf(db, s.id, now);
    // Photo counts of the whole bag, with each earlier session of it: the check screen shows those photos too.
    // ponytail: the sums of the phone counters. A photo that reached the archive in two sessions counts two times.
    const photos = await db.prepare(
      `SELECT COALESCE(SUM(verified), 0) AS verified, COALESCE(SUM(approved), 0) AS approved, COALESCE(SUM(rejected), 0) AS rejected
       FROM enrollments WHERE session_id IN (SELECT id FROM sessions WHERE bag_id = ?)`).bind(s.bag_id).first();
    return { session: { id: s.id, label: bagLabel(s.location_code, s.bag_id), material: s.material, opened_at: s.opened_at, phones, photos, blockers: blockersOf(phones) } };
  },

  'POST /api/mod/session': async ({ db, env, body, moderator, now }) => {
    const bag = parseLabel(body.label);
    if (!bag) refuse(400, 'label');
    const state = await db.prepare(
      `SELECT (SELECT COUNT(*) FROM bags WHERE id = ?1 AND location_code = ?2) AS known,
              (SELECT material FROM sessions WHERE bag_id = ?1 ORDER BY opened_at LIMIT 1) AS material,
              (SELECT COUNT(*) FROM sessions WHERE bag_id = ?1 AND closed_at IS NULL) AS open,
              (SELECT COUNT(*) FROM sessions WHERE bag_id = ?1 AND closed_at IS NOT NULL) AS closed,
              (SELECT COUNT(*) FROM sessions WHERE moderator = ?3 AND closed_at IS NULL) AS mine`)
      .bind(bag.bag, bag.location, moderator.email).first();
    if (!state.known) refuse(404, 'bag_unknown');
    // The contents of a bag are set when it opens the first time. A later opening takes them over:
    // the request cannot change them.
    const material = state.material ?? body.material;
    if (!MATERIALS.includes(material)) refuse(400, 'material');
    if (state.mine) refuse(409, 'mod_has_bag');
    if (state.open) refuse(409, 'bag_open');
    const reason = String(body.reason ?? '').trim();
    if (state.closed && reason.length < 10)
      refuse(409, 'reopen_reason', { needs_reason: true, material });
    const id = crypto.randomUUID();
    try {
      await db.batch([
        db.prepare('INSERT INTO sessions (id, bag_id, material, moderator, opened_at) VALUES (?, ?, ?, ?, ?)')
          .bind(id, bag.bag, material, moderator.email, now),
        event(db, now, id, moderator.email, state.closed ? 'reopen' : 'open', state.closed ? { reason } : null),
      ]);
    } catch (e) {
      // Two requests at the same time: the unique indexes of the database refuse the second one.
      if (/constraint/i.test(e.message)) refuse(409, 'open_race');
      throw e;
    }
    // A close whose manifest write failed left a closed session with no manifest file. Write it now.
    for (const old of (await db.prepare('SELECT id FROM sessions WHERE closed_at IS NOT NULL AND manifest_at IS NULL LIMIT 2').all()).results)
      await writeManifest(env, db, old.id).catch(e => console.error('manifest', old.id, e));
    return { id, label: bagLabel(bag.location, bag.bag) };
  },

  'POST /api/mod/session/close': async ({ db, env, body, moderator, now }) => {
    const s = await mustHaveOpen(db, moderator.email);
    const blockers = blockersOf(await phonesOf(db, s.id, now));
    const reason = String(body.force_reason ?? '').trim(), forced = reason !== '';
    if (forced && reason.length < 10) refuse(400, 'force_reason');
    if (!forced && blockers.length) refuse(409, 'blocked', { blockers });
    if (!forced && body.tray_empty !== true) refuse(400, 'tray');
    await db.batch([
      db.prepare('UPDATE sessions SET closed_at = ?, close_type = ?, force_reason = ? WHERE id = ? AND closed_at IS NULL')
        .bind(now, forced ? 'forced' : 'normal', forced ? reason : null, s.id),
      event(db, now, s.id, moderator.email, forced ? 'force close' : 'close', forced ? { reason, blockers } : null),
    ]);
    // The close is final at this point. A manifest write that fails does not undo it: the next open writes the file.
    const manifest = await writeManifest(env, db, s.id).catch(e => { console.error('manifest', s.id, e); return false; });
    return { closed: true, forced, manifest };
  },

  // Photos of the open bag that are in the archive, newest first, for the check screen. The screen polls it.
  // The list holds the photos of each session of the bag: after a bag opens again, the earlier photos are in it.
  // A photo that reached the archive in two sessions shows one time, with the values of its newest record:
  // a photo that came again has no decision, so the moderator decides it again. "at" is the time of this list:
  // "approve all" covers only the photos up to it.
  // With "label" the list is of that bag, for each moderator, to look at only: "mine" tells the screen if this
  // moderator has the bag open and can decide its photos.
  'GET /api/mod/photos': async ({ db, url, moderator, now }) => {
    const s = await bagToView(db, moderator.email, url.searchParams.get('label'), now);
    // ponytail: all photos of the bag in one read. Page the read if a bag passes about 2000 photos.
    const photos = (await db.prepare(
      `SELECT i.sha256 AS sha, e.operator_name AS name, MAX(i.verified_at) AS at, i.bytes, i.width, i.height, i.flagged, i.review
       FROM images i JOIN enrollments e ON e.token_hash = i.token_hash
       WHERE i.session_id IN (SELECT id FROM sessions WHERE bag_id = ?) AND i.state = 'verified'
       GROUP BY i.sha256 ORDER BY at DESC, sha`).bind(s.bag_id).all()).results;
    return { label: bagLabel(s.location_code, s.bag_id), mine: s.mine, at: now, photos };
  },

  // One photo of the open bag of this moderator, or of the bag that "label" names: the small copy from the phone
  // (size=preview) or the stored file (size=full).
  // The image records of the bag decide which file a moderator can read. A photo of a different bag gives "not found".
  'GET /api/mod/photo': async ({ db, env, url, moderator, now }) => {
    const s = await bagToView(db, moderator.email, url.searchParams.get('label'), now);
    const sha = url.searchParams.get('sha') ?? '';
    const known = /^[0-9a-f]{64}$/.test(sha)
      && await db.prepare('SELECT 1 FROM images WHERE sha256 = ?2 AND session_id IN (SELECT id FROM sessions WHERE bag_id = ?1) LIMIT 1')
        .bind(s.bag_id, sha).first();
    const folder = (url.searchParams.get('size') === 'full' ? bagFolder : previewFolder)(s.location_code, s.bag_id);
    const file = known && await env.ARCHIVE.get(`${folder}/${sha}.jpg`);
    if (!file) refuse(404, 'photo_unknown');
    // The browser of the moderator can keep the file for one hour. No shared cache keeps it.
    return new Response(file.body, { headers: {
      ...API_HEADERS, 'Cache-Control': 'private, max-age=3600', 'Content-Type': 'image/jpeg',
      'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `inline; filename="${sha}.jpg"`,
    } });
  },

  // Decision of the moderator: one photo ({ sha, decision }), or "approved" for each photo of the list that has
  // no decision and no flag ({ all: true, until }). A flagged photo always needs its own decision.
  // A rejected photo stays in the archive. The decision is in the image record, the event record and the manifest.
  // It covers the photos of each session of the open bag, so the moderator can decide a photo from before a reopen.
  // The screen names the bag whose photos it shows ("label"). If that is not the open bag of this moderator, the
  // decision is refused: a screen that shows a different bag cannot decide photos of the open bag.
  'POST /api/mod/photo/review': async ({ db, body, moderator, now }) => {
    const s = await mustHaveOpen(db, moderator.email);
    const label = bagLabel(s.location_code, s.bag_id);
    if (body.label !== undefined && body.label !== label) refuse(409, 'wrong_bag', { bag: label });
    const set = `UPDATE images SET review = ?1, reviewed_by = ?2, reviewed_at = ?3
                 WHERE state = 'verified' AND session_id IN (SELECT id FROM sessions WHERE bag_id = ?4)`;
    if (body.all === true) {
      if (typeof body.until !== 'string') refuse(400, 'review');
      const done = await db.prepare(`${set} AND review IS NULL AND flagged = 0 AND verified_at <= ?5 RETURNING sha256`)
        .bind('approved', moderator.email, now, s.bag_id, body.until).all();
      return { reviewed: new Set(done.results.map(r => r.sha256)).size };
    }
    if (!['approved', 'rejected'].includes(body.decision)) refuse(400, 'review');
    const done = await db.prepare(`${set} AND sha256 = ?5 RETURNING review`)
      .bind(body.decision, moderator.email, now, s.bag_id, String(body.sha)).all();
    if (!done.results.length) refuse(404, 'photo_unknown');
    return { reviewed: 1, review: done.results[0].review };
  },

  // New one-time code for the QR code on the moderator screen. Only one code is valid at a time.
  'POST /api/mod/enroll-code': async ({ db, moderator, now }) => {
    const s = await mustHaveOpen(db, moderator.email);
    const code = randomToken(16), expires_at = new Date(Date.parse(now) + CODE_LIFE_MS).toISOString();
    await db.batch([
      db.prepare('DELETE FROM enroll_codes WHERE session_id = ? AND used_at IS NULL').bind(s.id),
      db.prepare('INSERT INTO enroll_codes (code_hash, session_id, expires_at) VALUES (?, ?, ?)').bind(await hash(code), s.id, expires_at),
    ]);
    return { code, expires_at };
  },

  'POST /api/mod/phone/remove': async ({ db, body, moderator, now }) => {
    const s = await mustHaveOpen(db, moderator.email);
    const phone = await db.prepare(
      'UPDATE enrollments SET removed_at = ?1 WHERE rowid = ?2 AND session_id = ?3 AND removed_at IS NULL RETURNING operator_name AS name')
      .bind(now, Number.isInteger(body.id) ? body.id : -1, s.id).first();
    if (!phone) refuse(404, 'phone_unknown');
    await event(db, now, s.id, moderator.email, 'remove', { phone: body.id, name: phone.name }).run();
    return { removed: true };
  },

  // Public endpoint. Changes a one-time code into the session of one phone.
  'POST /api/enroll': async ({ db, body, now }) => {
    const code = String(body.code ?? ''), phone = String(body.phone ?? '');
    // The name goes into the record and onto the moderator screen: one line, no control characters.
    const name = String(body.name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!/^[A-Za-z0-9_-]{22}$/.test(code)) refuse(403, 'code');
    if (!name || name.length > 40) refuse(400, 'name');
    if (!/^[A-Za-z0-9-]{8,64}$/.test(phone)) refuse(400, 'phone_id');
    // A phone that holds photos of one bag must not join a different bag: its photos could not reach their bag.
    // The phone names the bag of its photos. This check does not use up the code.
    if (body.holds !== undefined) {
      const target = await db.prepare(
        `SELECT b.location_code, s.bag_id FROM enroll_codes c JOIN sessions s ON s.id = c.session_id JOIN bags b ON b.id = s.bag_id
         WHERE c.code_hash = ?`).bind(await hash(code)).first();
      if (target && bagLabel(target.location_code, target.bag_id) !== body.holds)
        refuse(409, 'phone_holds', { bag: String(body.holds).slice(0, 20) });
    }
    // One statement uses up the code. If two phones send the same code, only the first gets a session.
    const used = await db.prepare(
      `UPDATE enroll_codes SET used_at = ?1 WHERE code_hash = ?2 AND used_at IS NULL AND expires_at > ?1
         AND session_id IN (SELECT id FROM sessions WHERE closed_at IS NULL) RETURNING session_id`)
      .bind(now, await hash(code)).first();
    if (!used) refuse(403, 'code');
    // The phone keeps the token in a cookie that page code cannot read. The database keeps only its hash.
    const token = randomToken(32);
    await db.batch([
      // The same phone joins this session again: its new session reports the photos that it holds.
      db.prepare('UPDATE enrollments SET queue_len = 0 WHERE session_id = ? AND phone_id = ?').bind(used.session_id, phone),
      db.prepare('INSERT INTO enrollments (token_hash, session_id, phone_id, operator_name, enrolled_at) VALUES (?, ?, ?, ?, ?)')
        .bind(await hash(token), used.session_id, phone, name, now),
      event(db, now, used.session_id, `operator:${name}`, 'enroll', { phone }),
    ]);
    return json({ enrolled: true }, 200, { 'Set-Cookie': `${OPERATOR_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=86400` });
  },

  // The capture screen polls this. With "queue" the phone reports how many photos it holds:
  // the moderator screen shows the number, and the close rule uses it.
  'GET /api/op/session': async ({ db, url, operator, now }) => {
    const queue = Number(url.searchParams.get('queue') ?? NaN);
    if (Number.isInteger(queue) && queue >= 0) await reportQueue(db, operator, queue, now).run();
    return {
      label: bagLabel(operator.location_code, operator.bag_id), material: operator.material,
      name: operator.name, done: operator.done_at !== null, verified: operator.verified,
    };
  },

  'POST /api/op/done': async ({ db, body, operator, now }) => {
    const done = body.done === true;
    await db.batch([
      db.prepare('UPDATE enrollments SET done_at = ? WHERE token_hash = ?').bind(done ? now : null, operator.token_hash),
      ...(Number.isInteger(body.queue) && body.queue >= 0 ? [reportQueue(db, operator, body.queue, now)] : []),
      event(db, now, operator.session_id, `operator:${operator.name}`, done ? 'done' : 'not done'),
    ]);
    return { done };
  },

  // Small copy of a photo (about 1280 pixels wide) that the phone made, for the check screen of the moderator.
  // It goes before the photo. The moderator sees it only if the photo with the same SHA-256 reaches this bag.
  // The first small copy for a photo stays: a different phone of the bag cannot put its own picture in its place.
  // ponytail: the server does not compare the small copy with the photo. The check screen has "Full size" for that.
  'PUT /api/op/preview': async ({ request, env, url, operator }) => {
    const sha = url.searchParams.get('sha') ?? '', bytes = Number(request.headers.get('Content-Length') ?? NaN);
    if (!/^[0-9a-f]{64}$/.test(sha)) refuse(400, 'photo_hash');
    if (!(Number.isInteger(bytes) && bytes >= 1 && bytes <= MAX_PREVIEW_BYTES)) refuse(bytes > MAX_PREVIEW_BYTES ? 413 : 411, 'photo_size');
    const label = bagLabel(operator.location_code, operator.bag_id);
    if (url.searchParams.get('bag') !== label) refuse(409, 'wrong_bag', { bag: label });
    await env.ARCHIVE.put(`${previewFolder(operator.location_code, operator.bag_id)}/${sha}.jpg`, request.body,
      { onlyIf: WRITE_ONCE, httpMetadata: { contentType: 'image/jpeg' } });
    return { stored: true };
  },

  // Photo upload. The request body is the JPEG file. The address carries the values that the phone computed:
  // sha (SHA-256 of the file), bag (label of the bag of this photo), w and h (pixel size), taken (capture time),
  // left (photos that stay on the phone after this one), and the quality numbers: blur (sharpness score),
  // clipped and dark (share of pure white and of pure black), flag (the operator kept the photo after a warning).
  // The archive checks the body against the SHA-256 and refuses a body that differs. It never overwrites a file.
  // Then the Worker reads the stored file data back and compares it. Only after that the photo is "verified",
  // and only that answer lets the phone delete its copy.
  'PUT /api/op/photo': async ({ request, env, url, db, operator, now }) => {
    const q = url.searchParams, sha = q.get('sha') ?? '';
    const bytes = Number(request.headers.get('Content-Length') ?? NaN);
    const width = Number(q.get('w')), height = Number(q.get('h')), left = Number(q.get('left') ?? 0);
    const taken = /^\d{4}:\d\d:\d\d \d\d:\d\d:\d\d$/.test(q.get('taken') ?? '') ? q.get('taken') : null;
    if (!/^[0-9a-f]{64}$/.test(sha)) refuse(400, 'photo_hash');
    if (!(Number.isInteger(bytes) && bytes >= 1 && bytes <= MAX_PHOTO_BYTES)) refuse(bytes > MAX_PHOTO_BYTES ? 413 : 411, 'photo_size');
    // ponytail: the pixel size comes from the phone. The Worker does not parse the JPEG header of the stream.
    if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 && width < 65536 && height < 65536
      && width * height >= MIN_PIXELS)) refuse(400, 'photo_pixels');
    // A photo goes only into the bag in which it was taken. A phone that joined bag B cannot put a photo of bag A into B.
    const label = bagLabel(operator.location_code, operator.bag_id);
    if (q.get('bag') !== label) refuse(409, 'wrong_bag', { bag: label });

    // The quality numbers are records, not checks. A value that is missing or out of range counts as "not measured".
    const measured = (name, max) => { const v = Number(q.get(name) ?? NaN); return v >= 0 && v <= max ? v : null; };
    await db.prepare(
      `INSERT OR IGNORE INTO images (session_id, sha256, token_hash, bytes, width, height, captured_at, blur_score, clipped, dark, flagged, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
      .bind(operator.session_id, sha, operator.token_hash, bytes, width, height, taken,
        measured('blur', 255), measured('clipped', 1), measured('dark', 1), q.get('flag') === '1' ? 1 : 0, now).run();

    // A repeated upload of the same file finds the name in use and stores nothing.
    // The answer of the write does not decide: the read below does, for a new file and for a repeated one.
    const key = `${bagFolder(operator.location_code, operator.bag_id)}/${sha}.jpg`;
    await env.ARCHIVE.put(key, request.body, { sha256: sha, onlyIf: WRITE_ONCE, httpMetadata: { contentType: 'image/jpeg' } })
      .catch(e => console.error('archive write', key, e));
    const stored = await env.ARCHIVE.head(key).catch(e => console.error('archive read', key, e));
    if (!stored || stored.size !== bytes || !stored.checksums.sha256 || hex(stored.checksums.sha256) !== sha) refuse(502, 'archive');

    // The record changes only while the session is open, so the manifest of a closed session stays complete.
    const [, , state] = await db.batch([
      db.prepare(
        `UPDATE images SET state = 'verified', verified_at = ?1 WHERE session_id = ?2 AND sha256 = ?3 AND state <> 'verified'
           AND EXISTS (SELECT 1 FROM sessions WHERE id = ?2 AND closed_at IS NULL)`).bind(now, operator.session_id, sha),
      reportQueue(db, operator, Number.isInteger(left) && left >= 0 ? left : 0, now),
      db.prepare('SELECT state, (SELECT verified FROM enrollments WHERE token_hash = ?3) AS count FROM images WHERE session_id = ?1 AND sha256 = ?2')
        .bind(operator.session_id, sha, operator.token_hash),
    ]);
    if (state.results[0]?.state !== 'verified') refuse(401, 'op_closed', { ended: 'closed' });
    // "count": photos of this phone in the archive, for the count on its screen.
    return { verified: true, sha, count: state.results[0].count };
  },
};

// Body of a POST request as an object. The size limit keeps a large body out of memory.
export async function readJson(request) {
  const length = Number(request.headers.get('Content-Length') ?? NaN);
  if (!(length <= 4096)) refuse(length > 4096 ? 413 : 411, 'body_size');
  const value = await request.json().catch(() => null);
  return value && typeof value === 'object' && !Array.isArray(value) ? value : refuse(400, 'body_json');
}
