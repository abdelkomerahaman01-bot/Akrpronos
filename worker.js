// Sert le site et les routes /api sur Cloudflare Workers
// football-data.org : 6 jours passés et les 3 prochains jours
async function matchs(req, res) {
  const jour = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  try {
    const r = await fetch(`https://api.football-data.org/v4/matches?dateFrom=${jour(-6)}&dateTo=${jour(3)}`,
      { headers: { "X-Auth-Token": process.env.FOOTBALL_API_KEY } });
    if (!r.ok) return res.status(502).json({ erreur: r.status });
    const data = await r.json();
    res.setHeader("Cache-Control", "s-maxage=120");
    res.status(200).json({ matches: data.matches });
  } catch (e) {
    res.status(502).json({ erreur: "service indisponible" });
  }
}
import analyse from "./api/analyse.js";

const routes = { "/api/matchs": matchs, "/api/analyse": analyse };
const memoire = {}; // évite de dépasser la limite de football-data.org

// Basket et autres matchs de football (API-Sports, 100 demandes par jour et par sport)
const sources = {
  foot: "https://v3.football.api-sports.io/fixtures",
  basket: "https://v1.basketball.api-sports.io/games"
};
const dejaCouverts = [1, 2, 4, 39, 40, 61, 71, 78, 88, 94, 135, 140];

// ---------- Relais : si un fournisseur est bloqué (quota, panne), on passe au suivant ----------
const jourDouala = j => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Douala" }).format(Date.now() + j * 86400000);

async function relais(...essais) {
  let erreur;
  for (const essai of essais) {
    try { return await essai(); } catch (e) { erreur = e; }
  }
  throw erreur;
}

async function apiSports(env, s, j) {
  if (!env.API_SPORTS_KEY) throw new Error("clé absente");
  const r = await fetch(`${sources[s]}?date=${jourDouala(j)}&timezone=Africa/Douala`, {
    headers: { "x-apisports-key": env.API_SPORTS_KEY },
    cf: { cacheTtlByStatus: { "200-299": j ? 21600 : 1800, "300-599": 0 }, cacheEverything: true }
  });
  const brut = await r.json();
  // Quota atteint : API-Sports répond avec un champ "errors"
  if (!r.ok || Object.keys(brut.errors || {}).length) throw new Error("quota ou clé API-Sports");
  return brut.response;
}

async function sportApi(env, chemin, duree) {
  const m = memoire[chemin];
  if (m && Date.now() < m.fin) return m.data;
  if (!env.SPORTAPI_KEY) throw new Error("clé absente");
  const r = await fetch("https://sportapi.ai/api" + chemin, {
    headers: { "X-Api-Key": env.SPORTAPI_KEY },
    cf: { cacheTtlByStatus: { "200-299": duree, "300-599": 0 }, cacheEverything: true }
  });
  if (!r.ok) throw new Error("SportAPI " + r.status);
  const data = (await r.json()).data || [];
  memoire[chemin] = { data, fin: Date.now() + duree * 1000 };
  return data;
}
const basketApi = (env, j) => sportApi(env, `/basketball/games/date/${jourDouala(j)}?tz=Africa/Douala`, j ? 10800 : 900);
const footApi = (env, j) => sportApi(env, `/fixtures/date/${jourDouala(j)}`, j ? 10800 : 900);

