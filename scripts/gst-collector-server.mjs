import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { getCollectorOutputDir, getWorklineGstHome } from "./gst-helper-home.mjs";

const HOST = "127.0.0.1";
const WORKLINE_GST_HOME = getWorklineGstHome();
const PORT = Number(process.env.WORKLINE_GST_HELPER_PORT || 48782);
const ALLOWED_ORIGINS = new Set([
  "https://worklineco.com",
  "https://www.worklineco.com",
  "http://localhost:3000",
  "http://localhost:3001",
  "http://127.0.0.1:3000",
  "http://127.0.0.1:3001",
]);

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = "";

    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 10_000) {
        request.destroy();
        reject(new Error("Request body is too large."));
      }
    });

    request.on("end", () => {
      if (!body) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error("Invalid JSON request body."));
      }
    });

    request.on("error", reject);
  });
}

function sendJson(response, status, payload, origin) {
  response.writeHead(status, {
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Private-Network": "true",
    "Access-Control-Allow-Origin": origin || "null",
    "Content-Type": "application/json",
    "Vary": "Origin",
  });
  response.end(JSON.stringify(payload));
}

function isAllowedOrigin(origin) {
  return !origin || ALLOWED_ORIGINS.has(origin);
}

// One run per GSTIN at a time: the GST portal allows exactly ONE active
// session per login, so a second run would end the first one mid-scrape.
// A run older than 3 hours is assumed dead and no longer blocks.
const activeRuns = new Map();
// Backstop only - the lock is normally released the moment the scrape prints
// its completion line. 20 minutes comfortably covers the slowest scrape.
const RUN_STALE_MS = 20 * 60 * 1000;

function runningSince(runKey) {
  const startedAt = activeRuns.get(runKey);
  if (!startedAt) {
    return null;
  }
  if (Date.now() - startedAt > RUN_STALE_MS) {
    activeRuns.delete(runKey);
    return null;
  }
  return startedAt;
}

function startCollector({ clientName, gstPass, gstUser, gstin, rowNumber, searchEmpty, sources }) {
  const scriptPath = path.join(WORKLINE_GST_HOME, "scripts", "gst-portal-collector.mjs");
  const args = [scriptPath, "--login-only", "--auto-notices"];

  if (gstin) {
    args.push("--expect-gstin", String(gstin).trim().toUpperCase());
  }

  if (rowNumber) {
    args.push("--row", String(rowNumber));
  }

  if (searchEmpty) {
    args.push("--search-empty");
  }

  if (Array.isArray(sources) && sources.length) {
    const cleaned = sources
      .map((source) => String(source).trim().toLowerCase())
      .filter(Boolean);
    if (cleaned.length) {
      args.push("--sources", cleaned.join(","));
    }
  }

  const outputDir = getCollectorOutputDir(WORKLINE_GST_HOME);
  fs.mkdirSync(outputDir, { recursive: true });
  const logPath = path.join(outputDir, "gst-helper.log");
  const logStream = fs.createWriteStream(logPath, { flags: "a" });
  logStream.write(`\n[${new Date().toISOString()}] Starting collector for ${gstin || "Excel row"}\n`);

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: WORKLINE_GST_HOME,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        WORKLINE_GST_HOME,
        // GST login handed over by the WorkLine app for this one run - kept
        // in the child's environment only, never written to disk or logs.
        ...(gstUser && gstPass
          ? {
              WORKLINE_GST_CLIENT_NAME: clientName || "",
              WORKLINE_GST_LOGIN_ID: gstUser,
              WORKLINE_GST_LOGIN_PASSWORD: gstPass,
            }
          : {}),
      },
    });

    const runKey = String(gstin || "default").trim().toUpperCase();

    child.once("spawn", () => {
      activeRuns.set(runKey, Date.now());
      resolve(logPath);
    });

    child.once("error", (error) => {
      activeRuns.delete(runKey);
      logStream.write(`[${new Date().toISOString()}] Collector spawn failed: ${error.message}\n`);
      logStream.end();
      reject(error);
    });

    // The collector keeps running after it finishes, on purpose, to hold the
    // portal window open - so it never "exits". The scrape is DONE the moment
    // it prints this line, which is the right time to release the per-GSTIN
    // lock: a fresh run is fine now even though the old browser lingers.
    let tail = "";
    child.stdout.on("data", (chunk) => {
      tail = (tail + chunk.toString()).slice(-400);
      if (tail.includes("Keep this process running while the browser is in use.")) {
        activeRuns.delete(runKey);
      }
    });

    child.stdout.pipe(logStream, { end: false });
    child.stderr.pipe(logStream, { end: false });
    child.on("exit", (code, signal) => {
      activeRuns.delete(runKey);
      logStream.write(`[${new Date().toISOString()}] Collector exited code=${code} signal=${signal}\n`);
      logStream.end();
    });
  });
}

