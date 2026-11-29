const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const PART_SIZE = 8 * 1024 * 1024;

function uploadStatus(upload) {
  return {
    uploadId: upload.id,
    partSize: PART_SIZE,
    parts: upload.count,
    received: [...upload.received].sort((a, b) => a - b),
    media: upload.media ?? null
  };
}

function installUploads(app, { auth, stateFor, fit, activate, asyncRoute }) {
  const root = '/api/rooms/:room/upload';

  app.post(root, auth, require('express').json({ limit: '4kb' }), (req, res) => {
    const { name, size, uploadId } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || name.length > 200 ||
        !Number.isSafeInteger(size) || size <= 0) return res.sendStatus(400);
    const state = stateFor(req.room);
    const previous = state.uploads.get(uploadId);
    if (previous) {
      if (previous.name !== name || previous.size !== size) return res.sendStatus(409);
      return res.json(uploadStatus(previous));
    }
    if (uploadId !== undefined) return res.sendStatus(404);
    if (state.uploads.size >= 32 || !fit(state, size)) return res.sendStatus(507);
    const id = randomUUID();
    const file = path.join(state.dir, id);
    fs.closeSync(fs.openSync(file, 'wx', 0o600));
    const upload = { id, name, size, file, count: Math.ceil(size / PART_SIZE),
      received: new Set(), active: new Set() };
    state.uploads.set(id, upload);
    state.sourceBytes += size;
    res.status(201).json(uploadStatus(upload));
  });

  app.get(root + '/:uploadId', auth, (req, res) => {
    const upload = req.room.hls?.uploads.get(req.params.uploadId);
    if (!upload) return res.sendStatus(404);
    res.json(uploadStatus(upload));
  });

  app.put(root + '/:uploadId', auth, asyncRoute(async (req, res) => {
    const state = req.room.hls;
    const upload = state?.uploads.get(req.params.uploadId);
    if (!upload) return res.sendStatus(404);
    const part = Number(req.query.part);
    if (typeof req.query.part !== 'string' || !/^\d+$/.test(req.query.part) ||
        !Number.isInteger(part) || part >= upload.count) return res.sendStatus(400);
    const start = part * PART_SIZE;
    const expected = Math.min(PART_SIZE, upload.size - start);
    if (req.headers['content-length'] !== undefined &&
        Number(req.headers['content-length']) !== expected) return res.sendStatus(400);
    if (upload.active.has(part)) return res.sendStatus(409);
    if (!upload.received.has(part)) {
      const fd = fs.openSync(upload.file, 'r+');
      upload.active.add(part);
      let written = 0;
      try {
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          if (state.closed || !req.isRoomMember()) return res.sendStatus(403);
          if (written + chunk.length > expected) {
            req.resume();
            return res.sendStatus(413);
          }
          let offset = 0;
          while (offset < chunk.length) {
            offset += fs.writeSync(fd, chunk, offset, chunk.length - offset, start + written + offset);
          }
          written += chunk.length;
        }
        if (written !== expected) return res.sendStatus(400);
        upload.received.add(part);
      } finally {
        upload.active.delete(part);
        fs.closeSync(fd);
      }
    } else {
      req.resume();
    }
    if (upload.received.size === upload.count && !upload.media) {
      upload.finalizing ??= activate(req, upload.file, upload.name)
        .finally(() => { upload.finalizing = null; });
      upload.media = await upload.finalizing;
    }
    res.json(uploadStatus(upload));
  }));
}

module.exports = { installUploads };