// Mise au même format, quel que soit le fournisseur
const points = v => v && typeof v === "object" ? v.total : v;
const deApiSports = (x, s) => {
  const foot = s === "foot";
  return {
    debut: foot ? x.fixture.date : x.date,
    etat: foot ? x.fixture.status.short : x.status.short,
    ligue: x.league.name,
    pays: (foot ? x.league.country : x.country?.name) || "",
    dom: x.teams.home.name, domLogo: x.teams.home.logo,
    ext: x.teams.away.name, extLogo: x.teams.away.logo,
    sd: foot ? x.goals.home : points(x.scores?.home),
    se: foot ? x.goals.away : points(x.scores?.away)
  };
};
const utc = d => d && !/(Z|[+-]\d\d:?\d\d)$/.test(d) ? d.replace(" ", "T") + "Z" : d;
const ETATS = { Scheduled: "NS", FT: "FT", AET: "AET", PENS: "PEN", Postponed: "PST", Suspended: "PST", Cancelled: "CANC" };
const footDeSportApi = x => ({
  debut: utc(x.kickoff_utc), etat: ETATS[x.status] || "LIVE", ligue: x.league_name, pays: x.league_geo || "",
  dom: x.home_team, domLogo: x.home_logo, ext: x.away_team, extLogo: x.away_logo, sd: x.home_score, se: x.away_score
});
const nomLigue = g => typeof g.league === "object" && g.league ? g.league.name : String(g.league);
const basketDeSportApi = g => ({
  debut: utc(g.start), ligue: nomLigue(g), pays: "",
  etat: g.live ? "LIVE" : /postpon|cancel|susp/i.test(g.status) ? "PST" : new Date(utc(g.start)) > Date.now() ? "NS" : "FT",
  dom: g.home?.name, domLogo: g.home?.logo_url, ext: g.away?.name, extLogo: g.away?.logo_url,
  sd: g.home?.score, se: g.away?.score
});

async function sports(url, env) {
  const s = url.searchParams.get("s"), j = url.searchParams.get("j") === "1" ? 1 : 0;
  if (!sources[s]) return Response.json({ erreur: "sport inconnu" }, { status: 404 });
  const cle = s + j, m = memoire[cle];
  if (m && Date.now() < m.fin) return Response.json(m.data);
  try {
    const essais = [
      async () => (await apiSports(env, s, j))
        .filter(x => s !== "foot" || !dejaCouverts.includes(x.league.id))
        .map(x => deApiSports(x, s)),
    ];
    if (s === "foot") essais.push(async () => (await footApi(env, j)).map(footDeSportApi));
    if (s === "basket") essais.push(async () => (await basketApi(env, j)).map(basketDeSportApi));
    const liste = await relais(...essais);
    const rang = x => x.pays === "Cameroon" ? 0 : x.pays === "World" ? 1 : /NBA|Euroleague/i.test(x.ligue) ? 2 : 3;
    liste.sort((a, b) => rang(a) - rang(b) || String(a.debut).localeCompare(String(b.debut)));
    const data = { matches: liste.slice(0, 1000) };
    memoire[cle] = { data, fin: Date.now() + (j ? 21600 : 1800) * 1000 };
    return Response.json(data);
  } catch (e) {
    if (m) return Response.json(m.data); // dernières données connues
    return Response.json({ erreur: "service indisponible" }, { status: 502 });
  }
}

// Secours de football-data.org : mêmes champs, matchs d'aujourd'hui et de demain seulement
const STATUTS = { FT: "FINISHED", AET: "FINISHED", PEN: "FINISHED", PENS: "FINISHED", NS: "TIMED", TBD: "TIMED", Scheduled: "TIMED",
  HT: "PAUSED", PST: "POSTPONED", Postponed: "POSTPONED", CANC: "CANCELLED", ABD: "CANCELLED", Cancelled: "CANCELLED", SUSP: "SUSPENDED", INT: "SUSPENDED", Suspended: "SUSPENDED" };
const match = (id, date, statut, ligue, embleme, dom, domLogo, ext, extLogo, sd, se) => ({
  id, utcDate: new Date(date).toISOString(), status: STATUTS[statut] || "IN_PLAY",
  competition: { name: ligue, code: String(ligue), emblem: embleme },
  homeTeam: { name: dom, shortName: dom, crest: domLogo }, awayTeam: { name: ext, shortName: ext, crest: extLogo },
  score: { fullTime: { home: sd, away: se }, halfTime: {} }
});

function secoursMatchs(env) {
  const deux = async f => (await Promise.all([0, 1].map(f))).flat();
  return relais(
    () => deux(async j => (await apiSports(env, "foot", j)).filter(x => dejaCouverts.includes(x.league.id))
      .map(x => match("a" + x.fixture.id, x.fixture.date, x.fixture.status.short, x.league.name, x.league.logo,
        x.teams.home.name, x.teams.home.logo, x.teams.away.name, x.teams.away.logo, x.goals.home, x.goals.away))),
    () => deux(async j => (await footApi(env, j)).slice(0, 60)
      .map(x => match("s" + x.id, utc(x.kickoff_utc), x.minute === "HT" ? "HT" : x.status, x.league_name, "",
        x.home_team, x.home_logo, x.away_team, x.away_logo, x.home_score, x.away_score)))
  );
}

