// Server chạy trên máy của bạn để mở trang cây thông và cho nút ⚙ Settings
// ghi ảnh / nhạc / lời chúc thẳng vào thư mục này.
// Không cần cài thư viện nào: chỉ cần Node.js. Chạy: node server.js
// Server chỉ nghe ở 127.0.0.1 nên máy khác trong mạng không truy cập được.

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { exec } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = path.join(ROOT, "config.json");
const PHOTO_DIR = path.join(ROOT, "assets", "photos");
const MUSIC_DIR = path.join(ROOT, "assets", "music");
const HOST = "127.0.0.1";
const START_PORT = Number(process.env.PORT) || 3000;
const MAX_UPLOAD = 60 * 1024 * 1024; // 60 MB

const PHOTO_EXT = [".jpg", ".jpeg", ".png", ".webp", ".gif"];
const MUSIC_EXT = [".mp3", ".m4a", ".ogg", ".wav", ".aac"];

const DEFAULT_CONFIG = {
  recipient: "You",
  wish: "Wishing you a warm and joyful Christmas.",
  signature: "— With love",
  leafColor: "#20c268",
  music: "assets/music/song1_yihuik.mp3",
  photos: [],
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".aac": "audio/aac",
  ".glb": "model/gltf-binary",
};

// ---------- helpers ----------
const sortNames = (a, b) => a.localeCompare(b, undefined, { numeric: true });

async function listFiles(dir, exts) {
  await fs.mkdir(dir, { recursive: true });
  const names = await fs.readdir(dir);
  return names.filter((n) => exts.includes(path.extname(n).toLowerCase())).sort(sortNames);
}

function cleanName(raw, exts) {
  const base = path.basename(String(raw || "")).normalize("NFC");
  const ext = path.extname(base).toLowerCase();
  if (!exts.includes(ext)) return null;
  const stem = base
    .slice(0, -ext.length)
    .replace(/[^\p{L}\p{N}._ -]+/gu, "_")
    .replace(/^[.\s]+/, "")
    .trim()
    .slice(0, 80);
  return (stem || "file") + ext;
}

async function uniqueName(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, -ext.length);
  let candidate = name;
  for (let i = 2; ; i++) {
    try {
      await fs.access(path.join(dir, candidate));
      candidate = `${stem} (${i})${ext}`;
    } catch {
      return candidate;
    }
  }
}

function insideDir(dir, name) {
  const full = path.resolve(dir, name);
  return full.startsWith(dir + path.sep) ? full : null;
}

function isHexColor(v) {
  return typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);
}

async function readConfig() {
  let saved = {};
  try {
    saved = JSON.parse(await fs.readFile(CONFIG_FILE, "utf8"));
  } catch {}
  const cfg = { ...DEFAULT_CONFIG };
  for (const k of ["recipient", "wish", "signature", "music"])
    if (typeof saved[k] === "string") cfg[k] = saved[k];
  if (isHexColor(saved.leafColor)) cfg.leafColor = saved.leafColor;

  // Ảnh: giữ thứ tự đã lưu, bỏ ảnh đã bị xoá, thêm ảnh mới được chép tay vào thư mục
  const onDisk = await listFiles(PHOTO_DIR, PHOTO_EXT);
  const savedOrder = Array.isArray(saved.photos)
    ? saved.photos.map((p) => path.basename(String(p)))
    : [];
  const kept = savedOrder.filter((n) => onDisk.includes(n));
  const added = onDisk.filter((n) => !kept.includes(n));
  cfg.photos = [...kept, ...added].map((n) => `assets/photos/${n}`);

  const songs = await listFiles(MUSIC_DIR, MUSIC_EXT);
  if (cfg.music && !songs.includes(path.basename(cfg.music))) cfg.music = songs[0] ? `assets/music/${songs[0]}` : "";
  return { cfg, songs };
}

async function writeConfig(cfg) {
  await fs.writeFile(CONFIG_FILE, JSON.stringify(cfg, null, 2) + "\n", "utf8");
}

