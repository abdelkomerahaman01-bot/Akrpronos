// Sert le site et les routes /api sur Cloudflare Workers
import matchs from "./api/matchs.js";
import analyse from "./api/analyse.js";

const routes = { "/api/matchs": matchs, "/api/analyse": analyse };
const memoire = {}; // évite de dépasser la limite de football-data.org

// Basket et autres matchs de football (API-Sports, 100 demandes par jour et par sport)
const sources = {
  foot: "https://v3.football.api-sports.io/fixtures",
  basket: "https://v1.basketball.api-sports.io/games"
};
const dejaCouverts = [1, 2, 4, 39, 40, 61, 71, 78, 88, 94, 135, 140];

async function sports(url, env) {
  const s = url.searchParams.get("s"), j = url.searchParams.get("j") === "1" ? 1 : 0;
  if (!sources[s]) return Response.json({ erreur: "sport inconnu" }, { status: 404 });
  const cle = s + j, m = memoire[cle];
  if (m && Date.now() < m.fin) return Response.json(m.data);
  // en-CA donne le format année-mois-jour
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Douala" }).format(Date.now() + j * 86400000);
  const duree = j ? 21600 : 1800;
  try {
    const r = await fetch(`${sources[s]}?date=${date}&timezone=Africa/Douala`, {
      headers: { "x-apisports-key": env.API_SPORTS_KEY },
      cf: { cacheTtl: duree, cacheEverything: true }
    });
    const brut = await r.json();
    if (!r.ok || Object.keys(brut.errors || {}).length) return Response.json({ erreur: "quota ou clé" }, { status: 502 });
    let liste = brut.response;
    if (s === "foot") liste = liste.filter(x => !dejaCouverts.includes(x.league.id));
    const matches = liste.map(x => {
      const foot = s === "foot";
      return {
        debut: foot ? x.fixture.date : x.date,
        etat: foot ? x.fixture.status.short : x.status.short,
        ligue: x.league.name,
        pays: (foot ? x.league.country : x.country?.name) || "",
        dom: x.teams.home.name, domLogo: x.teams.home.logo,
        ext: x.teams.away.name, extLogo: x.teams.away.logo,
        sd: foot ? x.goals.home : x.scores.home.total,
        se: foot ? x.goals.away : x.scores.away.total
      };
    });
    const rang = x => x.pays === "Cameroon" ? 0 : x.pays === "World" ? 1 : /NBA|Euroleague/i.test(x.ligue) ? 2 : 3;
    matches.sort((a, b) => rang(a) - rang(b) || a.debut.localeCompare(b.debut));
    const data = { matches: matches.slice(0, 150) };
    memoire[cle] = { data, fin: Date.now() + duree * 1000 };
    return Response.json(data);
  } catch (e) {
    return Response.json({ erreur: "service indisponible" }, { status: 502 });
  }
}

// Pronostics basket (SportAPI, clé secrète SPORTAPI_KEY)
async function lireBasket(env, chemin, duree) {
  const m = memoire[chemin];
  if (m && Date.now() < m.fin) return m.data;
  const r = await fetch("https://sportapi.ai/api/basketball" + chemin, {
    headers: { "X-Api-Key": env.SPORTAPI_KEY },
    cf: { cacheTtlByStatus: { "200-299": duree, "300-599": 0 }, cacheEverything: true }
  });
  if (!r.ok) throw new Error(r.status);
  const data = (await r.json()).data || [];
  memoire[chemin] = { data, fin: Date.now() + duree * 1000 };
  return data;
}

function estimer(d, e) {
  if (!d || !e || d.played < 5 || e.played < 5) return null;
  const taux = x => (x.won + 2) / (x.played + 4);
  const a = taux(d), b = taux(e);
  const cote = (a * (1 - b)) / (b * (1 - a)) * 1.5; // 1.5 : avantage du terrain
  const p1 = Math.min(90, Math.max(10, Math.round(cote / (1 + cote) * 100)));
  const parMatch = (v, n) => v == null ? null : v > 250 ? v / n : v;
  const pf = [parMatch(d.points_for, d.played), parMatch(e.points_for, e.played)];
  const pa = [parMatch(d.points_against, d.played), parMatch(e.points_against, e.played)];
  const connus = [...pf, ...pa].every(v => v > 0);
  const xd = connus ? Math.round((pf[0] + pa[1]) / 2) : null;
  const xe = connus ? Math.round((pf[1] + pa[0]) / 2) : null;
  const fiche = x => ({ rang: x.position, v: x.won, d: x.lost });
  return { p1, p2: 100 - p1, xd, xe, total: connus ? xd + xe : null, dom: fiche(d), ext: fiche(e) };
}

async function basket(env) {
  if (!env.SPORTAPI_KEY) return Response.json({ erreur: "clé SPORTAPI_KEY absente" }, { status: 502 });
  const jour = j => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Douala" }).format(Date.now() + j * 86400000);
  try {
    const lots = await Promise.all([0, 1].map(j =>
      lireBasket(env, `/games/date/${jour(j)}?tz=Africa/Douala`, j ? 10800 : 900)));
    const ligue = g => typeof g.league === "object" && g.league
      ? { nom: g.league.name, code: g.league.slug || g.league.id }
      : { nom: String(g.league), code: g.league };
    const matches = lots.flat().slice(0, 150).map(g => ({
      debut: g.start, direct: !!g.live, statut: String(g.status || ""),
      ligue: ligue(g).nom, code: ligue(g).code,
      dom: g.home?.name, domId: g.home?.id, domLogo: g.home?.logo_url, sd: g.home?.score,
      ext: g.away?.name, extId: g.away?.id, extLogo: g.away?.logo_url, se: g.away?.score
    }));
    // Un classement par championnat à venir (8 au maximum pour économiser le quota)
    const codes = [...new Set(matches.filter(m => new Date(m.debut) > Date.now()).map(m => m.code))].slice(0, 8);
    const rangs = {};
    await Promise.all(codes.map(async code => {
      try {
        const groupes = await lireBasket(env, `/standings/${encodeURIComponent(code)}`, 43200);
        rangs[code] = new Map(groupes.flatMap(x => x.table || []).map(l => [l.team.id, l]));
      } catch (e) {}
    }));
    for (const m of matches) {
      if (new Date(m.debut) > Date.now() && rangs[m.code])
        m.prono = estimer(rangs[m.code].get(m.domId), rangs[m.code].get(m.extId));
    }
    return Response.json({ matches });
  } catch (e) {
    return Response.json({ erreur: "SportAPI : " + e.message }, { status: 502 });
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url), chemin = url.pathname;
    if (chemin === "/api/sports") return sports(url, env);
    if (chemin === "/api/basket") return basket(env);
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