// Pronostics basket (SportAPI, clé secrète SPORTAPI_KEY)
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
  try {
    const lots = await Promise.all([0, 1].map(j => basketApi(env, j)));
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
        const groupes = await sportApi(env, `/basketball/standings/${encodeURIComponent(code)}`, 43200);
        rangs[code] = new Map(groupes.flatMap(x => x.table || []).map(l => [l.team.id, l]));
      } catch (e) {}
    }));
    for (const m of matches) {
      if (new Date(m.debut) > Date.now() && rangs[m.code])
        m.prono = estimer(rangs[m.code].get(m.domId), rangs[m.code].get(m.extId));
    }
    return Response.json({ matches });
  } catch (e) {
    // SportAPI bloqué : on affiche les matchs d'API-Sports, sans pronostics
    try {
      const lots = await Promise.all([0, 1].map(j => apiSports(env, "basket", j)));
      const matches = lots.flat().map(x => {
        const m = deApiSports(x, "basket");
        return { ...m, statut: m.etat, direct: /^(Q[1-4]|OT|BT|HT)$/.test(m.etat) };
      });
      matches.sort((a, b) => /^NBA$/i.test(b.ligue) - /^NBA$/i.test(a.ligue));
      return Response.json({ matches: matches.slice(0, 150) });
    } catch (e2) {
      return Response.json({ erreur: e.message + " / " + e2.message }, { status: 502 });
    }
  }
}

// ---------- Analyse automatique des autres championnats (classements SportAPI) ----------
const principaux = /^(england (premier league|championship)|spain (la ?liga|primera division)|italy serie a|germany bundesliga|france ligue 1|netherlands eredivisie|portugal (primeira liga|liga portugal)|brazil (serie a|brasileir.*)|.*(uefa )?champions league)$/i;

function analyserAutre(dom, ext) {
  if (!dom || !ext || dom.played < 5 || ext.played < 5) return null;
  const moyenne = (l, f) => l.reduce((s, x) => s + f(x), 0) / l.length;
  const equipe = (r, chezElle) => {
    const forme = (r.form || []).filter(x => x.home_score != null && x.away_score != null)
      .map(x => ({ dom: !!x.is_home, bp: x.is_home ? x.home_score : x.away_score, bc: x.is_home ? x.away_score : x.home_score }));
    const lieu = forme.filter(x => x.dom === chezElle);
    const bp = r.goals_for / r.played, bc = r.goals_against / r.played;
    return {
      attaque: lieu.length >= 3 ? 0.6 * bp + 0.4 * moyenne(lieu, x => x.bp) : bp,
      defense: lieu.length >= 3 ? 0.6 * bc + 0.4 * moyenne(lieu, x => x.bc) : bc,
      stats: { rang: r.position, pts: r.points, bp: +bp.toFixed(1), bc: +bc.toFixed(1),
        forme: forme.slice(-6).map(x => x.bp > x.bc ? "V" : x.bp < x.bc ? "D" : "N").join(" ") }
    };
  };
  const d = equipe(dom, true), e = equipe(ext, false);
  const lh = (d.attaque + e.defense) / 2 * 1.1, la = (e.attaque + d.defense) / 2 * 0.9; // avantage du terrain
  if (!(lh >= 0 && la >= 0)) return null;
  const poisson = l => { const p = [Math.exp(-l)]; for (let k = 1; k <= 8; k++) p[k] = p[k - 1] * l / k; return p; };
  const h = poisson(lh), a = poisson(la), t = { "1": 0, N: 0, "2": 0, o15: 0, o25: 0, btts: 0 }, scores = [];
  let total = 0;
  h.forEach((ph, i) => a.forEach((pa, j) => {
    const p = ph * pa;
    total += p;
    t[i > j ? "1" : i < j ? "2" : "N"] += p;
    if (i + j > 1) t.o15 += p;
    if (i + j > 2) t.o25 += p;
    if (i && j) t.btts += p;
    scores.push([i + " - " + j, p]);
  }));
  const pc = v => Math.round(v / total * 100);
  return { p1: pc(t["1"]), pn: pc(t.N), p2: pc(t["2"]), o15: pc(t.o15), o25: pc(t.o25), btts: pc(t.btts),
    exacts: scores.sort((x, y) => y[1] - x[1]).slice(0, 3).map(([s, p]) => [s, pc(p)]), dom: d.stats, ext: e.stats };
}

