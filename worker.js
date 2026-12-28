// Sert le site et les routes /api sur Cloudflare Workers
import matchs from "./api/matchs.js";
import analyse from "./api/analyse.js";

const routes = { "/api/matchs": matchs, "/api/analyse": analyse };
const memoire = {}; // évite de dépasser la limite de football-data.org

export default {
  async fetch(request, env, ctx) {
    const chemin = new URL(request.url).pathname;
    const handler = routes[chemin];
    if (!handler) return env.ASSETS.fetch(request);

    const cle = new Request(new URL(chemin, request.url));
    const garde = await caches.default.match(cle);
    if (garde) return garde;
    const m = memoire[chemin];
    if (m && Date.now() < m.fin) return new Response(m.corps, { headers: m.headers });

    globalThis.process ??= { env: {} };
    process.env.FOOTBALL_API_KEY = env.FOOTBALL_API_KEY;
    const headers = { "content-type": "application/json" };
    let status = 200, corps = "{}", duree = 0;
    const res = {
      setHeader: (nom, valeur) => { duree = Number(/s-maxage=(\d+)/.exec(valeur)?.[1] || 0); },
      status: code => { status = code; return res; },
      json: data => { corps = JSON.stringify(data); }
    };
    await handler({}, res);
    const garder = status === 200 && duree > 0;
    if (garder) headers["cache-control"] = "public, max-age=0, s-maxage=" + duree;
    const reponse = new Response(corps, { status, headers });
    if (garder) {
      memoire[chemin] = { corps, headers, fin: Date.now() + duree * 1000 };
      ctx.waitUntil(caches.default.put(cle, reponse.clone()));
    }
    return reponse;
  }
};