function findLatestOutput(gstin) {
  const outputDir = getCollectorOutputDir(WORKLINE_GST_HOME);
  const expectedGstin = String(gstin || "").trim().toUpperCase();
  const files = fs.existsSync(outputDir)
    ? fs.readdirSync(outputDir)
      .filter((fileName) => fileName.startsWith("gst-notices-orders-") && fileName.endsWith(".json"))
      .filter((fileName) => !expectedGstin || fileName.includes(expectedGstin))
      .map((fileName) => {
        const filePath = path.join(outputDir, fileName);
        return {
          fileName,
          filePath,
          stats: fs.statSync(filePath),
        };
      })
      .sort((left, right) => right.stats.mtimeMs - left.stats.mtimeMs)
    : [];

  const latest = files[0];
  if (!latest) {
    return null;
  }

  return {
    fileName: latest.fileName,
    modifiedAt: latest.stats.mtime.toISOString(),
    payload: JSON.parse(fs.readFileSync(latest.filePath, "utf8")),
  };
}

const server = http.createServer(async (request, response) => {
  const origin = request.headers.origin || "";
  const requestUrl = new URL(request.url || "/", `http://${HOST}:${PORT}`);

  if (!isAllowedOrigin(origin)) {
    sendJson(response, 403, { error: "Origin is not allowed for the WorkLine GST helper." }, "");
    return;
  }

  if (request.method === "OPTIONS") {
    sendJson(response, 204, {}, origin);
    return;
  }

  if (request.method === "GET" && requestUrl.pathname === "/health") {
    sendJson(response, 200, { status: "ready" }, origin);
    return;
  }

  // Whether a run for this client is still going. The weekly queue needs to
  // tell "still scraping" from "finished or gave up", and output only lands
  // at the very end of a run, so the lock is the only honest signal.
  if (request.method === "GET" && requestUrl.pathname === "/status") {
    const gstin = String(requestUrl.searchParams.get("gstin") || "").trim().toUpperCase();
    const startedAt = gstin ? runningSince(gstin) : null;
    sendJson(response, 200, { gstin, running: Boolean(startedAt), startedAt: startedAt || null }, origin);
    return;
  }

  if (request.method === "GET" && requestUrl.pathname === "/latest") {
    const latest = findLatestOutput(requestUrl.searchParams.get("gstin"));

    if (!latest) {
      sendJson(response, 404, { error: "No GST notices output is available yet." }, origin);
      return;
    }

    sendJson(response, 200, latest, origin);
    return;
  }

  if (request.method !== "POST" || requestUrl.pathname !== "/start") {
    sendJson(response, 404, { error: "Unknown WorkLine GST helper endpoint." }, origin);
    return;
  }

  try {
    const body = await readJson(request);
    const runKey = String(body.gstin || "default").trim().toUpperCase();
    if (runningSince(runKey)) {
      sendJson(
        response,
        409,
        {
          error:
            "A fetch for this client is already running on this computer. The GST portal allows one session per login, so a second run would end the first - wait for it to finish.",
        },
        origin,
      );
      return;
    }
    const logPath = await startCollector({
      clientName: typeof body.clientName === "string" ? body.clientName : "",
      gstPass: typeof body.gstPass === "string" ? body.gstPass : "",
      gstUser: typeof body.gstUser === "string" ? body.gstUser : "",
      gstin: body.gstin,
      rowNumber: Number.isInteger(body.rowNumber) ? body.rowNumber : null,
      searchEmpty: body.searchEmpty === true,
      sources: Array.isArray(body.sources) ? body.sources : null,
    });

    sendJson(
      response,
      200,
      {
        message:
          "GST portal login opened. Enter CAPTCHA in Chrome or Edge; the helper will submit login, open View Notices and Orders, and save the table data.",
        logPath,
      },
      origin,
    );
  } catch (error) {
    sendJson(response, 400, { error: error.message }, origin);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`WorkLine GST helper listening on http://${HOST}:${PORT}`);
  console.log(`Helper home: ${WORKLINE_GST_HOME}`);
  console.log("Keep this window open while using Get data on worklineco.com/gst.");
});
