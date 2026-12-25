#!/usr/bin/env node
// Inspect fixture app — deliberately broken and leaky. Localhost only.
// Usage: node fixtures/broken-app/server.mjs   (PORT env overrides 5188)
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const publicDir = join(here, "public");
const port = Number(process.env.PORT || 5188);
const origin = `http://127.0.0.1:${port}`;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

let hits = [];

function send(res, status, headers, body) {
  res.writeHead(status, { "Cache-Control": "no-store", ...headers });
  res.end(body);
}

function sendJson(res, status, obj, headers = {}) {
  send(res, status, { "Content-Type": "application/json; charset=utf-8", ...headers }, JSON.stringify(obj));
}

async function readBody(req, limit = 256 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendStatic(res, pathname) {
  const rel = pathname === "/" ? "/index.html" : pathname;
  const safe = normalize(rel).replace(/^(\.\.[/\\])+/, "");
  const file = join(publicDir, safe);
  return readFile(file)
    .then((buf) => {
      send(res, 200, { "Content-Type": MIME[extname(file)] || "application/octet-stream" }, buf);
    })
    .catch(() => false);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", origin);
  const p = url.pathname;
  const method = req.method || "GET";
  hits.push({ ts: Date.now(), method, path: p });

  try {
    if (p === "/__hits") return sendJson(res, 200, { hits });
    if (p === "/__reset-hits") {
      hits = [];
      return sendJson(res, 200, { ok: true });
    }

    if (p === "/api/profile" && method === "GET") {
      return sendJson(res, 200, {
        name: "Fixture User",
        email: "fixture@example.test",
        role: "user",
        // Deliberately sensitive field for the response-scanning rule (fake bcrypt-shaped string).
        password_hash: "$2b$12$fixturefixturefixturefixturefixturefixturefixturefixturefixtu",
      });
    }

    if (p === "/api/cart/apply-coupon" && method === "POST") {
      const raw = await readBody(req);
      let code = "";
      try {
        code = JSON.parse(raw || "{}").code || "";
      } catch {
        code = "";
      }
      return sendJson(res, 500, {
        error: "coupon_expired",
        coupon: code,
        // Verbose stack trace in a response body (planted).
        debug:
          "Error: coupon expired\n    at applyCoupon (/srv/app/cart.js:42:11)\n    at handler (/srv/app/server.js:17:5)",
      });
    }

    if (p === "/api/items" && method === "GET") {
      return sendJson(res, 200, { items: [{ id: 1, name: "Fixture mug", price: 12 }] });
    }

    if (p === "/api/items" && method === "POST") {
      const raw = await readBody(req);
      let parsed = {};
      try {
        parsed = JSON.parse(raw || "{}");
      } catch {
        return sendJson(res, 400, { error: "invalid_json" });
      }
      return sendJson(res, 201, { id: 101, ...parsed });
    }

    if (p.startsWith("/api/items/") && method === "DELETE") {
      return send(res, 204, {});
    }

    if (p === "/api/me" && method === "GET") {
      const auth = req.headers["authorization"] || "";
      if (auth === "Bearer fixture-token-not-real") {
        return sendJson(res, 200, { name: "Fixture User", plan: "pro" });
      }
      return sendJson(res, 401, { error: "unauthorized" });
    }

    if (p === "/api/slow" && method === "GET") {
      const ms = Math.min(Number(url.searchParams.get("ms") || 500), 10000);
      await new Promise((r) => setTimeout(r, ms));
      return sendJson(res, 200, { ok: true, waitedMs: ms });
    }

    if (p === "/api/verbose-error" && method === "GET") {
      return send(
        res,
        500,
        { "Content-Type": "text/plain; charset=utf-8" },
        "TypeError: Cannot read properties of undefined (reading 'total')\n    at handler (/srv/app/server.js:99:12)\n    at Layer.handle (/srv/app/node_modules/express/lib/router/layer.js:95:5)",
      );
    }

    if (p === "/api/cors-reflect" && method === "GET") {
      const reqOrigin = req.headers["origin"];
      const headers = { "Access-Control-Allow-Origin": reqOrigin || "*", "Access-Control-Allow-Credentials": "true", Vary: "Origin" };
      return sendJson(res, 200, { ok: true }, headers);
    }

    if (p === "/api/cors-strict" && method === "GET") {
      const headers = { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
      return sendJson(res, 200, { ok: true }, headers);
    }

    // Deliberate exposure for probe tests (all dummy values).
    if (p === "/.env" && method === "GET") {
      return send(
        res,
        200,
        { "Content-Type": "text/plain; charset=utf-8" },
        "APP_ENV=fixture\nAPI_KEY=inspect-fixture-not-a-real-key-0000\nDB_PASSWORD=fixture-not-real\n",
      );
    }
    if (p === "/.git/HEAD" && method === "GET") {
      return send(res, 200, { "Content-Type": "text/plain; charset=utf-8" }, "ref: refs/heads/main\n");
    }
    if (p === "/favicon.ico" || p === "/img/logo.png") {
      return send(res, 404, { "Content-Type": "text/plain" }, "not found");
    }

    if (method === "GET" || method === "HEAD") {
      const done = await sendStatic(res, p);
      if (done !== false) return;
    }

    return sendJson(res, 404, { error: "not_found", path: p });
  } catch (err) {
    return sendJson(res, 500, { error: "fixture_server_error", message: String(err && err.message) });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Inspect fixture app on http://127.0.0.1:${port}`);
});
