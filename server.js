import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import nodemailer from 'nodemailer';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, 'dist');
const host = '0.0.0.0';
const port = Number(process.env.PORT) || 3000;

const DEFAULT_WHATSAPP_NUMBER = '529982685242';
const DEFAULT_CONTACT_EMAIL = 'contacto@testidiomas.com';
const MAX_BODY_BYTES = 32 * 1024;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX = 5;

const rateLimitStore = new Map();

const specialtyLabels = {
  'turismo-corto': 'Turismo Fundamental · Curso Corto (1 módulo)',
  turismo: 'Hospitalidad y Turismo · Ruta Completa (6 módulos)',
  negocios: 'Negocios y Administración (7 módulos)',
  gastronomia: 'Gastronomía (6 módulos)',
  medicina: 'Medicina y Salud (9 módulos)',
  multiple: 'Más de una especialidad / Por definir'
};

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8'
};

function normalizeWhatsappNumber(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return DEFAULT_WHATSAPP_NUMBER;
  if (digits.length === 10) return `52${digits}`;
  if (digits.length >= 11 && digits.length <= 15) return digits;
  return DEFAULT_WHATSAPP_NUMBER;
}

function getContactEmail() {
  const raw = String(process.env.CONTACT_TO_EMAIL || '').trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) ? raw : DEFAULT_CONTACT_EMAIL;
}

function getPublicConfig() {
  return {
    whatsappNumber: normalizeWhatsappNumber(process.env.WHATSAPP_NUMBER),
    contactEmail: getContactEmail()
  };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function isRateLimited(ip) {
  const now = Date.now();
  const entry = rateLimitStore.get(ip);

  if (!entry || now > entry.resetAt) {
    rateLimitStore.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return false;
  }

  entry.count += 1;
  return entry.count > RATE_LIMIT_MAX;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    const chunks = [];

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        const err = new Error('PAYLOAD_TOO_LARGE');
        err.statusCode = 413;
        req.destroy(err);
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        const err = new Error('INVALID_JSON');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', reject);
  });
}

const DEFAULT_GODADDY_EMAIL_GATEWAY = 'http://127.0.0.1:2525/api/email/send';

async function sendViaGoDaddyGateway({ toEmail, replyTo, subject, textBody, htmlBody }) {
  const gatewayUrl = String(
    process.env.GODADDY_EMAIL_GATEWAY_URL || DEFAULT_GODADDY_EMAIL_GATEWAY
  ).trim();
  const emailFrom = String(process.env.EMAIL_FROM || '').trim();

  const payload = {
    to: [toEmail],
    replyTo,
    subject,
    text: textBody,
    html: htmlBody
  };

  if (emailFrom) {
    payload.from = emailFrom;
  }

  let response;
  try {
    response = await fetch(gatewayUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });
  } catch (err) {
    return {
      ok: false,
      unreachable: true,
      code: err?.cause?.code || err?.code,
      message: err?.message || String(err)
    };
  }

  const rawText = await response.text();
  let parsed = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : null;
  } catch {
    parsed = null;
  }

  if (response.ok && parsed?.success !== false) {
    return {
      ok: true,
      messageId: parsed?.messageId || null
    };
  }

  return {
    ok: false,
    unreachable: false,
    status: response.status,
    body: parsed || rawText.slice(0, 500)
  };
}

function createSmtpTransporter() {
  const smtpHost = String(process.env.SMTP_HOST || '').trim();
  const smtpUser = String(process.env.SMTP_USER || '').trim();
  const smtpPass = String(process.env.SMTP_PASS || '').trim();
  const smtpPort = Number(process.env.SMTP_PORT) || 465;

  const missing = [];
  if (!smtpHost) missing.push('SMTP_HOST');
  if (!smtpUser) missing.push('SMTP_USER');
  if (!smtpPass) missing.push('SMTP_PASS');

  if (missing.length > 0) {
    return { transporter: null, missing };
  }

  const secureEnv = String(process.env.SMTP_SECURE || '').trim().toLowerCase();
  const secure =
    secureEnv === 'true' ? true : secureEnv === 'false' ? false : smtpPort === 465;

  const transporter = nodemailer.createTransport({
    host: smtpHost,
    port: smtpPort,
    secure,
    auth: {
      user: smtpUser,
      pass: smtpPass
    },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000
  });

  return { transporter, smtpUser, missing: [] };
}