function send(res, status, body, type = "application/json; charset=utf-8") {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_UPLOAD) {
        reject(Object.assign(new Error("File quá lớn (tối đa 60 MB)"), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// Chỉ nhận yêu cầu ghi từ chính trang này (chặn trang web lạ gửi lén)
function sameOrigin(req) {
  const origin = req.headers.origin;
  return !origin || origin === `http://${req.headers.host}`;
}

// ---------- API ----------
async function handleApi(req, res, url) {
  if (req.method !== "GET" && !sameOrigin(req)) return send(res, 403, { error: "Forbidden" });

  if (url.pathname === "/api/config" && req.method === "GET") {
    const { cfg, songs } = await readConfig();
    await writeConfig(cfg);
    return send(res, 200, { ...cfg, songs, editable: true });
  }

  if (url.pathname === "/api/config" && req.method === "POST") {
    const body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
    const { cfg, songs } = await readConfig();
    for (const k of ["recipient", "wish", "signature"])
      if (typeof body[k] === "string") cfg[k] = body[k].slice(0, 500);
    if (isHexColor(body.leafColor)) cfg.leafColor = body.leafColor;
    if (body.music === "") cfg.music = "";
    else if (typeof body.music === "string" && songs.includes(path.basename(body.music)))
      cfg.music = `assets/music/${path.basename(body.music)}`;
    if (Array.isArray(body.photos)) {
      const onDisk = cfg.photos.map((p) => path.basename(p));
      const order = body.photos.map((p) => path.basename(String(p))).filter((n) => onDisk.includes(n));
      const rest = onDisk.filter((n) => !order.includes(n));
      cfg.photos = [...order, ...rest].map((n) => `assets/photos/${n}`);
    }
    await writeConfig(cfg);
    return send(res, 200, { ...cfg, songs, editable: true });
  }

  const upload = { "/api/photos": [PHOTO_DIR, PHOTO_EXT, "photos"], "/api/music": [MUSIC_DIR, MUSIC_EXT, "music"] }[url.pathname];
  if (upload) {
    const [dir, exts, folder] = upload;
    if (req.method === "POST") {
      const name = cleanName(url.searchParams.get("name"), exts);
      if (!name) return send(res, 400, { error: "Định dạng file không hỗ trợ" });
      const data = await readBody(req);
      await fs.mkdir(dir, { recursive: true });
      const finalName = await uniqueName(dir, name);
      await fs.writeFile(path.join(dir, finalName), data);
      console.log(`+ Đã thêm assets/${folder}/${finalName}`);
      return send(res, 200, { path: `assets/${folder}/${finalName}` });
    }
    if (req.method === "DELETE") {
      const full = insideDir(dir, path.basename(url.searchParams.get("name") || ""));
      if (!full || !exts.includes(path.extname(full).toLowerCase()))
        return send(res, 400, { error: "Tên file không hợp lệ" });
      await fs.rm(full, { force: true });
      console.log(`- Đã xoá assets/${folder}/${path.basename(full)}`);
      return send(res, 200, { ok: true });
    }
  }

  return send(res, 404, { error: "Not found" });
}

const CACHEABLE_EXT = new Set([".glb", ".mp3", ".m4a", ".ogg", ".wav", ".aac", ".jpg", ".jpeg", ".png", ".webp", ".gif", ".svg"]);
const COMPRESS_EXT = new Set([".html", ".js", ".css", ".json", ".glb", ".svg"]);

// ---------- static files ----------
async function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith("/")) rel += "index.html";
  const full = path.resolve(ROOT, "." + rel);
  if (full !== ROOT && !full.startsWith(ROOT + path.sep)) return send(res, 403, "Forbidden", "text/plain");
  if (path.basename(full).startsWith(".") || rel.includes("/node_modules/") || full === path.join(ROOT, "server.js"))
    return send(res, 404, "Not found", "text/plain");
  try {
    const stat = await fs.stat(full);
    if (!stat.isFile()) throw new Error("not a file");
    const ext = path.extname(full).toLowerCase();
    const type = MIME[ext] || "application/octet-stream";
    const cacheControl = CACHEABLE_EXT.has(ext) ? "public, max-age=86400" : "no-store";
    const range = req.headers.range && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (range) {
      // cho phép tua nhạc
      const start = range[1] ? Number(range[1]) : 0;
      const end = range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
      const fh = await fs.open(full);
      const buf = Buffer.alloc(Math.max(0, end - start + 1));
      await fh.read(buf, 0, buf.length, start);
      await fh.close();
      res.writeHead(206, {
        "Content-Type": type,
        "Content-Range": `bytes ${start}-${end}/${stat.size}`,
        "Accept-Ranges": "bytes",
        "Content-Length": buf.length,
        "Cache-Control": cacheControl,
      });
      return res.end(buf);
    }
    const raw = await fs.readFile(full);
    const acceptGzip = /\bgzip\b/i.test(req.headers["accept-encoding"] || "");
    if (acceptGzip && COMPRESS_EXT.has(ext) && raw.length > 1024) {
      const gz = await new Promise((resolve, reject) =>
        zlib.gzip(raw, { level: 6 }, (err, out) => (err ? reject(err) : resolve(out)))
      );
      res.writeHead(200, {
        "Content-Type": type,
        "Content-Encoding": "gzip",
        "Content-Length": gz.length,
        "Vary": "Accept-Encoding",
        "Cache-Control": cacheControl,
      });
      return res.end(gz);
    }
    res.writeHead(200, { "Content-Type": type, "Content-Length": raw.length, "Accept-Ranges": "bytes", "Cache-Control": cacheControl });
    res.end(raw);
  } catch {
    send(res, 404, "Not found", "text/plain");
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || HOST}`);
  try {
    if (url.pathname.startsWith("/api/")) await handleApi(req, res, url);
    else await serveStatic(req, res, url);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) send(res, err.status || 500, { error: err.message || "Lỗi server" });
  }
});

function openBrowser(url) {
  if (process.env.NO_OPEN) return;
  const cmd =
    process.platform === "win32" ? `start "" "${url}"` : process.platform === "darwin" ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

function listen(port) {
  server.once("error", (err) => {
    if (err.code === "EADDRINUSE" && port < START_PORT + 20) listen(port + 1);
    else {
      console.error("Không mở được server:", err.message);
      process.exit(1);
    }
  });
  server.listen(port, HOST, () => {
    const url = `http://localhost:${port}`;
    console.log("");
    console.log("  🎄 Cây thông đang chạy tại: " + url);
    console.log("  Bấm nút ⚙ trên trang để đổi ảnh, nhạc, lời chúc.");
    console.log("  Đóng cửa sổ này (hoặc Ctrl+C) để tắt.");
    console.log("");
    openBrowser(url);
  });
}

listen(START_PORT);
