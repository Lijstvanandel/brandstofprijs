import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { NdwWorker } from './src/server/ndwWorker';
import {
  OSL_ISSUER,
  OSL_LOGOUT_API_URL,
  OSL_TOKEN_URL,
  extractBearerToken,
  requireOslExportAuth,
  verifyOslAccessToken,
} from './src/server/oslAuth';
import { ISO_DAY_RE, ISO_WEEK_RE } from './src/server/timeArchiveHelpers';
import type {
  ChargingExportFilters,
  ChargingPowerFilter,
  ExportDatasetType,
  ExportEventTypeFilter,
  ExportPeriodType,
  ExportSourceFilter,
} from './src/types/ndw';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const isProduction = process.env.NODE_ENV === 'production';

function resolveServerPort(): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    } else if (args[i].startsWith('--port=')) {
      const parsed = Number(args[i].slice('--port='.length));
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  const appPort = Number(process.env.APP_PORT);
  if (Number.isFinite(appPort) && appPort > 0) return appPort;
  const isAiStudioContainer = fs.existsSync('/app/control-plane-api');
  const envPort = Number(process.env.PORT);
  if (!isAiStudioContainer && Number.isFinite(envPort) && envPort > 0) {
    return envPort;
  }
  return 3000;
}

const PORT = resolveServerPort();
const FALLBACK_POLYGON_FILE = path.resolve(__dirname, 'src/data/steenwijkerlandPolygon.json');
const ADJACENT_POLYGONS_FILE = path.resolve(__dirname, 'src/data/adjacentMunicipalities.json');
const DEFAULT_NDW_CACHE_DIR = path.resolve(__dirname, 'src/data/ndw-cache');

function copyDirRecursiveIfMissing(srcDir: string, destDir: string): void {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursiveIfMissing(srcPath, destPath);
    } else if (entry.isFile() && !fs.existsSync(destPath)) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function resolveNdwDataDir(): string {
  const customDir = process.env.NDW_DATA_DIR?.trim();
  if (!customDir) return DEFAULT_NDW_CACHE_DIR;

  const targetDir = path.resolve(customDir);
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    const targetStats = path.join(targetDir, 'gm1708-charging-occupancy.json');
    const legacyStats = path.join(DEFAULT_NDW_CACHE_DIR, 'gm1708-charging-occupancy.json');
    if (!fs.existsSync(targetStats) && fs.existsSync(legacyStats)) {
      copyDirRecursiveIfMissing(DEFAULT_NDW_CACHE_DIR, targetDir);
      console.log(`Bestaande NDW-metingen gemigreerd van ${DEFAULT_NDW_CACHE_DIR} naar ${targetDir}`);
    }
    return targetDir;
  } catch (err) {
    console.warn(`Kon NDW_DATA_DIR (${targetDir}) niet gebruiken, val terug op ${DEFAULT_NDW_CACHE_DIR}:`, err);
    return DEFAULT_NDW_CACHE_DIR;
  }
}

const NDW_CACHE_DIR = resolveNdwDataDir();

const ndwWorker = new NdwWorker(FALLBACK_POLYGON_FILE, ADJACENT_POLYGONS_FILE, NDW_CACHE_DIR);