async function autres(env) {
  try {
    const lots = await Promise.all([0, 1].map(j => footApi(env, j)));
    const avenir = lots.flat().filter(x => x.status === "Scheduled" && new Date(utc(x.kickoff_utc)) > Date.now()
      && !principaux.test(`${x.league_geo || ""} ${x.league_name}`.trim()));
    const compte = new Map();
    for (const x of avenir) compte.set(x.league_id, (compte.get(x.league_id) || 0) + 1);
    // 15 championnats les plus fournis, pour ménager le quota
    const ids = [...compte].sort((a, b) => b[1] - a[1]).slice(0, 15).map(x => x[0]);
    const tables = {};
    await Promise.all(ids.map(async id => {
      try { tables[id] = await sportApi(env, `/standings/${encodeURIComponent(id)}`, 43200); } catch (e) {}
    }));
    const trouver = (table, id, nom) => table.find(r => r.team?.id === id) || table.find(r => r.team?.name === nom);
    const matches = [];
    for (const x of avenir) {
      const table = tables[x.league_id];
      if (!table) continue;
      const prono = analyserAutre(trouver(table, x.home_id, x.home_team), trouver(table, x.away_id, x.away_team));
      if (prono) matches.push({ debut: utc(x.kickoff_utc), ligue: x.league_name, pays: x.league_geo || "",
        dom: x.home_team, domLogo: x.home_logo, ext: x.away_team, extLogo: x.away_logo, prono });
    }
    return Response.json({ matches: matches.slice(0, 120) });
  } catch (e) {
    return Response.json({ erreur: e.message }, { status: 502 });
  }
}

// ---------- Direct : tous les championnats ----------
const enCours = etat => ["LIVE", "1H", "HT", "2H", "ET", "BT", "P", "INT"].includes(etat);

async function direct(env) {
  try {
    const data = await relais(
      async () => {
        // « ?direct=1 » : cache séparé de 10 minutes, pour ménager le quota
        const jour = await sportApi(env, `/fixtures/date/${jourDouala(0)}?direct=1`, 600);
        return jour.map(x => ({ ...footDeSportApi(x), minute: x.minute }));
      },
      async () => (await apiSports(env, "foot", 0)).map(x => ({ ...deApiSports(x, "foot"), minute: x.fixture.status.elapsed }))
    );
    const nom = m => `${m.pays} ${m.ligue}`.trim();
    const matches = data.filter(m => enCours(m.etat) && !principaux.test(nom(m))).slice(0, 100);
    const prochains = data.filter(m => m.etat === "NS" && new Date(m.debut) > Date.now())
      .sort((a, b) => String(a.debut).localeCompare(String(b.debut))).slice(0, 10);
    return Response.json({ matches, prochains });
  } catch (e) {
    return Response.json({ erreur: e.message }, { status: 502 });
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url), chemin = url.pathname;
    if (chemin === "/api/sports") return sports(url, env);
    if (chemin === "/api/basket") return basket(env);
    if (chemin === "/api/autres") return autres(env);
    if (chemin === "/api/direct") return direct(env);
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
    if (chemin === "/api/matchs" && status !== 200) {
      try {
        corps = JSON.stringify({ matches: await secoursMatchs(env), secours: true });
        status = 200; duree = 600;
      } catch (e) {
        if (m) return new Response(m.corps, { headers: m.headers });
      }
    }
    const garder = status === 200 && duree > 0;
    if (!garder && m) return new Response(m.corps, { headers: m.headers }); // dernières données connues
    if (garder) headers["cache-control"] = "public, max-age=0, s-maxage=" + duree;
    const reponse = new Response(corps, { status, headers });
    if (garder) {
      memoire[chemin] = { corps, headers, fin: Date.now() + duree * 1000 };
      ctx.waitUntil(caches.default.put(cle, reponse.clone()));
    }
    return reponse;
  }
};
