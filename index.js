import express from 'express';
import rateLimit from 'express-rate-limit';
import fetch from 'node-fetch';
import jwt from 'jsonwebtoken';
import http from 'http';
import https from 'https';

const app = express();
const PORT = process.env.PORT || 8080;

// HTTP Keep-Alive agents for connection reuse (reduces latency)
const httpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 1000,
  maxSockets: 50,
  maxFreeSockets: 10,
  timeout: 60000
});

const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 1000,
  maxSockets: 50,
  maxFreeSockets: 10,
  timeout: 60000
});

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Trust proxy - Railway uses 1 proxy layer
app.set('trust proxy', 1);

// Global state for smart throttling
const requestStats = {
  totalRequests: 0,
  forbiddenCount: 0,
  lastForbidden: null,
  backoffUntil: null,
  delayMs: 100 // Start with 100ms base delay
};

// Per-MAC request tracking
const macRequestTimes = new Map();

// Helper: Detect video streaming requests (should skip delays)
function isVideoStreamRequest(url) {
  return url.includes('/play/live.php') || 
         url.includes('extension=ts') ||
         url.includes('extension=m3u8');
}

// Safety ceiling ONLY - never a throttle for normal fleet work.
//
// HISTORY (2026-11-29): this used to be `max: 30` per minute GLOBAL across the
// whole fleet. Eight nodes share this single egress, and 30/min (0.5 req/s) is
// BELOW even the fleet's ordinary control-plane cadence (health, expiry,
// discovery, prewarm, plus the per-event learner / exact-feed re-probe loops).
// The relay therefore started answering every node with
//   429 {"error":"Too many requests, please slow down"}
// the moment a busy slate arrived, and after 3 such hits put itself in a 30s
//   503 {"error":"Service temporarily throttled due to portal rate limiting"}
// global back-off - a self-inflicted "the portal is rate limiting us" storm
// that lasted two days, made every node retry harder, and is what pushed the
// portal into blackholing our egress IP (the real 403s).
//
// Real portal pacing is done ON THE NODES (per-process 400ms pacer + the shared
// portalGate quiet window). The relay must never be the thing that throttles
// legitimate work, so the ceiling is now high enough to absorb fleet bursts and
// still catch a true runaway. Override with RELAY_MAX_REQ_PER_MIN.
const RELAY_MAX_REQ_PER_MIN = Math.max(120, Number(process.env.RELAY_MAX_REQ_PER_MIN) || 900);
const globalLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: RELAY_MAX_REQ_PER_MIN,
  // A streaming request is ONE long-lived call, not a burst - never count it.
  skip: (req) =>
    String(req.path || '').startsWith('/stream') ||
    isVideoStreamRequest(req.originalUrl || ''),
  message: { error: 'Too many requests, please slow down' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Helper: Check whether the relay is in a short GLOBAL pause. Armed ONLY by a
// genuine portal 429/503 (real rate limit), never by a per-MAC 403.
function shouldBackoff() {
  return !!(requestStats.backoffUntil && Date.now() < requestStats.backoffUntil);
}

// Helper: Per-MAC rate limiting (max 1 request per 2 seconds per MAC)
async function waitForMacRateLimit(macAddress) {
  if (!macAddress) return;
  
  const lastRequest = macRequestTimes.get(macAddress);
  if (lastRequest) {
    const timeSince = Date.now() - lastRequest;
    const minInterval = 2000; // 2 seconds between requests for same MAC
    
    if (timeSince < minInterval) {
      const waitTime = minInterval - timeSince;
      console.log(`⏳ MAC ${macAddress} - waiting ${waitTime}ms (rate limit)`);
      await new Promise(resolve => setTimeout(resolve, waitTime));
    }
  }
  
  macRequestTimes.set(macAddress, Date.now());
  
  // Cleanup old entries (older than 5 minutes)
  const fiveMinutesAgo = Date.now() - 5 * 60 * 1000;
  for (const [mac, time] of macRequestTimes.entries()) {
    if (time < fiveMinutesAgo) {
      macRequestTimes.delete(mac);
    }
  }
}

// Health check endpoint
app.get('/health', (req, res) => {
  const forbiddenRate = requestStats.totalRequests > 0 
    ? (requestStats.forbiddenCount / requestStats.totalRequests * 100).toFixed(1)
    : 0;
  
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    stats: {
      totalRequests: requestStats.totalRequests,
      forbiddenCount: requestStats.forbiddenCount,
      forbiddenRate: `${forbiddenRate}%`,
      rateLimitCount: requestStats.rateLimitCount || 0,
      maxRequestsPerMin: RELAY_MAX_REQ_PER_MIN,
      currentDelay: `${requestStats.delayMs}ms`,
      nonVideoTimeoutMs: 60000,
      backedOff: shouldBackoff(),
      backoffUntil: requestStats.backoffUntil ? new Date(requestStats.backoffUntil).toISOString() : null
    }
  });
});

