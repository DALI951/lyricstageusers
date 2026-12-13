/**
 * LyricStage — Google Drive Backup Folder Web App (Backup / Fallback Plan)
 *
 * Setup (takes ~60 seconds, free, zero OAuth client setup needed):
 *   1. Open https://script.google.com and create a New Project ("LyricStage Drive Backup").
 *   2. Paste this entire file into Code.gs.
 *   3. Set SCRIPT_SECRET below to any strong passphrase/token you choose.
 *   4. Optional: set FOLDER_NAME (default: "LyricStage Backup").
 *   5. Click Deploy -> New deployment -> Web app:
 *        - Execute as: Me
 *        - Who has access: Anyone  (all calls require SCRIPT_SECRET!)
 *   6. Copy the Web App URL (https://script.google.com/macros/s/.../exec) and paste it
 *      plus your SCRIPT_SECRET into LyricStage Settings -> Google Drive Backup Plan!
 */

const SCRIPT_SECRET = 'CHANGE_ME_TO_A_LONG_RANDOM_TOKEN';
const FOLDER_NAME = 'LyricStage Backup';
const SNAPSHOT_FILE = 'lyricstage-sync.json';

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getOrCreateFolder_(parent, name) {
  const it = parent ? parent.getFoldersByName(name) : DriveApp.getFoldersByName(name);
  if (it.hasNext()) return it.next();
  return parent ? parent.createFolder(name) : DriveApp.createFolder(name);
}

function getRoot_() {
  return getOrCreateFolder_(null, FOLDER_NAME);
}

function getMediaFolder_() {
  return getOrCreateFolder_(getRoot_(), 'media');
}

function verifyToken_(token) {
  if (!SCRIPT_SECRET || SCRIPT_SECRET === 'CHANGE_ME_TO_A_LONG_RANDOM_TOKEN') {
    return false;
  }
  return String(token || '').trim() === SCRIPT_SECRET;
}

function doGet(e) {
  const p = (e && e.parameter) || {};
  const action = String(p.action || 'health').toLowerCase();
  if (action === 'health') {
    return jsonOut_({ ok: true, app: 'LyricStage Drive Backup', folder: FOLDER_NAME });
  }
  if (!verifyToken_(p.token)) {
    return jsonOut_({ ok: false, error: 'Unauthorized token' });
  }
  if (action === 'read_snapshot') {
    const root = getRoot_();
    const it = root.getFilesByName(SNAPSHOT_FILE);
    if (!it.hasNext()) {
      return jsonOut_({ ok: true, exists: false, snapshot: null, media: listMedia_() });
    }
    const raw = it.next().getBlob().getDataAsString('UTF-8');
    return jsonOut_({
      ok: true,
      exists: true,
      snapshot: raw ? JSON.parse(raw) : null,
      media: listMedia_(),
    });
  }
  if (action === 'list_media') {
    return jsonOut_({ ok: true, media: listMedia_() });
  }
  if (action === 'download_media') {
    const songId = String(p.songId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const kind = String(p.kind || 'audio') === 'cover' ? 'cover' : 'audio';
    const media = getMediaFolder_();
    const it = media.getFiles();
    while (it.hasNext()) {
      const f = it.next();
      const name = f.getName();
      if (name.indexOf(songId + '__' + kind + '.') === 0) {
        const bytes = f.getBlob().getBytes();
        const ext = name.slice(name.lastIndexOf('.')).toLowerCase();
        return jsonOut_({
          ok: true,
          songId: songId,
          kind: kind,
          ext: ext,
          mimeType: f.getMimeType(),
          sizeBytes: bytes.length,
          dataB64: Utilities.base64Encode(bytes),
        });
      }
    }
    return jsonOut_({ ok: false, error: 'Media not found in Drive folder' });
  }
  return jsonOut_({ ok: false, error: 'Unknown action: ' + action });
}

function doPost(e) {
  let body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return jsonOut_({ ok: false, error: 'Invalid JSON body' });
  }
  if (!verifyToken_(body.token)) {
    return jsonOut_({ ok: false, error: 'Unauthorized token' });
  }
  const action = String(body.action || '').toLowerCase();
  if (action === 'write_snapshot') {
    const root = getRoot_();
    const text = JSON.stringify(body.snapshot || {}, null, 2);
    const it = root.getFilesByName(SNAPSHOT_FILE);
    if (it.hasNext()) {
      it.next().setContent(text);
    } else {
      root.createFile(SNAPSHOT_FILE, text, MimeType.PLAIN_TEXT);
    }
    return jsonOut_({ ok: true, savedAt: Date.now() });
  }
  if (action === 'upload_media') {
    const songId = String(body.songId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const kind = String(body.kind || 'audio') === 'cover' ? 'cover' : 'audio';
    const ext = String(body.ext || (kind === 'cover' ? '.jpg' : '.mp3')).toLowerCase().replace(/[^a-z0-9.]/g, '');
    const mime = String(body.mimeType || (kind === 'cover' ? 'image/jpeg' : 'audio/mpeg'));
    if (!songId || !body.dataB64) {
      return jsonOut_({ ok: false, error: 'Missing songId or dataB64' });
    }
    const bytes = Utilities.base64Decode(String(body.dataB64));
    const media = getMediaFolder_();
    const prefix = songId + '__' + kind + '.';
    const it = media.getFiles();
    while (it.hasNext()) {
      const f = it.next();
      if (f.getName().indexOf(prefix) === 0) {
        f.setTrashed(true);
      }
    }
    const targetName = songId + '__' + kind + (ext.startsWith('.') ? ext : '.' + ext);
    const created = media.createFile(Utilities.newBlob(bytes, mime, targetName));
    return jsonOut_({ ok: true, fileName: targetName, fileId: created.getId(), sizeBytes: bytes.length });
  }
  return jsonOut_({ ok: false, error: 'Unknown action: ' + action });
}

function listMedia_() {
  const media = getMediaFolder_();
  const inv = {};
  const it = media.getFiles();
  while (it.hasNext()) {
    const f = it.next();
    const m = /^([a-zA-Z0-9_-]+)__(audio|cover)(\.[a-z0-9]+)$/i.exec(f.getName());
    if (!m) continue;
    const sid = m[1];
    const kind = m[2].toLowerCase();
    const ext = m[3].toLowerCase();
    if (!inv[sid]) inv[sid] = { hasAudio: false, audioExt: '', audioSizeBytes: 0, hasCover: false, coverExt: '' };
    if (kind === 'audio') {
      inv[sid].hasAudio = true;
      inv[sid].audioExt = ext;
      inv[sid].audioSizeBytes = f.getSize();
    } else {
      inv[sid].hasCover = true;
      inv[sid].coverExt = ext;
    }
  }
  return inv;
}