async function handleContactSubmit(req, res) {
  const ip = getClientIp(req);
  if (isRateLimited(ip)) {
    sendJson(res, 429, {
      ok: false,
      error: 'Has enviado varias solicitudes recientes. Por favor intenta de nuevo en unos minutos.'
    });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    if (err.statusCode === 413) {
      sendJson(res, 413, { ok: false, error: 'La solicitud excede el tamaño permitido.' });
      return;
    }
    sendJson(res, 400, { ok: false, error: 'Formato de datos inválido.' });
    return;
  }

  // Honeypot antispam: responde éxito silencioso sin enviar correo
  if (body && String(body.website || '').trim()) {
    sendJson(res, 200, { ok: true });
    return;
  }

  const organizacion = String(body?.organizacion || '').trim().slice(0, 200);
  const giro = String(body?.giro || '').trim().slice(0, 200);
  const contacto = String(body?.contacto || '').trim().slice(0, 200);
  const participantes = Number.parseInt(String(body?.participantes || ''), 10);
  const correo = String(body?.correo || '').trim().slice(0, 200);
  const telefono = String(body?.telefono || '').trim().slice(0, 40);
  const especialidadKey = String(body?.especialidad || '').trim().slice(0, 60);
  const comentarios = String(body?.comentarios || '').trim().slice(0, 2000);
  const privacidad = Boolean(body?.privacidad);

  if (
    !organizacion ||
    !contacto ||
    !Number.isFinite(participantes) ||
    participantes < 1 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo) ||
    !telefono ||
    !privacidad
  ) {
    sendJson(res, 400, {
      ok: false,
      error: 'Por favor complete todos los campos obligatorios con información válida.'
    });
    return;
  }

  const toEmail = getContactEmail();
  const especialidadLabel = specialtyLabels[especialidadKey] || especialidadKey || 'No especificada';
  const subject = `Nueva solicitud de propuesta · ${organizacion} (${participantes} participantes)`;

  const textBody = [
    'Nueva solicitud desde la landing de TEST Idiomas',
    '------------------------------------------------',
    `Organización / Empresa: ${organizacion}`,
    `Giro o sector: ${giro || 'No especificado'}`,
    `Persona de contacto: ${contacto}`,
    `Número de participantes: ${participantes}`,
    `Correo electrónico: ${correo}`,
    `Teléfono / WhatsApp: ${telefono}`,
    `Especialidad de interés: ${especialidadLabel}`,
    `Comentarios: ${comentarios || 'Sin comentarios adicionales'}`
  ].join('\n');

  const htmlBody = `
    <div style="font-family: Arial, sans-serif; color: #1B2A2F; max-width: 600px; line-height: 1.5;">
      <h2 style="color: #0B5C66; margin-bottom: 16px;">Nueva solicitud de propuesta · TEST Idiomas</h2>
      <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
        <tr><td style="padding: 8px; border-bottom: 1px solid #EADFCF; font-weight: bold;">Organización / Empresa</td><td style="padding: 8px; border-bottom: 1px solid #EADFCF;">${escapeHtml(organizacion)}</td></tr>
        <tr><td style="padding: 8px; border-bottom: 1px solid #EADFCF; font-weight: bold;">Giro o sector</td><td style="padding: 8px; border-bottom: 1px solid #EADFCF;">${escapeHtml(giro || 'No especificado')}</td></tr>
        <tr><td style="padding: 8px; border-bottom: 1px solid #EADFCF; font-weight: bold;">Persona de contacto</td><td style="padding: 8px; border-bottom: 1px solid #EADFCF;">${escapeHtml(contacto)}</td></tr>
        <tr><td style="padding: 8px; border-bottom: 1px solid #EADFCF; font-weight: bold;">Participantes</td><td style="padding: 8px; border-bottom: 1px solid #EADFCF;">${escapeHtml(participantes)}</td></tr>
        <tr><td style="padding: 8px; border-bottom: 1px solid #EADFCF; font-weight: bold;">Correo electrónico</td><td style="padding: 8px; border-bottom: 1px solid #EADFCF;"><a href="mailto:${escapeHtml(correo)}">${escapeHtml(correo)}</a></td></tr>
        <tr><td style="padding: 8px; border-bottom: 1px solid #EADFCF; font-weight: bold;">Teléfono / WhatsApp</td><td style="padding: 8px; border-bottom: 1px solid #EADFCF;">${escapeHtml(telefono)}</td></tr>
        <tr><td style="padding: 8px; border-bottom: 1px solid #EADFCF; font-weight: bold;">Especialidad</td><td style="padding: 8px; border-bottom: 1px solid #EADFCF;">${escapeHtml(especialidadLabel)}</td></tr>
        <tr><td style="padding: 8px; font-weight: bold; vertical-align: top;">Comentarios</td><td style="padding: 8px; white-space: pre-wrap;">${escapeHtml(comentarios || 'Sin comentarios adicionales')}</td></tr>
      </table>
    </div>
  `;

  const preferredTransport = String(process.env.EMAIL_TRANSPORT || '').trim().toLowerCase();

  if (preferredTransport !== 'smtp') {
    const gatewayResult = await sendViaGoDaddyGateway({
      toEmail,
      replyTo: correo,
      subject,
      textBody,
      htmlBody
    });

    if (gatewayResult.ok) {
      console.log(
        `[contact] Solicitud enviada vía GoDaddy Email Gateway a ${toEmail} (${organizacion}) messageId=${gatewayResult.messageId || 'n/a'}`
      );
      sendJson(res, 200, { ok: true });
      return;
    }

    if (!gatewayResult.unreachable) {
      console.error('[contact] Error en GoDaddy Email Gateway:', {
        status: gatewayResult.status,
        body: gatewayResult.body
      });
      sendJson(res, 500, {
        ok: false,
        error: 'No se pudo enviar el correo en este momento. Intente nuevamente más tarde.'
      });
      return;
    }

    console.warn('[contact] GoDaddy Email Gateway no disponible localmente, intentando SMTP:', {
      code: gatewayResult.code,
      message: gatewayResult.message
    });
  }

  const { transporter, smtpUser, missing } = createSmtpTransporter();
  if (!transporter) {
    console.error(`[contact] Servicio de correo no disponible. Faltan variables SMTP: ${missing.join(', ')}`);
    sendJson(res, 503, {
      ok: false,
      error: 'El servicio de correo aún no está configurado en el servidor.'
    });
    return;
  }

  const fromEmail = String(process.env.SMTP_FROM || '').trim() || `"TEST Idiomas Web" <${smtpUser}>`;

  try {
    await transporter.sendMail({
      from: fromEmail,
      to: toEmail,
      replyTo: correo,
      subject,
      text: textBody,
      html: htmlBody
    });

    console.log(`[contact] Solicitud enviada vía SMTP a ${toEmail} (${organizacion})`);
    sendJson(res, 200, { ok: true });
  } catch (err) {
    console.error('[contact] Error enviando correo SMTP:', {
      code: err?.code,
      responseCode: err?.responseCode,
      message: err?.message
    });
    sendJson(res, 500, {
      ok: false,
      error: 'No se pudo enviar el correo en este momento. Intente nuevamente más tarde.'
    });
  }
}

