// Sert le site et les routes /api sur Cloudflare Workers
// football-data.org : 7 jours en arrière et 7 jours en avance (10 jours maximum par demande)
async function matchs(req, res) {
  const jour = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const lire = async (de, a, duree) => {
    const r = await fetch(`https://api.football-data.org/v4/matches?dateFrom=${jour(de)}&dateTo=${jour(a)}`, {
      headers: { "X-Auth-Token": process.env.FOOTBALL_API_KEY },
      cf: { cacheTtlByStatus: { "200-299": duree, "300-599": 0 }, cacheEverything: true }
    });
    if (!r.ok) throw new Error(r.status);
    return (await r.json()).matches;
  };
  try {
    const [present, passe, futur] = await Promise.all([
      lire(-1, 2, 120), lire(-8, -1, 3600).catch(() => []), lire(2, 9, 3600).catch(() => [])
    ]);
    const tous = new Map([...passe, ...futur, ...present].map(m => [m.id, m]));
    res.setHeader("Cache-Control", "s-maxage=120");
    res.status(200).json({ matches: [...tous.values()].sort((x, y) => x.utcDate.localeCompare(y.utcDate)) });
  } catch (e) {
    res.status(502).json({ erreur: e.message });
  }
}
// Analyse en 6 étapes, avec les matchs de la saison (football-data.org)
const API = "https://api.football-data.org/v4";
const score = m => m.score.regularTime || m.score.fullTime;
const pc = v => Math.round(v * 100);
const moy = (l, f) => l.reduce((s, x) => s + f(x), 0) / l.length;

function classement(finis) {
  const t = {};
  for (const m of finis) {
    const s = score(m);
    for (const [id, bp, bc] of [[m.homeTeam.id, s.home, s.away], [m.awayTeam.id, s.away, s.home]]) {
      const x = (t[id] ??= { id, pts: 0, diff: 0, bp: 0 });
      x.pts += bp > bc ? 3 : bp === bc ? 1 : 0; x.diff += bp - bc; x.bp += bp;
    }
  }
  return Object.values(t).sort((a, b) => b.pts - a.pts || b.diff - a.diff || b.bp - a.bp).map(x => x.id);
}

function joues(finis, id) {
  return finis.filter(m => m.homeTeam.id === id || m.awayTeam.id === id).map(m => {
    const dom = m.homeTeam.id === id, s = score(m), mt = m.score.halfTime || {};
    const bp = dom ? s.home : s.away, bc = dom ? s.away : s.home;
    return { dom, bp, bc, res: bp > bc ? "V" : bp < bc ? "D" : "N", date: m.utcDate,
      adv: dom ? m.awayTeam.id : m.homeTeam.id, mt: (dom ? mt.home : mt.away) ?? 0 };
  }).sort((a, b) => a.date.localeCompare(b.date));
}

function bilan(l, id, rangs, domicile, date) {
  const lieu = l.filter(x => x.dom === domicile), recents = l.slice(-6);
  const compte = r => lieu.filter(x => x.res === r).length;
  const bp = moy(l, x => x.bp), bc = moy(l, x => x.bc);
  // 50 % saison, 30 % domicile ou extérieur, 20 % forme récente
  const mixe = (f, tout) => 0.5 * tout + 0.3 * (lieu.length >= 3 ? moy(lieu, f) : tout) + 0.2 * moy(recents, f);
  return {
    stats: { rang: rangs.indexOf(id) + 1, pts: l.reduce((s, x) => s + (x.res === "V" ? 3 : x.res === "N" ? 1 : 0), 0), j: l.length,
      bp: +bp.toFixed(1), bc: +bc.toFixed(1), forme: recents.map(x => x.res).join(" "),
      lieu: `${compte("V")}V ${compte("N")}N ${compte("D")}D`,
      adv: Math.round(moy(recents, x => rangs.indexOf(x.adv) + 1)),
      repos: Math.floor((new Date(date) - new Date(l[l.length - 1].date)) / 86400000),
      mt: +moy(l, x => x.mt).toFixed(1),
      plus25: recents.filter(x => x.bp + x.bc > 2).length, deux: recents.filter(x => x.bp > 0 && x.bc > 0).length,
      cage: recents.filter(x => x.bc === 0).length, muet: recents.filter(x => x.bp === 0).length, n: recents.length },
    attaque: mixe(x => x.bp, bp), defense: mixe(x => x.bc, bc)
  };
}

