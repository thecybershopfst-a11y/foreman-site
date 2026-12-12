/**
 * Foreman OS — Unattended Automation Worker
 * ------------------------------------------
 * This is a tiny, stateless relay: it holds exactly two small JSON blobs for
 * ONE Foreman customer (you) in Cloudflare KV — nothing else, no other data,
 * no connection to anyone else's Foreman copy.
 *
 *   PUT  /sync     — your browser pushes standing instructions + the small
 *                     data snapshot each instruction needs. Overwrites the
 *                     previous snapshot (there is only ever one "latest").
 *   GET  /sync     — the scheduled GitHub Action reads that snapshot.
 *   PUT  /results   — the scheduled GitHub Action pushes back what it
 *                     produced for each department bot.
 *   GET  /results   — your browser reads that back next time the tab opens.
 *
 * Every request (from either side) must send the shared secret you set as
 * the FOREMAN_SECRET Worker secret, in the X-Foreman-Secret header. Nobody
 * without that secret can read or write anything here. The secret never
 * grants access to your GitHub repo, your Cloudflare account, or anything
 * beyond this one small key-value store.
 *
 * Deploy this file as-is to your OWN Cloudflare account (free tier). It is
 * never shared across Foreman customers — your deployment, your KV
 * namespace, your secret.
 */

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

function unauthorized() {
  return new Response(JSON.stringify({ error: "unauthorized" }), {
    status: 401,
    headers: JSON_HEADERS,
  });
}

function notFound() {
  return new Response(JSON.stringify({ error: "not found" }), {
    status: 404,
    headers: JSON_HEADERS,
  });
}

function badRequest(msg) {
  return new Response(JSON.stringify({ error: msg || "bad request" }), {
    status: 400,
    headers: JSON_HEADERS,
  });
}

export default {
  async fetch(request, env) {
    // CORS preflight — business-os.html calls this from the browser.
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,PUT,OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type,X-Foreman-Secret",
        },
      });
    }

    const url = new URL(request.url);
    const secret = request.headers.get("X-Foreman-Secret") || "";

    if (!env.FOREMAN_SECRET || secret !== env.FOREMAN_SECRET) {
      return withCors(unauthorized());
    }
    if (!env.FOREMAN_KV) {
      return withCors(badRequest("KV namespace not bound — see README"));
    }

    const key =
      url.pathname === "/sync" ? "sync" :
      url.pathname === "/results" ? "results" :
      null;

    if (!key) return withCors(notFound());

    if (request.method === "GET") {
      const data = await env.FOREMAN_KV.get(key);
      return withCors(
        new Response(data || "{}", { headers: JSON_HEADERS })
      );
    }

    if (request.method === "PUT") {
      let body;
      try {
        body = await request.text();
        JSON.parse(body); // validate it's actually JSON before storing
      } catch {
        return withCors(badRequest("body must be valid JSON"));
      }
      await env.FOREMAN_KV.put(key, body);
      return withCors(
        new Response(JSON.stringify({ ok: true }), { headers: JSON_HEADERS })
      );
    }

    return withCors(notFound());
  },
};

function withCors(resp) {
  const r = new Response(resp.body, resp);
  r.headers.set("Access-Control-Allow-Origin", "*");
  return r;
}