async function sendChargingGeoJson(req: express.Request, res: express.Response) {
  try {
    const requestedAll = req.query.scope === 'all';
    if (requestedAll) {
      const token = extractBearerToken(req);
      if (!token) {
        return res.status(401).json({
          error: 'OSL SSO-login vereist om Heel NL weer te geven',
          code: 'auth_required',
          issuer: OSL_ISSUER,
        });
      }
      const verified = await verifyOslAccessToken(token);
      if (!verified.ok) {
        return res.status(verified.status).json({
          error: verified.error || 'OSL authenticatie vereist voor Heel NL',
          code: verified.status === 403 ? 'insufficient_scope' : 'invalid_token',
          issuer: OSL_ISSUER,
        });
      }
    }

    const scope: 'gm1708' | 'all' = requestedAll ? 'all' : 'gm1708';
    const { gzipped } = ndwWorker.getLayerBuffer(scope);
    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    res.setHeader('Content-Type', 'application/geo+json; charset=utf-8');
    res.setHeader('Cache-Control', requestedAll ? 'private, max-age=15' : 'public, max-age=15');
    res.setHeader('Vary', requestedAll ? 'Authorization, Accept-Encoding' : 'Accept-Encoding');
    if (acceptEncoding.includes('gzip')) {
      res.setHeader('Content-Encoding', 'gzip');
      return res.send(gzipped);
    }
    return res.send(zlib.gunzipSync(gzipped));
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Fout bij ophalen laadpalen-laag' });
  }
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  // 1. Gemeentegrens Steenwijkerland (GM1708 MultiPolygon) + buurgemeenten
  const sendBoundary = (_req: express.Request, res: express.Response) => {
    try {
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.json(ndwWorker.getBoundary());
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Fout bij ophalen GM1708 grens' });
    }
  };

  const sendAdjacent = (_req: express.Request, res: express.Response) => {
    try {
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.json(ndwWorker.getAdjacentBoundaries());
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Fout bij ophalen buurgemeenten' });
    }
  };

  app.get('/api/boundary', sendBoundary);
  app.get('/api/adjacent-boundaries', sendAdjacent);

  // 2. NDW Laadpalen Status API
  app.get('/api/ndw/status.json', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(ndwWorker.getStatus());
  });
  app.get('/api/status.json', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(ndwWorker.getStatus());
  });

  // 3. NDW Laadpalen GeoJSON (enige behouden NDW-laag)
  app.get('/api/ndw/charging.geojson', sendChargingGeoJson);

  // 4. GM1708 Laadpalen Bezetting, Tarieven, Rankings, Aanbieders & Storingen Analytics
  app.get('/api/ndw/charging/analytics', (_req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      return res.json(ndwWorker.getChargingAnalytics());
    } catch (err: any) {
      return res
        .status(500)
        .json({ error: err?.message || 'Fout bij berekenen GM1708 laadpaal-statistieken' });
    }
  });

  // 4b. GM1708 Laadpalen Tijdlijn (per dag / per week, inclusief historisch week- en dagarchief)
  app.get('/api/ndw/charging/timeline', (req, res) => {
    try {
      const rawRange = String(req.query.range || 'day').toLowerCase();
      const range = rawRange === 'week' ? 'week' : 'day';
      const rawWeek = typeof req.query.week === 'string' ? req.query.week.trim() : '';
      const rawDay = typeof req.query.day === 'string' ? req.query.day.trim() : '';
      const weekKey = ISO_WEEK_RE.test(rawWeek) ? rawWeek : null;
      const dayKey = ISO_DAY_RE.test(rawDay) ? rawDay : null;
      res.setHeader('Cache-Control', 'no-store');
      return res.json(ndwWorker.getChargingTimeline({ range, weekKey, dayKey }));
    } catch (err: any) {
      return res
        .status(500)
        .json({ error: err?.message || 'Fout bij opbouwen GM1708 laadpalen-tijdlijn' });
    }
  });

  // 4c. GM1708 Opbouwend Logging-archief overzicht (alle opgenomen weken & dagen)
  app.get('/api/ndw/charging/archive', (_req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      return res.json(ndwWorker.getChargingArchive());
    } catch (err: any) {
      return res
        .status(500)
        .json({ error: err?.message || 'Fout bij ophalen laadpalen-logarchief' });
    }
  });

  // 4d. GM1708 Uurlijks bezettingsverloop voor specifieke week of alle opgenomen historie
  app.get('/api/ndw/charging/hourly', (req, res) => {
    try {
      const rawMode = String(req.query.mode || '24h').toLowerCase();
      const mode: '24h' | '7d' | 'week' | 'all' =
        rawMode === '7d' || rawMode === 'week' || rawMode === 'all' ? rawMode : '24h';
      const rawWeek = typeof req.query.week === 'string' ? req.query.week.trim() : '';
      const weekKey = ISO_WEEK_RE.test(rawWeek) ? rawWeek : null;
      res.setHeader('Cache-Control', 'no-store');
      return res.json(ndwWorker.getChargingHourlyArchive({ mode, weekKey }));
    } catch (err: any) {
      return res
        .status(500)
        .json({ error: err?.message || 'Fout bij ophalen uurlijks bezettingsarchief' });
    }
  });

  // 5. Handmatige refresh trigger (met server-side rate-limit bescherming)
  app.post('/api/ndw/refresh', async (_req, res) => {
    try {
      const result = await ndwWorker.triggerManualRefresh();
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Verversen laadpalen-data mislukt' });
    }
  });

  // 6. OSL SSO Auth Proxy & Verify Routes (Issuer: https://onafhankelijksteenwijkerland.nl)
  app.post('/api/auth/osl/token', async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const grantType = String(body.grant_type || '').trim();
      const clientId = String(body.client_id || '').trim();

      if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
        return res.status(400).json({ error: 'unsupported_grant_type' });
      }
      if (!clientId || clientId.length > 100 || !/^[a-zA-Z0-9._-]+$/.test(clientId)) {
        return res.status(400).json({ error: 'invalid_client' });
      }

      const forwardPayload: Record<string, string> = {
        grant_type: grantType,
        client_id: clientId,
      };

      if (grantType === 'authorization_code') {
        const code = String(body.code || '').trim();
        const codeVerifier = String(body.code_verifier || '').trim();
        const redirectUri = String(body.redirect_uri || '').trim();
        if (!code || !codeVerifier || !redirectUri) {
          return res.status(400).json({ error: 'invalid_request' });
        }
        forwardPayload.code = code;
        forwardPayload.code_verifier = codeVerifier;
        forwardPayload.redirect_uri = redirectUri;
      } else {
        const refreshToken = String(body.refresh_token || '').trim();
        if (!refreshToken) {
          return res.status(400).json({ error: 'invalid_request' });
        }
        forwardPayload.refresh_token = refreshToken;
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);
      const upstream = await fetch(OSL_TOKEN_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(forwardPayload),
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));

      const data = await upstream.json().catch(() => ({}));
      res.setHeader('Cache-Control', 'no-store');
      return res.status(upstream.status).json(data);
    } catch (err: any) {
      return res.status(502).json({
        error: 'token_exchange_failed',
        error_description: err?.message || 'Kan OSL token endpoint niet bereiken',
      });
    }
  });

  app.post('/api/auth/osl/logout', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      const refreshToken =
        typeof req.body?.refresh_token === 'string' ? req.body.refresh_token.trim() : '';

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 7000);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (token) headers.Authorization = `Bearer ${token}`;

      await fetch(OSL_LOGOUT_API_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify(refreshToken ? { refresh_token: refreshToken } : {}),
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));

      res.setHeader('Cache-Control', 'no-store');
      return res.json({ ok: true });
    } catch {
      return res.json({ ok: true });
    }
  });

  app.get('/api/auth/osl/me', async (req, res) => {
    const token = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({
        authenticated: false,
        error: 'Geen OSL Bearer token aanwezig',
        issuer: OSL_ISSUER,
      });
    }
    const verified = await verifyOslAccessToken(token);
    if (!verified.ok) {
      return res.status(verified.status).json({
        authenticated: false,
        error: verified.error || 'Ongeldige OSL sessie',
        issuer: OSL_ISSUER,
      });
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      authenticated: true,
      user: verified.claims,
      scopes: verified.scopes || [],
      method: verified.method,
    });
  });

  // Helper om export-queryparameters veilig te valideren
  const parseExportFilters = (
    query: express.Request['query'],
    defaultDataset: ExportDatasetType
  ): Partial<ChargingExportFilters> => {
    const rawDataset = String(query.dataset || '').toLowerCase();
    const dataset: ExportDatasetType =
      rawDataset === 'logs' ||
      rawDataset === 'hourly' ||
      rawDataset === 'stations' ||
      rawDataset === 'complete'
        ? rawDataset
        : defaultDataset;

    const rawPeriod = String(query.period || '').toLowerCase();
    const period: ExportPeriodType =
      rawPeriod === 'all' ||
      rawPeriod === 'week' ||
      rawPeriod === 'day' ||
      rawPeriod === '24h' ||
      rawPeriod === '7d' ||
      rawPeriod === 'range'
        ? rawPeriod
        : 'all';

    const rawWeek = typeof query.week === 'string' ? query.week.trim() : '';
    const rawDay = typeof query.day === 'string' ? query.day.trim() : '';
    const rawFrom = typeof query.from === 'string' ? query.from.trim() : '';
    const rawTo = typeof query.to === 'string' ? query.to.trim() : '';

    const rawEventType = String(query.eventType || '').toLowerCase();
    const eventType: ExportEventTypeFilter =
      rawEventType === 'plug_in' || rawEventType === 'unplug' ? rawEventType : 'all';

    const rawPower = String(query.power || '').toLowerCase();
    const power: ChargingPowerFilter =
      rawPower === 'regular' || rawPower === 'fast' ? rawPower : 'all';

    const rawSource = String(query.source || '').toLowerCase();
    const source: ExportSourceFilter =
      rawSource === 'live_poll' || rawSource === 'ocpi_status' ? rawSource : 'live_poll';

    const rawOperator = typeof query.operator === 'string' ? query.operator.trim().slice(0, 120) : '';
    const rawCity = typeof query.city === 'string' ? query.city.trim().slice(0, 80) : '';

    return {
      dataset,
      period,
      week: ISO_WEEK_RE.test(rawWeek) ? rawWeek : null,
      day: ISO_DAY_RE.test(rawDay) ? rawDay : null,
      from: ISO_DAY_RE.test(rawFrom) ? rawFrom : null,
      to: ISO_DAY_RE.test(rawTo) ? rawTo : null,
      eventType,
      power,
      operator: rawOperator || null,
      city: rawCity || null,
      source,
    };
  };

  // 7. OSL SSO-beveiligde GM1708 Laadpalen & Logging dataset exports (met filtering)
  app.get('/api/ndw/export.csv', requireOslExportAuth('export:csv'), (req, res) => {
    try {
      const filters = parseExportFilters(req.query, 'logs');
      const { filename, content } = ndwWorker.exportChargingCsv(filters);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(content);
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Fout bij exporteren CSV-dataset' });
    }
  });

  app.get('/api/ndw/export.json', requireOslExportAuth('export:json'), (req, res) => {
    try {
      const filters = parseExportFilters(req.query, 'complete');
      const { filename, payload } = ndwWorker.exportChargingJson(filters);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(JSON.stringify(payload, null, 2));
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Fout bij exporteren JSON-dataset' });
    }
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      app: 'Brandstof in Steenwijkerland',
      charging: ndwWorker.getStatus().layers.charging,
    });
  });

  app.use('/api', (req, res) => {
    res.status(404).json({
      error: `API-endpoint niet gevonden: ${req.originalUrl}`,
    });
  });

  if (!isProduction) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const srv = app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `Brandstof in Steenwijkerland (NDW OCPI Laadpalen) gestart op http://0.0.0.0:${PORT}`
    );
    ndwWorker.start();
  });

  let shuttingDown = false;
  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Ontvangen ${signal}, laadpalen-worker wordt gestopt...`);
    ndwWorker.stop();
    try {
      srv.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref();
    } catch {
      process.exit(0);
    }
  };

  process.once('SIGINT', () => gracefulShutdown('SIGINT'));
  process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
}

startServer().catch((err) => {
  console.error('Fout bij starten Brandstof in Steenwijkerland server:', err);
});