function analyser(m, finis, rangs) {
  const ld = joues(finis, m.homeTeam.id), le = joues(finis, m.awayTeam.id);
  if (ld.length < 5 || le.length < 5) return null;
  const d = bilan(ld, m.homeTeam.id, rangs, true, m.utcDate), e = bilan(le, m.awayTeam.id, rangs, false, m.utcDate);
  const lh = (d.attaque + e.defense) / 2, la = (e.attaque + d.defense) / 2;
  const poisson = l => { const p = [Math.exp(-l)]; for (let k = 1; k <= 10; k++) p[k] = p[k - 1] * l / k; return p; };
  const h = poisson(lh), a = poisson(la), t = { "1": 0, N: 0, "2": 0, "+1.5": 0, "+2.5": 0, total: 0 };
  h.forEach((ph, i) => a.forEach((pa, j) => {
    const p = ph * pa;
    t.total += p;
    t[i > j ? "1" : i < j ? "2" : "N"] += p;
    if (i + j > 1) t["+1.5"] += p;
    if (i + j > 2) t["+2.5"] += p;
  }));
  for (const k of ["1", "N", "2", "+1.5", "+2.5"]) t[k] /= t.total;
  const signal = t["1"] >= 0.55 ? "1" : t["2"] >= 0.55 ? "2" : t["+2.5"] >= 0.55 ? "+2.5" : t["+1.5"] >= 0.7 ? "+1.5" : null;
  const scores = [], totaux = [];
  h.forEach((ph, i) => a.forEach((pa, j) => {
    const p = (ph * pa) / t.total;
    scores.push([`${i} - ${j}`, p]);
    totaux[i + j] = (totaux[i + j] || 0) + p;
  }));
  const exacts = scores.sort((x, y) => y[1] - x[1]).slice(0, 3).map(([s, p]) => [s, pc(p)]);
  const buts = totaux.indexOf(Math.max(...totaux));
  let btts = 0, moins35 = 0;
  h.forEach((ph, i) => a.forEach((pa, j) => {
    if (i && j) btts += (ph * pa) / t.total;
    if (i + j < 4) moins35 += (ph * pa) / t.total;
  }));
  const plus = { c1x: pc(t["1"] + t.N), cx2: pc(t.N + t["2"]), c12: pc(t["1"] + t["2"]), btts: pc(btts), m35: pc(moins35),
    cageD: pc(poisson(la)[0]), cageE: pc(poisson(lh)[0]) };
  const h2h = finis.filter(x => [x.homeTeam.id, x.awayTeam.id].includes(m.homeTeam.id) && [x.homeTeam.id, x.awayTeam.id].includes(m.awayTeam.id))
    .map(x => `${x.homeTeam.shortName} ${score(x).home} - ${score(x).away} ${x.awayTeam.shortName}`);
  return { signal, p: signal ? pc(t[signal]) : null, p1: pc(t["1"]), pn: pc(t.N), p2: pc(t["2"]), o15: pc(t["+1.5"]), o25: pc(t["+2.5"]),
    xd: +lh.toFixed(1), xe: +la.toFixed(1), dom: d.stats, ext: e.stats, h2h, exacts, buts, pbuts: pc(totaux[buts]), plus };
}

async function analyse(req, res) {
  const lire = async chemin => {
    const r = await fetch(API + chemin, { headers: { "X-Auth-Token": process.env.FOOTBALL_API_KEY } });
    if (!r.ok) throw new Error(r.status);
    return r.json();
  };
  const jour = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  try {
    const { matches } = await lire(`/matches?dateFrom=${jour(0)}&dateTo=${jour(8)}`);
    const avenir = matches.filter(m => ["TIMED", "SCHEDULED"].includes(m.status));
    const codes = [...new Set(avenir.map(m => m.competition.code))].slice(0, 6);
    const pronos = {};
    let complet = true;
    await Promise.all(codes.map(async code => {
      try {
        const saison = await lire(`/competitions/${code}/matches`);
        const finis = saison.matches.filter(m => m.status === "FINISHED" && score(m).home != null);
        const rangs = classement(finis);
        for (const m of avenir.filter(x => x.competition.code === code)) {
          const resultat = analyser(m, finis, rangs);
          if (resultat) pronos[m.id] = resultat;
        }
      } catch (e) { complet = false; }
    }));
    res.setHeader("Cache-Control", `s-maxage=${complet ? 10800 : 120}`);
    res.status(200).json({ pronos });
  } catch (e) {
    res.status(502).json({ erreur: "analyse indisponible" });
  }
}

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
const basketApi = (env, j) => sportApi(env, `/basketball/games/date/${jourDouala(j)}?tz=Africa/Douala`, j < 0 ? 21600 : j ? 10800 : 900);
const footApi = (env, j) => sportApi(env, `/fixtures/date/${jourDouala(j)}`, j < 0 ? 21600 : j ? 10800 : 900);
const decalage = url => Math.max(-7, Math.min(7, Math.trunc(Number(url.searchParams.get("d")) || 0)));

