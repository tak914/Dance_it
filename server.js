const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const selfsigned = require('selfsigned');

const PORT = 3443;
const PUBLIC_DIR = path.join(__dirname, 'public');
const VIDEOS_DIR = path.join(PUBLIC_DIR, 'videos');

if (!fs.existsSync(VIDEOS_DIR)) {
  fs.mkdirSync(VIDEOS_DIR, { recursive: true });
}

function getLocalIP() {
  const interfaces = os.networkInterfaces();
  const candidates = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        candidates.push({ name, address: iface.address });
      }
    }
  }
  const wifi = candidates.find((c) => /wi-?fi|wlan/i.test(c.name));
  if (wifi) return wifi.address;
  const nonVirtual = candidates.find((c) => !c.address.startsWith('192.168.56.'));
  return (nonVirtual || candidates[0])?.address || 'localhost';
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml'
};

async function start() {
  const localIP = getLocalIP();
  const attrs = [{ name: 'commonName', value: localIP }];
  const pems = await selfsigned.generate(attrs, { days: 365, keySize: 2048 });

  const server = https.createServer(
    { key: pems.private, cert: pems.cert },
    async (req, res) => {
      let urlPath;
      try {
        urlPath = decodeURIComponent(req.url.split('?')[0]);
      } catch {
        res.writeHead(400);
        res.end('Bad request');
        return;
      }

      if (urlPath === '/api/info') {
        const controlUrl = `https://${localIP}:${PORT}/control.html`;
        const qrDataUrl = await QRCode.toDataURL(controlUrl, { width: 240, margin: 1 });
        const videos = fs.existsSync(VIDEOS_DIR)
          ? fs.readdirSync(VIDEOS_DIR).filter((f) => /\.(mp4|webm)$/i.test(f))
          : [];

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ controlUrl, qrDataUrl, videos }));
        return;
      }

      const safePath = urlPath === '/' ? '/tv.html' : urlPath;
      const filePath = path.join(PUBLIC_DIR, path.normalize(safePath).replace(/^(\.\.[/\\])+/, ''));

      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const stat = fs.statSync(filePath);

      // Soporte de Range requests para streaming fluido de video
      if (req.headers.range && (ext === '.mp4' || ext === '.webm')) {
        const [startStr, endStr] = req.headers.range.replace(/bytes=/, '').split('-');
        const start = parseInt(startStr, 10);
        const end = endStr ? parseInt(endStr, 10) : stat.size - 1;
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Content-Type': contentType
        });
        const stream = fs.createReadStream(filePath, { start, end });
        res.on('close', () => stream.destroy());
        stream.on('error', () => { if (!res.headersSent) res.writeHead(500); res.end(); });
        stream.pipe(res);
        return;
      }

      res.writeHead(200, {
        'Content-Length': stat.size,
        'Content-Type': contentType
      });
      const stream = fs.createReadStream(filePath);
      res.on('close', () => stream.destroy());
      stream.on('error', () => { if (!res.headersSent) res.writeHead(500); res.end(); });
      stream.pipe(res);
    }
  );

  const wss = new WebSocketServer({ server });
  const tvClients = new Set();
  const controllers = new Map();
  let nextPlayerId = 1;

  function broadcastToTV(payload) {
    const msg = JSON.stringify(payload);
    for (const tv of tvClients) {
      if (tv.readyState === 1) tv.send(msg);
    }
  }

  function broadcastToControllers(payload) {
    const msg = JSON.stringify(payload);
    for (const ctrl of controllers.keys()) {
      if (ctrl.readyState === 1) ctrl.send(msg);
    }
  }

  wss.on('connection', (ws) => {
    let role = null;
    let playerId = null;

    ws.on('message', (raw) => {
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        return;
      }

      if (data.type === 'register') {
        role = data.role;
        if (role === 'tv') {
          tvClients.add(ws);
          const list = Array.from(controllers.values()).map(({ id, name, color }) => ({
            id,
            name,
            color
          }));
          ws.send(JSON.stringify({ type: 'players', players: list }));
        } else if (role === 'controller') {
          const colors = ['#ff2e93', '#00e5ff', '#ffe600', '#7dff00'];
          playerId = `p${nextPlayerId++}`;
          const color = colors[(controllers.size) % colors.length];
          const name = (data.name || `Jugador ${controllers.size + 1}`).slice(0, 18);
          controllers.set(ws, { id: playerId, name, color });
          ws.send(JSON.stringify({ type: 'assigned', id: playerId, name, color }));
          broadcastToTV({ type: 'player_joined', player: { id: playerId, name, color } });
        }
        return;
      }

      if (data.type === 'motion' && role === 'controller' && playerId) {
        broadcastToTV({
          type: 'motion',
          playerId,
          intensity: data.intensity,
          ax: data.ax,
          ay: data.ay,
          az: data.az
        });
      } else if ((data.type === 'confirm' || data.type === 'pause_toggle' || data.type === 'nav' || data.type === 'restart_song' || data.type === 'quit_song' || data.type === 'coach') && role === 'controller' && playerId) {
        broadcastToTV({ ...data, playerId });
      } else if (
        (data.type === 'confirm_request' || data.type === 'game_start' || data.type === 'game_paused' || data.type === 'game_end') &&
        role === 'tv'
      ) {
        broadcastToControllers(data);
      }
    });

    ws.on('close', () => {
      if (role === 'tv') {
        tvClients.delete(ws);
      } else if (role === 'controller' && controllers.has(ws)) {
        const info = controllers.get(ws);
        controllers.delete(ws);
        broadcastToTV({ type: 'player_left', playerId: info.id });
      }
    });
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`\n🕺 Dance It corriendo!`);
    console.log(`📺 Pantalla TV (en esta PC): https://localhost:${PORT}/tv.html`);
    console.log(`📱 Control (en el celular): https://${localIP}:${PORT}/control.html\n`);
  });
}

start();