function sendFile(res, filePath, method) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = mimeTypes[ext] || 'application/octet-stream';
  const relPath = path.relative(distDir, filePath).split(path.sep).join('/');
  const cacheControl = relPath.startsWith('assets/')
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';

  fs.stat(filePath, (statErr, stats) => {
    if (statErr || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stats.size,
      'Cache-Control': cacheControl
    });

    if (method === 'HEAD') {
      res.end();
      return;
    }

    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end('Internal Server Error');
    });
    stream.pipe(res);
  });
}

const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(
      new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`).pathname
    );
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  if (pathname === '/api/config') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end();
      return;
    }
    sendJson(res, 200, getPublicConfig());
    return;
  }

  if (pathname === '/api/contacto') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
      return;
    }
    handleContactSubmit(req, res).catch((err) => {
      console.error('[contact] Error inesperado:', err);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: 'Error interno del servidor.' });
      }
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  let targetPath = path.resolve(distDir, relativePath);

  if (targetPath !== distDir && !targetPath.startsWith(distDir + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.stat(targetPath, (err, stats) => {
    if (!err && stats.isDirectory()) {
      targetPath = path.join(targetPath, 'index.html');
      sendFile(res, targetPath, req.method);
      return;
    }

    if (!err && stats.isFile()) {
      sendFile(res, targetPath, req.method);
      return;
    }

    if (!path.extname(relativePath)) {
      sendFile(res, path.join(distDir, 'index.html'), req.method);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });
});

server.listen(port, host, () => {
  console.log(`Server running at http://${host}:${port}`);
});