// Mise au même format, quel que soit le fournisseur
const points = v => v && typeof v === "object" ? v.total : v;
const deApiSports = (x, s) => {
  const foot = s === "foot";
  return {
    id: foot ? x.fixture?.id : x.id,
    src: "a",
    debut: foot ? x.fixture.date : x.date,
    etat: foot ? x.fixture.status.short : x.status.short,
    ligue: x.league.name, ligueLogo: x.league.logo,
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
  id: x.id, src: "s",
  debut: utc(x.kickoff_utc), etat: ETATS[x.status] || "LIVE", ligue: x.league_name, pays: x.league_geo || "",
  dom: x.home_team, domLogo: x.home_logo, ext: x.away_team, extLogo: x.away_logo, sd: x.home_score, se: x.away_score
});
const nomLigue = g => typeof g.league === "object" && g.league ? g.league.name : String(g.league);
const logoBasket = g => g.league?.id ? `https://sportapi.ai/api/basketball/leagues/${g.league.id}/logo` : undefined;
const basketDeSportApi = g => ({
  debut: utc(g.start), ligue: nomLigue(g), ligueLogo: logoBasket(g), pays: "",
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
    let liste = await relais(...essais);
    // dedupeMatchs est défini plus bas : disponible à l'exécution de la requête
    if (typeof dedupeMatchs === "function") liste = dedupeMatchs(liste);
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

async function basket(env, d) {
  try {
    const lots = [await basketApi(env, d)];
    const ligue = g => typeof g.league === "object" && g.league
      ? { nom: g.league.name, code: g.league.slug || g.league.id }
      : { nom: String(g.league), code: g.league };
    const matches = lots.flat().slice(0, 150).map(g => ({
      debut: g.start, direct: !!g.live, statut: String(g.status || ""),
      ligue: ligue(g).nom, code: ligue(g).code, ligueLogo: logoBasket(g),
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
    return Response.json({ matches: typeof dedupeMatchs === "function" ? dedupeMatchs(matches) : matches });
  } catch (e) {
    // SportAPI bloqué : on affiche les matchs d'API-Sports, sans pronostics
    try {
      const lots = [await apiSports(env, "basket", d)];
      let matches = lots.flat().map(x => {
        const m = deApiSports(x, "basket");
        return { ...m, statut: m.etat, direct: /^(Q[1-4]|OT|BT|HT)$/.test(m.etat) };
      });
      matches.sort((a, b) => /^NBA$/i.test(b.ligue) - /^NBA$/i.test(a.ligue));
      if (typeof dedupeMatchs === "function") matches = dedupeMatchs(matches);
      return Response.json({ matches: matches.slice(0, 150) });
    } catch (e2) {
      return Response.json({ erreur: e.message + " / " + e2.message }, { status: 502 });
    }
  }
}

// ---------- Analyse automatique des autres championnats (classements SportAPI) ----------
// Championnats déjà couverts par football-data.org (« pays » : code SportAPI comme GB-ENG, FR, ou nom en anglais)
const DEJA = [
  [/^(gb-eng|england)$/i, /^(english )?(premier league|(efl )?championship)$/i],
  [/^(es|spain)$/i, /^(spanish )?(la ?liga|primera divisi[oó]n)$/i],
  [/^(it|italy)$/i, /^(italian )?serie a$/i],
  [/^(de|germany)$/i, /^(german )?bundesliga$/i],
  [/^(fr|france)$/i, /^(french )?ligue 1$/i],
  [/^(nl|netherlands)$/i, /^(dutch )?eredivisie$/i],
  [/^(pt|portugal)$/i, /^(portuguese )?(primeira liga|liga portugal)$/i],
  [/^(br|brazil)$/i, /^(brazilian )?(serie a|s[eé]rie a|brasileir.*)$/i],
  [/.*/, /^(uefa )?champions league$/i]
];
const estPrincipal = (pays, ligue) => DEJA.some(([p, l]) => p.test(pays || "") && l.test(String(ligue).trim()));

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

// Noms d'équipes normalisés pour dédoublonner (Blackburn ≈ Blackburn Rovers)
const normNom = s => String(s || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
  .replace(/\b(fc|cf|sc|afc|united|city|town|rovers|athletic|hotspur|wanderers|albion|club)\b/g, "")
  .replace(/[^a-z0-9]/g, "");
const cleMatch = m => {
  const d = m.debut || m.utcDate || "";
  let j = "";
  try { j = d ? new Date(d).toISOString().slice(0, 10) : ""; } catch (e) {}
  return normNom(m.dom) + "|" + normNom(m.ext) + "|" + j;
};
const dedupeMatchs = liste => {
  const map = new Map();
  for (const m of liste) {
    const k = cleMatch(m);
    const prev = map.get(k);
    if (!prev) { map.set(k, m); continue; }
    map.set(k, {
      ...prev, ...m,
      main: prev.main || m.main,
      prono: m.prono || prev.prono,
      sd: m.sd != null ? m.sd : prev.sd,
      se: m.se != null ? m.se : prev.se,
      domLogo: m.domLogo || prev.domLogo,
      extLogo: m.extLogo || prev.extLogo
    });
  }
  return [...map.values()];
};

async function autres(env, d) {
  try {
    const liste = (await footApi(env, d)).filter(x => !estPrincipal(x.league_geo, x.league_name));
    const finisDuJour = () => liste.filter(x => ["FT", "AET", "PENS"].includes(x.status)).slice(0, 120)
      .map(x => ({ debut: utc(x.kickoff_utc), ligue: x.league_name, pays: x.league_geo || "", dom: x.home_team, domLogo: x.home_logo,
        ext: x.away_team, extLogo: x.away_logo, sd: x.home_score, se: x.away_score }));
    // Jours passés : les résultats seulement, jamais de pronostic après coup
    if (d < 0) return Response.json({ matches: dedupeMatchs(finisDuJour()) });
    const avenir = liste.filter(x => x.status === "Scheduled" && new Date(utc(x.kickoff_utc)) > Date.now());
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
    // Aujourd'hui : aussi les matchs terminés, dédupliqués avec les avenirs
    return Response.json({ matches: dedupeMatchs([...matches, ...finisDuJour()]).slice(0, 200) });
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
    let matches = data.filter(m => enCours(m.etat) && !estPrincipal(m.pays, m.ligue)).slice(0, 100);
    let prochains = data.filter(m => m.etat === "NS" && new Date(m.debut) > Date.now())
      .sort((a, b) => String(a.debut).localeCompare(String(b.debut))).slice(0, 10);
    if (typeof dedupeMatchs === "function") {
      matches = dedupeMatchs(matches);
      prochains = dedupeMatchs(prochains);
    }
    return Response.json({ matches, prochains });
  } catch (e) {
    return Response.json({ erreur: e.message }, { status: 502 });
  }
}

// Détail d'un match en direct : buteurs (événements) + composition (lineups) pour le schéma de terrain
async function directDetail(url, env) {
  const id = url.searchParams.get("id");
  const src = url.searchParams.get("src") || "s";
  if (!id) return Response.json({ erreur: "id manquant" }, { status: 400 });
  const cle = "dd:" + src + ":" + id;
  const m = memoire[cle];
  if (m && Date.now() < m.fin) return Response.json(m.data);
  try {
    let events = [], lineups = [], minute = null, sd = null, se = null;
    if (src === "a" && env.API_SPORTS_KEY) {
      const headers = { "x-apisports-key": env.API_SPORTS_KEY };
      const [evR, luR, fxR] = await Promise.all([
        fetch(`https://v3.football.api-sports.io/fixtures/events?fixture=${encodeURIComponent(id)}`, { headers }),
        fetch(`https://v3.football.api-sports.io/fixtures/lineups?fixture=${encodeURIComponent(id)}`, { headers }),
        fetch(`https://v3.football.api-sports.io/fixtures?id=${encodeURIComponent(id)}`, { headers })
      ]);
      const evJ = await evR.json().catch(() => ({}));
      const luJ = await luR.json().catch(() => ({}));
      const fxJ = await fxR.json().catch(() => ({}));
      if (Object.keys(evJ.errors || {}).length === 0) {
        events = (evJ.response || []).map(e => ({
          type: /goal/i.test(e.type) ? "goal" : /card/i.test(e.type) ? (String(e.detail || "").toLowerCase().includes("red") ? "red" : "yellow") : /subst/i.test(e.type) ? "sub" : "other",
          minute: e.time?.elapsed != null ? String(e.time.elapsed) + (e.time.extra ? "+" + e.time.extra : "") : "",
          joueur: e.player?.name || "?",
          assist: e.assist?.name || null,
          equipe: e.team?.name || "",
          cote: null
        }));
      }
      if (Object.keys(luJ.errors || {}).length === 0) {
        lineups = (luJ.response || []).map(t => ({
          equipe: t.team?.name || "",
          formation: t.formation || "",
          cote: null,
          joueurs: (t.startXI || []).map(p => ({
            nom: p.player?.name || "?",
            num: p.player?.number,
            pos: p.player?.pos || "",
            grid: p.player?.grid || null
          }))
        }));
      }
      const fx = fxJ.response?.[0];
      if (fx) {
        minute = fx.fixture?.status?.elapsed;
        sd = fx.goals?.home; se = fx.goals?.away;
        const homeId = fx.teams?.home?.id;
        for (const e of events) {
          const team = (evJ.response || []).find(x => x.player?.name === e.joueur && String(x.time?.elapsed) === String(e.minute).replace(/\+.*/, ""));
          // cote home/away via team id matching
        }
        for (const e of (evJ.response || [])) {
          const cote = e.team?.id === homeId ? "dom" : "ext";
          const type = /goal/i.test(e.type) ? "goal" : /card/i.test(e.type) ? (String(e.detail || "").toLowerCase().includes("red") ? "red" : "yellow") : /subst/i.test(e.type) ? "sub" : "other";
          const idx = events.findIndex(x => x.joueur === (e.player?.name || "?") && x.minute === (e.time?.elapsed != null ? String(e.time.elapsed) + (e.time.extra ? "+" + e.time.extra : "") : ""));
          if (idx >= 0) events[idx].cote = cote;
        }
        for (const t of lineups) {
          t.cote = t.equipe === fx.teams?.home?.name ? "dom" : "ext";
        }
      }
    } else {
      // SportAPI
      const detail = await sportApi(env, `/fixtures/${encodeURIComponent(id)}`, 60).catch(() => null);
      const evData = await sportApi(env, `/fixtures/${encodeURIComponent(id)}/events`, 60).catch(() => []);
      const rawEv = Array.isArray(evData) ? evData : (evData?.events || []);
      events = rawEv.map(e => ({
        type: /goal/i.test(e.event_type || e.type || "") ? "goal" : /red/i.test(e.event_type || e.type || e.extra_info || "") ? "red" : /yellow|card/i.test(e.event_type || e.type || "") ? "yellow" : /sub/i.test(e.event_type || e.type || "") ? "sub" : "other",
        minute: String(e.minute || e.time || "").replace(/'/g, ""),
        joueur: e.player_name || e.player || "?",
        assist: e.assist_name || e.assist || null,
        equipe: e.team_name || e.team || "",
        cote: /away|ext/i.test(e.team_side || e.side || "") ? "ext" : /home|dom/i.test(e.team_side || e.side || "") ? "dom" : null
      }));
      if (detail && !Array.isArray(detail)) {
        minute = detail.minute; sd = detail.home_score; se = detail.away_score;
      } else if (Array.isArray(detail) && detail[0]) {
        minute = detail[0].minute; sd = detail[0].home_score; se = detail[0].away_score;
      }
      // Lineups SportAPI (si disponibles)
      const luData = await sportApi(env, `/fixtures/${encodeURIComponent(id)}/lineups`, 300).catch(() => null);
      const rawLu = Array.isArray(luData) ? luData : (luData ? [luData] : []);
      if (rawLu.length) {
        lineups = rawLu.map(t => ({
          equipe: t.team_name || t.team || "",
          formation: t.formation || "",
          cote: /away/i.test(t.side || t.team_side || "") ? "ext" : "dom",
          joueurs: (t.startXI || t.starters || t.players || []).map(p => ({
            nom: p.name || p.player_name || "?",
            num: p.number || p.num,
            pos: p.position || p.pos || "",
            grid: p.grid || null
          }))
        }));
      }
    }
    // Balle indicative : côté du dernier but (pas un tracking GPS)
    const buts = events.filter(e => e.type === "goal");
    const dernierBut = buts[buts.length - 1];
    const data = {
      events, lineups, minute, sd, se,
      buteurs: {
        dom: events.filter(e => e.type === "goal" && e.cote === "dom").map(e => ({ nom: e.joueur, minute: e.minute, assist: e.assist })),
        ext: events.filter(e => e.type === "goal" && e.cote === "ext").map(e => ({ nom: e.joueur, minute: e.minute, assist: e.assist }))
      },
      balle: dernierBut ? { cote: dernierBut.cote, minute: dernierBut.minute } : null
    };
    memoire[cle] = { data, fin: Date.now() + 45000 };
    return Response.json(data);
  } catch (e) {
    if (m) return Response.json(m.data);
    return Response.json({ erreur: e.message }, { status: 502 });
  }
}

// ---------- Historique commun : rempli automatiquement, les visiteurs ne peuvent que le lire ----------
const jourDe = d => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Douala" }).format(new Date(d));
const appeler = async handler => {
  let data = null, ok = 200;
  const res = { setHeader() {}, status: c => { ok = c; return res; }, json: x => { data = x; } };
  await handler({}, res);
  return ok === 200 ? data : null;
};

// 4 tâches à tour de rôle (une toutes les 10 minutes) pour respecter les quotas
async function mettreAJour(env, quand) {
  globalThis.process ??= { env: {} };
  process.env.FOOTBALL_API_KEY = env.FOOTBALL_API_KEY;
  const texte = await env.BASE.get("carnet");
  const base = texte ? JSON.parse(texte) : { carnet: {}, maj: {} };
  const carnet = base.carnet;
  const doublon = /^(premier league|(english )?championship|french ligue 1|italian serie a|(spanish )?la ?liga|german bundesliga|dutch eredivisie|portuguese primeira liga|brazilian serie a)$/i;
  for (const k in carnet) if (k.startsWith("a|") && !carnet[k].score && doublon.test(carnet[k].ligue)) delete carnet[k];
  // Règle d'honnêteté : un pronostic n'est écrit ou modifié qu'AVANT le coup d'envoi
  const noter = (k, x) => { if (new Date(x.debut) > Date.now()) carnet[k] = x; };
  const finir = (k, h, a) => {
    if (h == null || a == null) return;
    const x = carnet[k];
    if (x && !x.score && new Date(x.debut) < Date.now()) x.score = [Number(h), Number(a)];
    // Aussi les clés proches (Blackburn vs Blackburn Rovers)
    const parts = String(k).split("|");
    if (parts.length >= 4) {
      const [, dom, ext, jour] = parts;
      for (const [ck, cx] of Object.entries(carnet)) {
        if (cx.score || ck === k) continue;
        const cp = ck.split("|");
        if (cp.length < 4 || cp[3] !== jour) continue;
        if (normNom(cp[1]) === normNom(dom) && normNom(cp[2]) === normNom(ext) && new Date(cx.debut) < Date.now())
          cx.score = [Number(h), Number(a)];
      }
    }
  };
  const tour = Math.floor(quand / 600000), tache = tour % 4, rang = Math.floor(tour / 4);

  if (tache === 0 || tache === 1) {
    const d = await appeler(matchs);
    if (!d) return;
    const auto = tache === 0 ? (await appeler(analyse))?.pronos || {} : {};
    for (const m of d.matches) {
      const k = "f|" + m.id, pari = auto[m.id]?.signal;
      if (pari && ["TIMED", "SCHEDULED"].includes(m.status))
        noter(k, { dom: m.homeTeam.shortName || m.homeTeam.name, ext: m.awayTeam.shortName || m.awayTeam.name, ligue: m.competition.name, debut: m.utcDate, pari });
      const s = m.score?.regularTime || m.score?.fullTime;
      if (m.status === "FINISHED") finir(k, s?.home, s?.away);
    }
  } else if (tache === 2) {
    const cle = m => "a|" + m.dom + "|" + m.ext + "|" + jourDe(m.debut);
    const jourVise = [0, 1, 2, 0, 1, 3, 0, 1, 4, 0, 1, 5, 0, 1, 6, 0, 1, 7][rang % 18];
    for (const m of (await (await autres(env, jourVise)).json()).matches || []) {
      const p = m.prono;
      const pari = p.p1 >= 55 ? "1" : p.p2 >= 55 ? "2" : p.o25 >= 55 ? "+2.5" : p.o15 >= 70 ? "+1.5" : null;
      if (pari) noter(cle(m), { dom: m.dom, ext: m.ext, ligue: m.ligue, debut: m.debut, pari });
    }
    for (const j of [-1, 0]) {
      for (const x of await footApi(env, j).catch(() => [])) {
        if (["FT", "AET", "PENS"].includes(x.status))
          finir(cle({ dom: x.home_team, ext: x.away_team, debut: utc(x.kickoff_utc) }), x.home_score, x.away_score);
      }
    }
  } else {
    const cle = m => "b|" + m.dom + "|" + m.ext + "|" + jourDe(m.debut);
    for (const d of [rang % 3, -1, 0]) {
      for (const m of (await (await basket(env, d)).json()).matches || []) {
        const p = m.prono;
        if (p && Math.max(p.p1, p.p2) >= 65)
          noter(cle(m), { dom: m.dom, ext: m.ext, ligue: m.ligue, debut: m.debut, pari: p.p1 > p.p2 ? "1" : "2", sport: "b" });
        if (!m.direct && !/postpon|cancel|susp|PST|CANC/i.test(m.statut) && Date.now() - new Date(m.debut) > 4 * 3600000 && m.sd !== m.se)
          finir(cle(m), m.sd, m.se);
      }
    }
  }

  const limite = Date.now() - 8 * 86400000;
  for (const k in carnet) if (new Date(carnet[k].debut) < limite) delete carnet[k];
  base.maj[["foot", "scores", "autres", "basket"][tache]] = new Date(quand).toISOString();
  await env.BASE.put("carnet", JSON.stringify(base));
}

// ---------- Comptes (pseudo + mot de passe) ----------
// Le mot de passe n'est jamais envoyé : le téléphone envoie une empreinte, que le serveur chiffre encore.
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const sha = async t => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)));
const alea = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const rep = (data, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
const profilPropre = p => ({
  avatar: ["⚽", "🏀", "🦁", "🔥", "👑", "⭐"].includes(p?.avatar) ? p.avatar : "⚽",
  theme: ["marine", "or", "stade", "neon", "clair"].includes(p?.theme) ? p.theme : "marine",
  favoris: Array.isArray(p?.favoris) ? p.favoris.slice(0, 50).map(x => String(x).slice(0, 60)) : []
});

async function compte(request, env) {
  if (!env.BASE) return rep({ erreur: "Comptes indisponibles." }, 502);
  if (request.method !== "POST" || !String(request.headers.get("content-type")).startsWith("application/json"))
    return rep({ erreur: "Demande refusée." }, 405);
  let d;
  try { const t = await request.text(); if (t.length > 8000) throw 0; d = JSON.parse(t); } catch (e) { return rep({ erreur: "Demande invalide." }, 400); }
  const pseudo = String(d.pseudo || "").trim(), id = "u:" + pseudo.toLowerCase();
  if (!/^[\p{L}\p{N}_.-]{3,20}$/u.test(pseudo)) return rep({ erreur: "Pseudo : 3 à 20 lettres ou chiffres, sans espace." }, 400);
  const user = JSON.parse(await env.BASE.get(id) || "null");
  const ouvrir = async u => {
    const jeton = alea(32);
    u.jetons = [await sha(jeton), ...(u.jetons || [])].slice(0, 5); // 5 appareils au maximum
    await env.BASE.put(id, JSON.stringify(u));
    return rep({ pseudo: u.pseudo, jeton, profil: u.profil });
  };

  if (d.action === "creer" || d.action === "connexion") {
    if (!/^[0-9a-f]{64}$/.test(d.cle || "")) return rep({ erreur: "Mot de passe invalide." }, 400);
    if (d.action === "creer") {
      if (d.majeur !== true) return rep({ erreur: "Réservé aux plus de 18 ans." }, 400);
      if (user) return rep({ erreur: "Ce pseudo est déjà pris." }, 409);
      // 20 comptes par jour et par connexion, contre les robots
      const ip = "ip:" + await sha(request.headers.get("cf-connecting-ip") || "?");
      const n = Number(await env.BASE.get(ip)) || 0;
      if (n >= 20) return rep({ erreur: "Trop de comptes créés. Réessayez demain." }, 429);
      await env.BASE.put(ip, String(n + 1), { expirationTtl: 86400 });
      const sel = alea(16);
      return ouvrir({ pseudo, sel, mdp: await sha(sel + d.cle), profil: profilPropre(d.profil), echecs: 0 });
    }
    if (user?.bloque > Date.now()) return rep({ erreur: "Trop d’essais. Réessayez dans 15 minutes." }, 429);
    if (!user || user.mdp !== await sha(user.sel + d.cle)) {
      if (user) {
        user.echecs = (user.echecs || 0) + 1;
        if (user.echecs >= 8) { user.bloque = Date.now() + 900000; user.echecs = 0; }
        await env.BASE.put(id, JSON.stringify(user));
      }
      return rep({ erreur: "Pseudo ou mot de passe incorrect." }, 401);
    }
    user.echecs = 0; delete user.bloque;
    return ouvrir(user);
  }

  const marque = await sha(String(d.jeton || ""));
  if (!user || !(user.jetons || []).includes(marque)) return rep({ erreur: "Session expirée. Reconnectez-vous." }, 401);
  if (d.action === "sauver") {
    user.profil = profilPropre(d.profil);
    await env.BASE.put(id, JSON.stringify(user));
  } else if (d.action === "deconnexion") {
    user.jetons = user.jetons.filter(x => x !== marque);
    await env.BASE.put(id, JSON.stringify(user));
  } else if (d.action === "supprimer") {
    await env.BASE.delete(id);
  } else if (d.action !== "lire") return rep({ erreur: "Action inconnue." }, 400);
  return rep({ pseudo: user.pseudo, profil: user.profil });
}

// ---------- Scores : tous les matchs d'un jour ; les jours terminés sont gardés dans la base ----------
async function scoresJour(env, s, d) {
  const date = jourDouala(d), cle = "sc:" + s + ":" + date;
  if (d < 0 && env.BASE) {
    const garde = await env.BASE.get(cle);
    if (garde) return JSON.parse(garde);
  }
  const etat = (fini, direct, reporte) => fini ? "fini" : direct ? "direct" : reporte ? "reporte" : "avenir";
  let liste = [], complet = true;
  if (s === "foot") {
    globalThis.process ??= { env: {} };
    process.env.FOOTBALL_API_KEY = env.FOOTBALL_API_KEY;
    const principal = await appeler(matchs);
    if (!principal) complet = false;
    for (const m of principal?.matches || []) {
      if (jourDe(m.utcDate) !== date) continue;
      const sc = m.score?.regularTime || m.score?.fullTime || {};
      liste.push({ debut: m.utcDate, ligue: m.competition.name, ligueLogo: m.competition.emblem, pays: "", main: true,
        etat: etat(m.status === "FINISHED", ["IN_PLAY", "PAUSED"].includes(m.status), ["POSTPONED", "CANCELLED", "SUSPENDED"].includes(m.status)),
        dom: m.homeTeam.shortName || m.homeTeam.name, domLogo: m.homeTeam.crest,
        ext: m.awayTeam.shortName || m.awayTeam.name, extLogo: m.awayTeam.crest, sd: sc.home, se: sc.away });
    }
    try {
      const autresMatchs = await relais(
        async () => (await footApi(env, d)).map(footDeSportApi),
        async () => (await apiSports(env, "foot", d)).map(x => deApiSports(x, "foot")));
      for (const m of autresMatchs) {
        if (principal && estPrincipal(m.pays, m.ligue)) continue;
        liste.push({ ...m, etat: etat(["FT", "AET", "PEN"].includes(m.etat), enCours(m.etat), ["PST", "CANC", "ABD", "SUSP"].includes(m.etat)) });
      }
    } catch (e) { complet = false; }
  } else {
    try {
      const lot = await relais(
        async () => (await basketApi(env, d)).map(basketDeSportApi),
        async () => (await apiSports(env, "basket", d)).map(x => deApiSports(x, "basket")));
      liste = lot.map(m => ({ ...m, etat: etat(["FT", "AOT"].includes(m.etat),
        /^(LIVE|Q[1-4]|OT|BT|HT)$/.test(m.etat), ["PST", "CANC", "SUSP", "POST"].includes(m.etat)) }));
    } catch (e) { complet = false; }
  }
  if (!liste.length && !complet) throw new Error("fournisseurs indisponibles");
  liste = dedupeMatchs(liste);
  liste.sort((a, b) => (b.main ? 1 : 0) - (a.main ? 1 : 0) || String(a.debut).localeCompare(String(b.debut)));
  const data = { matches: liste.slice(0, 1000), complet };
  // Enregistré pour de bon quand la journée est complète et qu'aucun match n'est encore en cours
  if (d < 0 && env.BASE && complet && liste.length && !liste.some(m => m.etat === "direct" || (d === -1 && m.etat === "avenir")))
    await env.BASE.put(cle, JSON.stringify(data), { expirationTtl: 9 * 86400 });
  return data;
}

async function scores(url, env) {
  const s = url.searchParams.get("s") === "basket" ? "basket" : "foot", d = decalage(url);
  const cle = "scores:" + s + d, m = memoire[cle];
  if (m && Date.now() < m.fin) return Response.json(m.data);
  try {
    const data = await scoresJour(env, s, d);
    memoire[cle] = { data, fin: Date.now() + (d < 0 ? 3600 : d ? 10800 : 120) * 1000 };
    return Response.json(data);
  } catch (e) {
    if (m) return Response.json(m.data);
    return Response.json({ erreur: e.message }, { status: 502 });
  }
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      await mettreAJour(env, event.scheduledTime);
      // Enregistre les scores de la veille, même sans visiteur (une fois par heure, un sport à la fois)
      const tour = Math.floor(event.scheduledTime / 600000);
      if (tour % 6 === 5) await scoresJour(env, Math.floor(tour / 6) % 2 ? "basket" : "foot", -1).catch(() => {});
    })());
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url), chemin = url.pathname;
    if (chemin === "/api/sports") return sports(url, env);
    if (chemin === "/api/basket") return basket(env, decalage(url));
    if (chemin === "/api/autres") return autres(env, decalage(url));
    if (chemin === "/api/direct") return direct(env);
    if (chemin === "/api/direct-detail") return directDetail(url, env);
    if (chemin === "/api/compte") return compte(request, env);
    if (chemin === "/api/scores") return scores(url, env);
    if (chemin === "/api/historique") {
      if (!env.BASE) return Response.json({ erreur: "base absente" }, { status: 502 });
      const texte = await env.BASE.get("carnet", { cacheTtl: 60 });
      return new Response(texte || '{"carnet":{},"maj":{}}', { headers: { "content-type": "application/json" } });
    }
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