// Stats endpoint
app.get('/stats', (req, res) => {
  const forbiddenRate = requestStats.totalRequests > 0 
    ? (requestStats.forbiddenCount / requestStats.totalRequests * 100).toFixed(1)
    : 0;
  
  res.json({
    stats: requestStats,
    forbiddenRate: `${forbiddenRate}%`,
    activeMacs: macRequestTimes.size,
    maxRequestsPerMin: RELAY_MAX_REQ_PER_MIN,
    recommendations: {
      status: (requestStats.rateLimitCount || 0) > 0 ? 'warning' : 'healthy',
      message: (requestStats.rateLimitCount || 0) > 0
        ? 'Portal is returning real 429/503 - the fleet should back off'
        : 'Operating normally (403s are per-MAC auth, not a fleet throttle)'
    }
  });
});

// M3U Stream endpoint - validates token and streams from portal
app.get('/stream/:token', globalLimiter, async (req, res) => {
  try {
    const token = req.params.token;
    
    // Verify JWT token
    const JWT_SECRET = process.env.JWT_SECRET;
    if (!JWT_SECRET) {
      console.error('❌ JWT_SECRET not configured');
      return res.status(500).json({ error: 'Server configuration error' });
    }
    
    let tokenData;
    try {
      tokenData = jwt.verify(token, JWT_SECRET);
    } catch (error) {
      console.error('❌ Invalid token:', error.message);
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    
    const { channelCmd, userMac } = tokenData;
    
    if (!channelCmd || !userMac) {
      console.error('❌ Missing channelCmd or userMac in token');
      return res.status(400).json({ error: 'Invalid token data' });
    }
    
    // Extract portal URL from channelCmd (remove "ffmpeg " prefix if present)
    let portalUrl = channelCmd;
    if (portalUrl.startsWith('ffmpeg ')) {
      portalUrl = portalUrl.substring(7);
    }
    
    // Replace caching MAC with user's MAC
    const macPattern = /mac=([0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2})/;
    portalUrl = portalUrl.replace(macPattern, `mac=${userMac}`);
    
    console.log(`🎬 Streaming channel for MAC: ${userMac}`);
    
    // Per-MAC rate limiting
    const macAddress = portalUrl.match(/mac=([^&]+)/)?.[1];
    if (macAddress) {
      await waitForMacRateLimit(macAddress);
    }
    
    // Check if we're in backoff mode
    if (shouldBackoff()) {
      const waitTime = requestStats.backoffUntil - Date.now();
      console.log(`🛑 In backoff mode - ${waitTime}ms remaining`);
      return res.status(503).json({ 
        error: 'Service temporarily throttled',
        retryAfter: Math.ceil(waitTime / 1000)
      });
    }
    
    // Smart delay
    const baseDelay = requestStats.delayMs;
    const jitter = Math.floor(Math.random() * 100);
    const totalDelay = baseDelay + jitter;
    
    await new Promise(resolve => setTimeout(resolve, totalDelay));
    
    // Fetch from portal
    console.log(`🌐 Fetching stream from portal`);
    const startTime = Date.now();
    
    const response = await fetch(portalUrl, {
      method: 'GET',
      headers: {
        'User-Agent': req.headers['user-agent'] || 'Mozilla/5.0',
        'Range': req.headers['range'] || ''
      },
      signal: AbortSignal.timeout(30000)
    });
    
    const duration = Date.now() - startTime;
    requestStats.totalRequests++;
    
    // Handle 403. A portal 403 is almost always a MAC-auth verdict (bad/expired
    // MAC), not proof that the whole egress IP is throttled. Putting the WHOLE
    // fleet into back-off over it (the old behaviour) silenced every healthy node
    // whenever one dead MAC 403'd - a big part of the 11-29 livelock.
    if (response.status === 403) {
      requestStats.forbiddenCount++;
      requestStats.lastForbidden = Date.now();
      console.error(`❌ 403 Forbidden from portal (per-MAC auth, not a fleet back-off)`);
      return res.status(403).json({ error: 'Portal access denied' });
    }
    
    if (!response.ok) {
      console.error(`❌ Portal returned ${response.status}`);
      return res.status(response.status).json({ error: 'Portal request failed' });
    }
    
    console.log(`✅ Stream success (${duration}ms)`);
    
    // Reset backoff on success
    if (requestStats.backoffUntil) {
      requestStats.backoffUntil = null;
    }
    
    // Stream response back to player
    res.status(response.status);
    res.set('Content-Type', response.headers.get('content-type') || 'video/mp2t');
    res.set('Accept-Ranges', 'bytes');
    res.set('Cache-Control', 'no-cache');
    
    if (response.headers.get('content-length')) {
      res.set('Content-Length', response.headers.get('content-length'));
    }
    
    // Pipe the response body
    response.body.pipe(res);
    
  } catch (error) {
    console.error('❌ Stream error:', error.message);
    res.status(500).json({ 
      error: 'Stream failed',
      message: error.message 
    });
  }
});

// Main proxy endpoint
app.all('/proxy', globalLimiter, async (req, res) => {
  try {
    // Check if we're in backoff mode
    if (shouldBackoff()) {
      const waitTime = requestStats.backoffUntil - Date.now();
      console.log(`🛑 In backoff mode - ${waitTime}ms remaining`);
      return res.status(503).json({ 
        error: 'Service temporarily throttled due to portal rate limiting',
        retryAfter: Math.ceil(waitTime / 1000),
        message: 'Please retry in a few seconds'
      });
    }

    // Get target URL from header or body
    const targetUrl = req.headers['x-target-url'] || req.body?.url;
    if (!targetUrl) {
      return res.status(400).json({ 
        error: 'Missing target URL',
        usage: 'Set X-Target-URL header or send url in body'
      });
    }

    // Detect if this is a video streaming request
    const isVideoStream = isVideoStreamRequest(targetUrl);

    // Extract MAC address for per-MAC rate limiting
    const macAddress = req.headers['cookie']?.match(/mac=([^;]+)/)?.[1];
    
    // Per-MAC rate limiting (skip for video streams to avoid buffering)
    if (macAddress && !isVideoStream) {
      await waitForMacRateLimit(macAddress);
    }

    // Smart delay based on current 403 rate (skip for video streams to reduce latency)
    if (!isVideoStream) {
      const baseDelay = requestStats.delayMs;
      const jitter = Math.floor(Math.random() * 100); // Add 0-100ms random jitter
      const totalDelay = baseDelay + jitter;
      
      console.log(`⏱️  Adding ${totalDelay}ms delay (base: ${baseDelay}ms, jitter: ${jitter}ms)`);
      await new Promise(resolve => setTimeout(resolve, totalDelay));
    } else {
      console.log(`⚡ Video stream detected - skipping delays for optimal performance`);
    }

    // Forward headers (except host/connection)
    const forwardHeaders = { ...req.headers };
    delete forwardHeaders['host'];
    delete forwardHeaders['connection'];
    delete forwardHeaders['x-target-url'];
    delete forwardHeaders['content-length'];

    // Make request to portal
    console.log(`🌐 Proxying ${req.method} ${targetUrl}`);
    const startTime = Date.now();
    
    // Build fetch options
    const fetchOptions = {
      method: req.method,
      headers: forwardHeaders,
      body: req.method !== 'GET' && req.method !== 'HEAD' ? JSON.stringify(req.body) : undefined,
      agent: targetUrl.startsWith('https') ? httpsAgent : httpAgent
    };
    
    // Only add timeout for non-video requests (video streams need to stay open indefinitely)
    if (!isVideoStream) {
      // 60s, not 30s: the node's own portal budget is 45s (PROXY_TIMEOUT_MS). A
      // 30s cap here aborted ordinary /portal.php calls (handshake / create_link)
      // mid-flight and returned a 500 "Proxy request failed" that the node read as
      // portal congestion - holding ALL portal work in quiet mode and leaving its
      // event cold for minutes. Keeping the relay above the node's own timeout
      // means the node decides when to give up, not a shorter relay hop.
      fetchOptions.signal = AbortSignal.timeout(60000);
      console.log(`⏱️  60s timeout set for non-video request`);
    } else {
      console.log(`♾️  No timeout - video stream can run indefinitely`);
    }
    
    const response = await fetch(targetUrl, fetchOptions);

    const duration = Date.now() - startTime;
    requestStats.totalRequests++;

    // Log response status for debugging
    console.log(`📡 Response: ${response.status} ${response.statusText} (${duration}ms)`);

    // Classify the upstream answer. A 403 is a MAC-auth verdict (the node's MAC
    // pool retires that MAC); only a genuine portal 429/503 justifies a short
    // GLOBAL pause, because every node shares this one egress. The old behaviour
    // armed a 30s fleet-wide 503 after 3 consecutive 403s AND escalated the delay
    // on the 403 rate - so one unauthorised MAC could park every healthy node.
    if (response.status === 403) {
      requestStats.forbiddenCount++;
      requestStats.lastForbidden = Date.now();
      console.error(`❌ 403 from portal (per-MAC auth, NOT a fleet back-off) (${requestStats.forbiddenCount}/${requestStats.totalRequests})`);
    } else if (response.status === 429 || response.status === 503) {
      requestStats.rateLimitCount = (requestStats.rateLimitCount || 0) + 1;
      const backoffDuration = 15000; // 15s: real portal rate limit, all nodes pause
      requestStats.backoffUntil = Date.now() + backoffDuration;
      console.error(`🛑 Portal ${response.status} (real rate limit) - pausing all nodes ${backoffDuration}ms`);
    } else if (response.status === 200) {
      // Reset backoff on success
      if (requestStats.backoffUntil) {
        requestStats.backoffUntil = null;
        console.log(`✅ Backoff cleared after successful request`);
      }
    } else {
      console.warn(`⚠️  Non-200 status: ${response.status}`);
    }

    // Check content type to determine if we should buffer or stream
    const contentType = response.headers.get('content-type') || '';
    const contentLength = parseInt(response.headers.get('content-length') || '0');
    
    console.log(`📋 Content-Type: "${contentType}"`);
    if (contentLength > 0) {
      console.log(`📏 Content-Length: ${contentLength} bytes (${(contentLength / 1024 / 1024).toFixed(2)} MB)`);
    }
    
    const isStreamable = contentType.includes('video') || 
                         contentType.includes('mpegurl') || 
                         contentType.includes('octet-stream') ||
                         contentType.includes('mp2t');
    
    // Large responses (> 5 MB) should be streamed to prevent memory spikes
    const isLargeResponse = contentLength > 5 * 1024 * 1024; // 5 MB threshold
    
    console.log(`🔍 Is streamable: ${isStreamable}, Is large: ${isLargeResponse}`);

    // Detect binary payloads: these MUST never be decoded as text
    // (decoding a PNG as UTF-8 replaces every byte > 0x7F with U+FFFD
    // and corrupts the image - this made logo downloads unusable)
    const isBinary = contentType.startsWith('image/') ||
                     contentType.includes('octet-stream') ||
                     contentType.startsWith('audio/') ||
                     (contentType === '' && contentLength > 0);

    if (isStreamable || isLargeResponse) {
      // Stream content directly without buffering
      if (isLargeResponse && !isStreamable) {
        console.log(`📦 Large response (${(contentLength / 1024 / 1024).toFixed(2)} MB) - streaming to prevent memory spike`);
      } else if (isStreamable) {
        console.log(`🎥 Streaming ${contentType} response`);
      }
      
      res.status(response.status);
      res.set('Content-Type', contentType);
      
      if (isStreamable) {
        res.set('Accept-Ranges', 'bytes');
        res.set('Cache-Control', 'no-cache');
      }
      
      if (contentLength) {
        res.set('Content-Length', contentLength.toString());
      }
      
      // Pipe the response body with proper cleanup to prevent memory leaks
      response.body.pipe(res);
      
      // Handle stream errors
      response.body.on('error', (err) => {
        console.error('❌ Stream error:', err.message);
        if (!res.headersSent) {
          res.status(500).end();
        }
        // Ensure stream is destroyed
        if (!response.body.destroyed) {
          response.body.destroy();
        }
      });
      
      // Cleanup when client disconnects or stream finishes
      res.on('close', () => {
        if (!response.body.destroyed) {
          response.body.destroy();
        }
      });
      
      res.on('finish', () => {
        if (!response.body.destroyed) {
          response.body.destroy();
        }
      });
    } else if (isBinary) {
      // Buffer binary responses as raw bytes - never through .text()
      const buffer = Buffer.from(await response.arrayBuffer());
      console.log(`🖼️  Binary response (${contentType || 'unknown'}) - ${buffer.length} bytes preserved`);
      res.status(response.status);
      if (contentType) res.set('Content-Type', contentType);
      res.set('Content-Length', buffer.length.toString());
      res.send(buffer);
    } else {
      // Stream text/JSON responses as raw passthrough bytes. NEVER buffer +
      // JSON.parse + res.json(): big catalog dumps (50k+ channels, sent
      // without Content-Length) held 3x their size in memory and OOMed the
      // 512MB container. The portal body is forwarded byte-for-byte and the
      // caller parses JSON itself.
      console.log(`📤 Streaming ${contentType || 'text'} passthrough (no buffering)`);
      res.status(response.status);
      if (contentType) res.set('Content-Type', contentType);
      if (contentLength) res.set('Content-Length', contentLength.toString());
      
      // Pipe the response body with proper cleanup to prevent memory leaks
      response.body.pipe(res);
      
      // Handle stream errors
      response.body.on('error', (err) => {
        console.error('❌ Stream error:', err.message);
        if (!res.headersSent) {
          res.status(500).end();
        }
        // Ensure stream is destroyed
        if (!response.body.destroyed) {
          response.body.destroy();
        }
      });
      
      // Cleanup when client disconnects or stream finishes
      res.on('close', () => {
        if (!response.body.destroyed) {
          response.body.destroy();
        }
      });
      
      res.on('finish', () => {
        if (!response.body.destroyed) {
          response.body.destroy();
        }
      });
    }

  } catch (error) {
    console.error('❌ Proxy error:', error.message);
    res.status(500).json({ 
      error: 'Proxy request failed',
      message: error.message 
    });
  }
});

// Start server
app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 StreamNexus Portal Proxy running on port ${PORT}`);
  console.log(`📊 Health check: http://localhost:${PORT}/health`);
  console.log(`📈 Statistics: http://localhost:${PORT}/stats`);
  console.log(`🔒 Features: Rate limiting, smart delays, 403 detection & backoff`);
});
