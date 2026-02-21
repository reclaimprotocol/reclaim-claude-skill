// @ts-check
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });
dotenv.config();
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { ReclaimProofRequest, verifyProof } from "@reclaimprotocol/js-sdk";
import { execSync, spawn } from "node:child_process";

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

const PORT = parseInt(process.env.PORT ?? "3000", 10);
const INDEX_HTML = readFileSync(join(__dirname, "index.html"), "utf-8");

let _resolvedCallbackBase;
async function resolveCallbackBase(port) {
  if (_resolvedCallbackBase !== undefined) return _resolvedCallbackBase;

  // 1. Use APP_URL if set in environment (for production deployments)
  if (process.env.APP_URL) {
    console.log("[reclaim] Callback base URL from APP_URL:", process.env.APP_URL);
    _resolvedCallbackBase = process.env.APP_URL;
    return _resolvedCallbackBase;
  }

  // 2. Check if ngrok is already running
  try {
    const resp = await fetch("http://127.0.0.1:4040/api/tunnels");
    const data = await resp.json();
    const tunnel = data.tunnels?.find((t) => t.proto === "https") ?? data.tunnels?.[0];
    if (tunnel?.public_url) {
      console.log("[reclaim] Using existing ngrok tunnel:", tunnel.public_url);
      _resolvedCallbackBase = tunnel.public_url;
      return _resolvedCallbackBase;
    }
  } catch {}

  // 3. Try to start ngrok if the CLI is installed
  try {
    execSync("ngrok version", { stdio: "ignore" });
    console.log("[reclaim] Starting ngrok tunnel on port " + port + "...");
    var ngrokProc = spawn("ngrok", ["http", String(port)], { stdio: "ignore" });
    process.on("exit", function () { try { ngrokProc.kill(); } catch {} });

    for (var i = 0; i < 10; i++) {
      await new Promise(function (r) { setTimeout(r, 1000); });
      try {
        var tunnelResp = await fetch("http://127.0.0.1:4040/api/tunnels");
        var tunnelData = await tunnelResp.json();
        var activeTunnel = tunnelData.tunnels?.find((t) => t.proto === "https") ?? tunnelData.tunnels?.[0];
        if (activeTunnel?.public_url) {
          console.log("[reclaim] ngrok tunnel established:", activeTunnel.public_url);
          _resolvedCallbackBase = activeTunnel.public_url;
          return _resolvedCallbackBase;
        }
      } catch {}
    }
  } catch {}

  // 4. Fallback to localhost with a clear warning
  console.warn(
    "\n" +
    "\x1b[33mWARNING: APP_URL is not set and ngrok is not available.\x1b[0m\n" +
    "The callback URL will be http://localhost:" + port + " which is not\n" +
    "reachable from the internet. Reclaim proof callbacks will not work.\n" +
    "\n" +
    "To fix this, either:\n" +
    "  - Set APP_URL in .env.local to your public URL (for production)\n" +
    "  - Install ngrok (https://ngrok.com/download) for automatic tunneling\n"
  );
  _resolvedCallbackBase = "http://localhost:" + port;
  return _resolvedCallbackBase;
}

let lastVerification = {
  verified: false,
  timestamp: 0,
  proofs: null,
};

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

function jsonResponse(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(data));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost:" + PORT);

  // Serve the verification UI
  if (url.pathname === "/" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(INDEX_HTML);
    return;
  }

  // Generate proof request configuration
  if (url.pathname === "/api/reclaim/config" && req.method === "GET") {
    try {
      const reclaimProofRequest = await ReclaimProofRequest.init(
        process.env.RECLAIM_APP_ID,
        process.env.RECLAIM_APP_SECRET,
        process.env.RECLAIM_PROVIDER_ID
      );

      const callbackBase = await resolveCallbackBase(PORT);
      reclaimProofRequest.setAppCallbackUrl(
        callbackBase + "/api/reclaim/callback",
        true
      );

      const config = reclaimProofRequest.toJsonString();
      const requestUrl = await reclaimProofRequest.getRequestUrl();

      // Reset status for new verification session
      lastVerification = { verified: false, timestamp: 0, proofs: null };

      jsonResponse(res, 200, { reclaimProofRequestConfig: config, requestUrl });
    } catch (error) {
      console.error("Failed to create proof request:", error);
      jsonResponse(res, 500, { error: "Failed to create proof request" });
    }
    return;
  }

  // Check verification status (polled by the UI)
  if (url.pathname === "/api/reclaim/status" && req.method === "GET") {
    jsonResponse(res, 200, lastVerification);
    return;
  }

  // Receive and verify proofs
  if (url.pathname === "/api/reclaim/callback" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const proofs = JSON.parse(body);

      const isValid = await verifyProof(proofs);
      if (!isValid) {
        jsonResponse(res, 400, { success: false, error: "Invalid proof" });
        return;
      }

      lastVerification = { verified: true, timestamp: Date.now(), proofs };
      console.log("Verified proof received:", JSON.stringify(proofs, null, 2));

      jsonResponse(res, 200, { success: true });
    } catch (error) {
      console.error("Proof verification failed:", error);
      jsonResponse(res, 500, { success: false, error: "Verification failed" });
    }
    return;
  }

  jsonResponse(res, 404, { error: "Not found" });
});

server.listen(PORT, () => {
  console.log("Reclaim verification server running on http://localhost:" + PORT);
});
