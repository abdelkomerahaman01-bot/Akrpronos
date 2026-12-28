// Adapte api/analyse.js (écrit pour Vercel) à Cloudflare Pages
import handler from "../../api/analyse.js";

let memoire = null; // évite de dépasser la limite de football-data.org

export async function onRequest(context) {
  const cle = new Request(new URL("/api/analyse", context.request.url));
  const garde = await caches.default.match(cle);
  if (garde) return garde;
  if (memoire && Date.now() < memoire.fin) return new Response(memoire.corps, { headers: memoire.headers });

  globalThis.process ??= { env: {} };
  process.env.FOOTBALL_API_KEY = context.env.FOOTBALL_API_KEY;
  const headers = { "content-type": "application/json" };
  let status = 200, corps = "{}", duree = 0;
  const res = {
    setHeader: (nom, valeur) => { duree = Number(/s-maxage=(\d+)/.exec(valeur)?.[1] || 0); },
    status: code => { status = code; return res; },
    json: data => { corps = JSON.stringify(data); }
  };
  await handler({}, res);
  if (status === 200 && duree) headers["cache-control"] = "public, max-age=0, s-maxage=" + duree;
  const reponse = new Response(corps, { status, headers });
  if (status === 200 && duree) {
    memoire = { corps, headers, fin: Date.now() + duree * 1000 };
    context.waitUntil(caches.default.put(cle, reponse.clone()));
  }
  return reponse;
}
