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

// --- Modules d'analyse v2 (force, forme, H2H, fatigue) → proba + confiance + motifs ---
function poissonVec(l, max = 10) {
  const p = [Math.exp(-Math.max(0.05, l))];
  for (let k = 1; k <= max; k++) p[k] = p[k - 1] * l / k;
  return p;
}

function h2hStats(finis, idDom, idExt) {
  const confront = finis.filter(x => {
    const ids = [x.homeTeam.id, x.awayTeam.id];
    return ids.includes(idDom) && ids.includes(idExt);
  }).slice(-8);
  if (!confront.length) return { n: 0, bpDom: 0, bpExt: 0, vDom: 0, vExt: 0, nuls: 0, lignes: [] };
  let bpDom = 0, bpExt = 0, vDom = 0, vExt = 0, nuls = 0;
  const lignes = confront.map(x => {
    const s = score(x);
    const domIsHome = x.homeTeam.id === idDom;
    const gDom = domIsHome ? s.home : s.away;
    const gExt = domIsHome ? s.away : s.home;
    bpDom += gDom; bpExt += gExt;
    if (gDom > gExt) vDom++;
    else if (gExt > gDom) vExt++;
    else nuls++;
    return `${x.homeTeam.shortName || x.homeTeam.name} ${s.home} - ${s.away} ${x.awayTeam.shortName || x.awayTeam.name}`;
  });
  const n = confront.length;
  return { n, bpDom: bpDom / n, bpExt: bpExt / n, vDom, vExt, nuls, lignes };
}

function facteurFatigue(repos) {
  if (repos == null || repos < 0) return 1;
  if (repos <= 2) return 0.92;
  if (repos >= 7) return 1.04;
  return 1;
}

function facteurForme(formeStr) {
  if (!formeStr) return 1;
  const pts = { V: 1, N: 0.5, D: 0 };
  const arr = [...String(formeStr)];
  if (!arr.length) return 1;
  let s = 0, w = 0;
  arr.forEach((c, i) => { const poids = i + 1; s += (pts[c] ?? 0.5) * poids; w += poids; });
  const moy = w ? s / w : 0.5;
  return 0.92 + moy * 0.16;
}

// forces d'attaque et de défense ajustées à la valeur des adversaires
function forces(finis, prec, date) {
 const P = { demi: 300, k: 5, wp: 0.7, promu: 0.85 }; // réglés sur les saisons 2019-2023
 const L=[];for(const [l,w0] of [[prec,P.wp],[finis,1]])for(const m of l){const s=m.score.regularTime||m.score.fullTime,age=(new Date(date)-new Date(m.utcDate))/864e5;
  L.push([m.homeTeam.id,m.awayTeam.id,s.home,s.away,w0*Math.pow(.5,age/P.demi)])}
 let W=0,H=0,A=0;for(const x of L){W+=x[4];H+=x[4]*x[2];A+=x[4]*x[3]}
 const mh=(H+1.5*10)/(W+10),ma=(A+1.15*10)/(W+10);
 const T={},anciens=new Set(prec.flatMap(m=>[m.homeTeam.id,m.awayTeam.id]));
 const eq=id=>T[id]??={a:1,d:1,pa:anciens.size&&!anciens.has(id)?P.promu:1,pd:anciens.size&&!anciens.has(id)?2-P.promu:1};
 for(const x of L){eq(x[0]);eq(x[1])}
 for(let it=0;it<12;it++){
  const na={},ea={},nd={},ed={};
  for(const [h,a,gh,ga,w] of L){
   na[h]=(na[h]||0)+w*gh;ea[h]=(ea[h]||0)+w*mh*T[a].d; na[a]=(na[a]||0)+w*ga;ea[a]=(ea[a]||0)+w*ma*T[h].d;
   nd[h]=(nd[h]||0)+w*ga;ed[h]=(ed[h]||0)+w*ma*T[a].a; nd[a]=(nd[a]||0)+w*gh;ed[a]=(ed[a]||0)+w*mh*T[h].a;}
  for(const id in T){const t=T[id],k=P.k;t.a=((na[id]||0)+k*t.pa*1.3)/((ea[id]||0)+k*1.3);t.d=((nd[id]||0)+k*t.pd*1.3)/((ed[id]||0)+k*1.3)}
 }
 return { mh, ma, eq };
}
function analyser(m, finis, rangs, f = forces(finis, [], m.utcDate)) {
  const ld = joues(finis, m.homeTeam.id), le = joues(finis, m.awayTeam.id);
  if (ld.length < 5 || le.length < 5) return null;
  const d = bilan(ld, m.homeTeam.id, rangs, true, m.utcDate);
  const e = bilan(le, m.awayTeam.id, rangs, false, m.utcDate);
  // Forces d'attaque et de défense ajustées à la valeur des adversaires
  const fd = f.eq(m.homeTeam.id), fe = f.eq(m.awayTeam.id);
  let lh = f.mh * fd.a * fe.d;
  let la = f.ma * fe.a * fd.d;
  lh *= facteurForme(d.stats.forme);
  la *= facteurForme(e.stats.forme);
  lh *= facteurFatigue(d.stats.repos);
  la *= facteurFatigue(e.stats.repos);
  const h2h = h2hStats(finis, m.homeTeam.id, m.awayTeam.id);
  if (h2h.n >= 2) {
    const ww = Math.min(0.25, 0.08 * h2h.n);
    lh = lh * (1 - ww) + h2h.bpDom * ww;
    la = la * (1 - ww) + h2h.bpExt * ww;
  }
  lh = Math.max(0.2, Math.min(3.8, lh));
  la = Math.max(0.2, Math.min(3.8, la));
  const h = poissonVec(lh), a = poissonVec(la);
  // Correction des petits scores (Dixon-Coles) : la loi de Poisson sous-estime les nuls
  const R = -0.08, corr = (i, j) => i > 1 || j > 1 ? 1 : i + j === 0 ? 1 - lh * la * R : i === 0 && j === 1 ? 1 + lh * R : i === 1 && j === 0 ? 1 + la * R : 1 - R;
  const t = { "1": 0, N: 0, "2": 0, "+1.5": 0, "+2.5": 0, total: 0 };
  h.forEach((ph, i) => a.forEach((pa, j) => {
    const p = ph * pa * corr(i, j);
    t.total += p;
    t[i > j ? "1" : i < j ? "2" : "N"] += p;
    if (i + j > 1) t["+1.5"] += p;
    if (i + j > 2) t["+2.5"] += p;
  }));
  for (const k of ["1", "N", "2", "+1.5", "+2.5"]) t[k] /= t.total;
  const scores = [], totaux = [];
  h.forEach((ph, i) => a.forEach((pa, j) => {
    const p = (ph * pa * corr(i, j)) / t.total;
    scores.push([`${i} - ${j}`, p]);
    totaux[i + j] = (totaux[i + j] || 0) + p;
  }));
  const exacts = scores.sort((x, y) => y[1] - x[1]).slice(0, 3).map(([s, p]) => [s, pc(p)]);
  const buts = totaux.indexOf(Math.max(...totaux.filter(v => v != null)));
  let btts = 0, moins35 = 0;
  h.forEach((ph, i) => a.forEach((pa, j) => {
    const p = (ph * pa * corr(i, j)) / t.total;
    if (i && j) btts += p;
    if (i + j < 4) moins35 += p;
  }));
  const plus = {
    c1x: pc(t["1"] + t.N), cx2: pc(t.N + t["2"]), c12: pc(t["1"] + t["2"]),
    btts: pc(btts), m35: pc(moins35),
    cageD: pc(poissonVec(la)[0]), cageE: pc(poissonVec(lh)[0])
  };
  let confiance = 40;
  confiance += Math.min(20, Math.min(ld.length, le.length));
  const ecart = Math.abs(t["1"] - t["2"]);
  confiance += Math.min(18, Math.round(ecart * 40));
  if (h2h.n >= 3) confiance += 6;
  if (h2h.n >= 5) confiance += 4;
  if (d.stats.repos != null && e.stats.repos != null) confiance += 4;
  if ((d.stats.repos ?? 5) <= 2 || (e.stats.repos ?? 5) <= 2) confiance -= 8;
  if (ld.length < 8 || le.length < 8) confiance -= 6;
  confiance = Math.max(15, Math.min(92, confiance));
  // Seuils prudents : moins de signaux, mais plus fiables
  let signal = null;
  if (t["1"] >= 0.60 && t["1"] > t["2"]) signal = "1";
  else if (t["2"] >= 0.55) signal = "2";
  else if (t["+2.5"] >= 0.62) signal = "+2.5";
  else if (t["+1.5"] >= 0.78) signal = "+1.5";
  const motifs = [];
  const nomD = m.homeTeam.shortName || m.homeTeam.name;
  const nomE = m.awayTeam.shortName || m.awayTeam.name;
  if (t["1"] >= 0.5) motifs.push(`${nomD} favori à domicile (${pc(t["1"])} %)`);
  else if (t["2"] >= 0.5) motifs.push(`${nomE} favori à l'extérieur (${pc(t["2"])} %)`);
  else motifs.push("Équilibre 1X2, sans favori net");
  if (d.stats.forme) motifs.push(`Forme ${nomD} : ${d.stats.forme}`);
  if (e.stats.forme) motifs.push(`Forme ${nomE} : ${e.stats.forme}`);
  if (h2h.n >= 2) motifs.push(`H2H (${h2h.n}) : ${h2h.vDom}V-${h2h.nuls}N-${h2h.vExt}D pour ${nomD}`);
  if ((d.stats.repos ?? 99) <= 2) motifs.push(`${nomD} : peu de repos (${d.stats.repos} j)`);
  if ((e.stats.repos ?? 99) <= 2) motifs.push(`${nomE} : peu de repos (${e.stats.repos} j)`);
  if (t["+2.5"] >= 0.55) motifs.push(`Match ouvert : +2,5 à ${pc(t["+2.5"])} %`);
  else if (t["+2.5"] <= 0.42) motifs.push(`Profil fermé : +2,5 seulement à ${pc(t["+2.5"])} %`);
  if (confiance < 50) motifs.push("Confiance limitée : échantillon ou contexte fragile");
  motifs.push("Sans xG ni absences : vérifier blessures avant mise");
  return {
    signal, p: signal ? pc(t[signal]) : null,
    p1: pc(t["1"]), pn: pc(t.N), p2: pc(t["2"]),
    o15: pc(t["+1.5"]), o25: pc(t["+2.5"]),
    xd: +lh.toFixed(1), xe: +la.toFixed(1),
    dom: d.stats, ext: e.stats,
    h2h: h2h.lignes,
    h2hResume: h2h.n ? { n: h2h.n, vDom: h2h.vDom, nuls: h2h.nuls, vExt: h2h.vExt } : null,
    exacts, buts, pbuts: pc(totaux[buts] || 0), plus,
    confiance, motifs: motifs.slice(0, 6), version: "v2"
  };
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
    const termines = liste => liste.filter(m => m.status === "FINISHED" && score(m).home != null);
    // Les saisons en cours d'abord, pour respecter la limite de football-data.org
    const saisons = await Promise.all(codes.map(code => lire(`/competitions/${code}/matches`).catch(() => null)));
    // Saison précédente : sert de base quand la saison en cours est courte (gardée une semaine)
    const anciennes = await Promise.all(codes.map(async (code, i) => {
      const annee = Number(String(saisons[i]?.matches?.[0]?.season?.startDate || "").slice(0, 4));
      if (!annee) return [];
      try {
        const r = await fetch(`${API}/competitions/${code}/matches?season=${annee - 1}`, {
          headers: { "X-Auth-Token": process.env.FOOTBALL_API_KEY },
          cf: { cacheTtlByStatus: { "200-299": 604800, "300-599": 0 }, cacheEverything: true }
        });
        return r.ok ? termines((await r.json()).matches) : [];
      } catch (e) { return []; }
    }));
    await Promise.all(codes.map(async (code, i) => {
      try {
        const saison = saisons[i];
        const finis = termines(saison.matches);
        const rangs = classement(finis);
        const f = forces(finis, anciennes[i], new Date());
        for (const m of avenir.filter(x => x.competition.code === code)) {
          const resultat = analyser(m, finis, rangs, f);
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

// Logos SportAPI : servis par notre site, la clé reste secrète
const lg = (s, id, autre) => id ? `/api/logo?s=${s}&id=${id}&v=2` : autre;
let appelsLogo = { jour: "", n: 0 };

async function logo(url, env) {
  const s = url.searchParams.get("s"), id = url.searchParams.get("id") || "";
  const absent = () => new Response("", { status: 404, headers: { "cache-control": "public, max-age=3600" } });
  if (!["foot", "basket", "lb"].includes(s) || !/^\d{1,9}$/.test(id)) return absent();
  // Petite image SVG = bouclier de remplacement : on préfère les initiales
  const bidon = (corps, type) => type.includes("svg") && corps.byteLength < 1500;
  const envoyer = (corps, type) => new Response(corps, { headers: {
    "content-type": type, "cache-control": "public, max-age=2592000",
    "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" } });
  const cle = "logo:" + s + ":" + id;
  try {
    // Chaque logo n'est demandé qu'une fois au fournisseur, puis gardé dans la base
    const g = env.BASE && await env.BASE.getWithMetadata(cle, "arrayBuffer");
    if (g?.value) return bidon(g.value, g.metadata?.type || "") ? absent() : envoyer(g.value, g.metadata?.type || "image/png");
    const jour = jourDouala(0);
    if (appelsLogo.jour !== jour) appelsLogo = { jour, n: 0 };
    if (!env.SPORTAPI_KEY || appelsLogo.n >= 150) return absent(); // ménage le quota des matchs
    appelsLogo.n++;
    const r = await fetch(`https://sportapi.ai/api/${s === "foot" ? "" : "basketball/"}${s === "lb" ? "leagues" : "teams"}/${id}/logo`, {
      headers: { "X-Api-Key": env.SPORTAPI_KEY },
      cf: { cacheTtlByStatus: { "200-299": 2592000, "300-599": 0 }, cacheEverything: true }
    });
    const type = String(r.headers.get("content-type") || "").split(";")[0];
    if (!r.ok || !type.startsWith("image/")) return absent();
    const corps = await r.arrayBuffer();
    if (env.BASE && corps.byteLength < 200000)
      await env.BASE.put(cle, corps, { expirationTtl: 60 * 86400, metadata: { type } }).catch(() => {});
    return bidon(corps, type) ? absent() : envoyer(corps, type);
  } catch (e) {
    return absent();
  }
}

// Mise au même format, quel que soit le fournisseur
const points = v => v && typeof v === "object" ? v.total : v;
const deApiSports = (x, s) => {
  const foot = s === "foot";
  return {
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
  debut: utc(x.kickoff_utc), etat: ETATS[x.status] || "LIVE", ligue: x.league_name, pays: x.league_geo || "",
  dom: x.home_team, domLogo: lg("foot", x.home_id, x.home_logo), ext: x.away_team, extLogo: lg("foot", x.away_id, x.away_logo), sd: x.home_score, se: x.away_score
});
const nomLigue = g => typeof g.league === "object" && g.league ? g.league.name : String(g.league);
const logoBasket = g => g.league?.id ? lg("lb", g.league.id) : undefined;
const basketDeSportApi = g => ({
  debut: utc(g.start), ligue: nomLigue(g), ligueLogo: logoBasket(g), pays: "",
  etat: g.live ? "LIVE" : /postpon|cancel|susp/i.test(g.status) ? "PST" : new Date(utc(g.start)) > Date.now() ? "NS" : "FT",
  dom: g.home?.name, domLogo: lg("basket", g.home?.id, g.home?.logo_url), ext: g.away?.name, extLogo: lg("basket", g.away?.id, g.away?.logo_url),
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
    const data = { matches: dedupeMatchs(liste).slice(0, 1000) };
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
        x.home_team, lg("foot", x.home_id, x.home_logo), x.away_team, lg("foot", x.away_id, x.away_logo), x.home_score, x.away_score)))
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
      dom: g.home?.name, domId: g.home?.id, domLogo: lg("basket", g.home?.id, g.home?.logo_url), sd: g.home?.score,
      ext: g.away?.name, extId: g.away?.id, extLogo: lg("basket", g.away?.id, g.away?.logo_url), se: g.away?.score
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
      const lots = [await apiSports(env, "basket", d)];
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
  const moyenne = (l, f) => l.length ? l.reduce((s, x) => s + f(x), 0) / l.length : 0;
  const equipe = (r, chezElle) => {
    const forme = (r.form || []).filter(x => x.home_score != null && x.away_score != null)
      .map(x => ({ dom: !!x.is_home, bp: x.is_home ? x.home_score : x.away_score, bc: x.is_home ? x.away_score : x.home_score }));
    const lieu = forme.filter(x => x.dom === chezElle);
    const bp = r.goals_for / r.played, bc = r.goals_against / r.played;
    const formeStr = forme.slice(-6).map(x => x.bp > x.bc ? "V" : x.bp < x.bc ? "D" : "N").join("");
    return {
      attaque: lieu.length >= 3 ? 0.6 * bp + 0.4 * moyenne(lieu, x => x.bp) : bp,
      defense: lieu.length >= 3 ? 0.6 * bc + 0.4 * moyenne(lieu, x => x.bc) : bc,
      formeStr,
      stats: { rang: r.position, pts: r.points, bp: +bp.toFixed(1), bc: +bc.toFixed(1), forme: formeStr }
    };
  };
  const d = equipe(dom, true), e = equipe(ext, false);
  let lh = (d.attaque + e.defense) / 2 * 1.1 * facteurForme(d.formeStr);
  let la = (e.attaque + d.defense) / 2 * 0.9 * facteurForme(e.formeStr);
  if (!(lh >= 0 && la >= 0)) return null;
  lh = Math.max(0.2, Math.min(3.5, lh));
  la = Math.max(0.2, Math.min(3.5, la));
  const h = poissonVec(lh, 8), a = poissonVec(la, 8);
  const t = { "1": 0, N: 0, "2": 0, o15: 0, o25: 0, btts: 0 }, scores = [];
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
  if (total <= 0) return null;
  const pct = v => Math.round(v / total * 100);
  const p1 = pct(t["1"]), pn = pct(t.N), p2 = pct(t["2"]), o25 = pct(t.o25);
  let confiance = 35 + Math.min(15, Math.min(dom.played, ext.played));
  confiance += Math.min(15, Math.round(Math.abs(p1 - p2) * 0.35));
  confiance = Math.max(20, Math.min(80, confiance));
  let signal = null;
  if (confiance >= 48) {
    if (p1 >= 55 && p1 >= p2 && p1 >= pn) signal = "1";
    else if (p2 >= 55 && p2 >= p1 && p2 >= pn) signal = "2";
    else if (o25 >= 58) signal = "+2.5";
  }
  const motifs = [];
  if (p1 >= 50) motifs.push(`Domicile favori (${p1} %)`);
  else if (p2 >= 50) motifs.push(`Extérieur favori (${p2} %)`);
  else motifs.push("Match équilibré");
  if (d.formeStr) motifs.push(`Forme dom. : ${d.formeStr}`);
  if (e.formeStr) motifs.push(`Forme ext. : ${e.formeStr}`);
  motifs.push("Basé sur classement / forme — pas d'absences ni xG");
  return {
    p1, pn, p2, o15: pct(t.o15), o25, btts: pct(t.btts),
    exacts: scores.sort((x, y) => y[1] - x[1]).slice(0, 3).map(([s, p]) => [s, pct(p)]),
    dom: d.stats, ext: e.stats,
    signal, p: signal ? (signal === "1" ? p1 : signal === "2" ? p2 : o25) : null,
    confiance, motifs, xd: +lh.toFixed(1), xe: +la.toFixed(1), version: "v2"
  };
}


// Normalisation noms d'équipes + déduplication globale
const normNom = s => String(s || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
  .replace(/\b(fc|cf|sc|afc|united|city|town|rovers|athletic|hotspur|wanderers|albion|club|de)\b/g, "")
  .replace(/[^a-z0-9]/g, "");
const dedupeMatchs = liste => {
  if (!Array.isArray(liste)) return [];
  const map = new Map();
  for (const m of liste) {
    const d = m.debut || m.utcDate || "";
    let j = "";
    try { j = d ? new Date(d).toISOString().slice(0, 10) : ""; } catch (e) {}
    const k = normNom(m.dom || m.homeTeam?.shortName || m.homeTeam?.name) + "|" + normNom(m.ext || m.awayTeam?.shortName || m.awayTeam?.name) + "|" + j;
    const prev = map.get(k);
    if (!prev) { map.set(k, m); continue; }
    map.set(k, {
      ...prev, ...m,
      main: prev.main || m.main,
      prono: m.prono || prev.prono,
      sd: m.sd != null ? m.sd : prev.sd,
      se: m.se != null ? m.se : prev.se,
      score: m.score || prev.score,
      minute: m.minute ?? prev.minute,
      domLogo: m.domLogo || prev.domLogo,
      extLogo: m.extLogo || prev.extLogo,
      id: m.id ?? prev.id,
      src: m.src || prev.src
    });
  }
  return [...map.values()];
};

async function autres(env, d) {
  try {
    const liste = (await footApi(env, d)).filter(x => !estPrincipal(x.league_geo, x.league_name));
    // Jours passés : les résultats seulement, jamais de pronostic après coup
    if (d < 0) return Response.json({ matches: dedupeMatchs(liste.filter(x => ["FT", "AET", "PENS"].includes(x.status)).slice(0, 120)
      .map(x => ({ debut: utc(x.kickoff_utc), ligue: x.league_name, pays: x.league_geo || "", dom: x.home_team, domLogo: lg("foot", x.home_id, x.home_logo),
        ext: x.away_team, extLogo: lg("foot", x.away_id, x.away_logo), sd: x.home_score, se: x.away_score }))) });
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
        dom: x.home_team, domLogo: lg("foot", x.home_id, x.home_logo), ext: x.away_team, extLogo: lg("foot", x.away_id, x.away_logo), prono });
    }
    // Matchs finis du jour (pour coller les scores côté client)
    const finisDuJour = liste.filter(x => ["FT", "AET", "PENS"].includes(x.status)).map(x => ({
      debut: utc(x.kickoff_utc), ligue: x.league_name, pays: x.league_geo || "",
      dom: x.home_team, domLogo: lg("foot", x.home_id, x.home_logo), ext: x.away_team, extLogo: lg("foot", x.away_id, x.away_logo),
      sd: x.home_score, se: x.away_score, status: "FT"
    }));
    const fusion = dedupeMatchs([...matches, ...finisDuJour]);
    return Response.json({ matches: fusion.slice(0, 200) });
  } catch (e) {
    return Response.json({ erreur: e.message }, { status: 502 });
  }
}

// ---------- Direct : tous les championnats ----------
const enCours = etat => ["LIVE", "1H", "HT", "2H", "ET", "BT", "P", "INT"].includes(etat);

async function basketDirect(env) {
  try {
    const liste = await relais(
      async () => (await sportApi(env, `/basketball/games/date/${jourDouala(0)}?tz=Africa/Douala&direct=1`, 600)).map(basketDeSportApi),
      async () => (await apiSports(env, "basket", 0)).map(x => deApiSports(x, "basket")));
    return dedupeMatchs(liste.filter(m => /^(LIVE|Q[1-4]|OT|BT|HT)$/.test(m.etat))).slice(0, 60);
  } catch (e) { return null; }
}

async function direct(env) {
  const basket = await basketDirect(env);
  try {
    const data = await relais(
      async () => {
        // « ?direct=1 » : cache séparé de 10 minutes, pour ménager le quota
        const jour = await sportApi(env, `/fixtures/date/${jourDouala(0)}?direct=1`, 300);
        return jour.map(x => ({ ...footDeSportApi(x), minute: x.minute, id: "s" + x.id }));
      },
      async () => (await apiSports(env, "foot", 0)).map(x => ({ ...deApiSports(x, "foot"), minute: x.fixture.status.elapsed, id: "a" + x.fixture.id }))
    );
    // Les grands championnats sont inclus : eux aussi ont les buteurs et les cartons
    let matches = data.filter(m => enCours(m.etat)).map(m => estPrincipal(m.pays, m.ligue) ? { ...m, main: true } : m)
      .sort((a, b) => (b.main ? 1 : 0) - (a.main ? 1 : 0)).slice(0, 100);
    let prochains = data.filter(m => m.etat === "NS" && new Date(m.debut) > Date.now())
      .sort((a, b) => String(a.debut).localeCompare(String(b.debut))).slice(0, 30);
    matches = dedupeMatchs(matches);
    prochains = dedupeMatchs(prochains);
    return Response.json({ matches, prochains, basket });
  } catch (e) {
    if (basket) return Response.json({ matches: [], prochains: [], basket });
    return Response.json({ erreur: e.message }, { status: 502 });
  }
}

// Buteurs et cartons : demandés seulement quand un visiteur ouvre un match (gardés 3 minutes)
const genre = (type, detail) => /own.?goal|^goal|penalty.?goal|^penalty$/i.test(type) ? "but"
  : /red|second.?yellow/i.test(type + " " + detail) ? "rouge" : /yellow/i.test(type + " " + detail) ? "jaune" : null;
let appelsDetail = { jour: "", n: 0 };
async function detailSportApi(env, id) {
  const chemin = `/fixtures/${id}/events`;
  if (!(memoire[chemin] && Date.now() < memoire[chemin].fin)) {
    const jour = jourDouala(0);
    if (appelsDetail.jour !== jour) appelsDetail = { jour, n: 0 };
    if (++appelsDetail.n > 200) throw new Error("limite du jour"); // ménage le quota des matchs
  }
  const liste = await sportApi(env, chemin, 180);
  return liste.map(e => {
    const info = String(e.extra_info || ""), type = String(e.event_type || "");
    return { genre: genre(type, info), minute: String(e.minute ?? "").replace(/['’]/g, ""), cote: e.team_side, joueur: e.player_name,
      note: /own/i.test(type + info) ? "csc" : /penalty/i.test(type + info) && !/miss/i.test(type + info) ? "pén." : "" };
  }).filter(e => e.genre);
}

// Détail live : buteurs (events) + compos (lineups) pour schéma de terrain
async function directDetail(url, env) {
  let id = url.searchParams.get("id") || "";
  if (/^s\d{1,10}$/.test(id)) {
    try { return Response.json({ faits: await detailSportApi(env, id.slice(1)) }); }
    catch (e) { return Response.json({ erreur: "détail indisponible" }, { status: 502 }); }
  }
  id = id.replace(/^a/, "");
  if (!/^\d{1,10}$/.test(id)) return Response.json({ erreur: "id invalide" }, { status: 400 });
  const gardeCle = "detail:" + id, garde = memoire[gardeCle];
  if (garde && Date.now() < garde.fin) return Response.json(garde.data);
  try {
    let events = [], lineups = [], minute = null, sd = null, se = null;
    try {
      const fx = await relais(
        async () => {
          const r = await fetch(`https://v3.football.api-sports.io/fixtures?id=${id}`, {
            headers: { "x-apisports-key": env.APISPORTS_KEY || env.API_SPORTS_KEY || "" }
          });
          if (!r.ok) throw new Error("api-sports " + r.status);
          const j = await r.json();
          return j.response?.[0];
        }
      );
      if (fx) {
        minute = fx.fixture?.status?.elapsed ?? null;
        sd = fx.goals?.home; se = fx.goals?.away;
      }
    } catch (e) {}
    try {
      const ev = await relais(
        async () => {
          const r = await fetch(`https://v3.football.api-sports.io/fixtures/events?fixture=${id}`, {
            headers: { "x-apisports-key": env.APISPORTS_KEY || env.API_SPORTS_KEY || "" }
          });
          if (!r.ok) throw new Error("events " + r.status);
          return (await r.json()).response || [];
        }
      );
      events = (ev || []).map(e => ({
        minute: e.time?.elapsed, extra: e.time?.extra,
        team: e.team?.name, player: e.player?.name, assist: e.assist?.name,
        type: e.type, detail: e.detail
      }));
    } catch (e) {}
    try {
      const lu = await relais(
        async () => {
          const r = await fetch(`https://v3.football.api-sports.io/fixtures/lineups?fixture=${id}`, {
            headers: { "x-apisports-key": env.APISPORTS_KEY || env.API_SPORTS_KEY || "" }
          });
          if (!r.ok) throw new Error("lineups " + r.status);
          return (await r.json()).response || [];
        }
      );
      lineups = (lu || []).map(t => ({
        team: t.team?.name, formation: t.formation,
        startXI: (t.startXI || []).map(p => ({ nom: p.player?.name, pos: p.player?.pos, number: p.player?.number, grid: p.player?.grid })),
        substitutes: (t.substitutes || []).map(p => ({ nom: p.player?.name, pos: p.player?.pos, number: p.player?.number }))
      }));
    } catch (e) {}
    // Position indicative du ballon selon le dernier but
    let ballon = { x: 50, y: 50 };
    const buts = events.filter(e => /Goal/i.test(e.type || ""));
    if (buts.length) {
      const last = buts[buts.length - 1];
      const home = lineups[0]?.team;
      const chezDom = home && last.team === home;
      ballon = { x: chezDom ? 75 : 25, y: 50 };
    }
    const faits = events.map(e => ({ genre: /goal/i.test(e.type) && !/missed/i.test(e.detail || "") ? "but" : /card/i.test(e.type) ? (/red|second/i.test(e.detail || "") ? "rouge" : "jaune") : null,
      minute: e.minute, equipe: e.team, joueur: e.player, note: /own/i.test(e.detail || "") ? "csc" : /penalty/i.test(e.detail || "") ? "pén." : "" })).filter(e => e.genre);
    const data = { id, minute, sd, se, faits, events, lineups, ballon };
    memoire[gardeCle] = { data, fin: Date.now() + 120000 };
    return Response.json(data);
  } catch (e) {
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

// ---------- Notifications envoyées même quand le site est fermé (Web Push) ----------
const b64u = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64t = o => b64u(new TextEncoder().encode(JSON.stringify(o)));
const SERVICES_PUSH = /^https:\/\/(fcm\.googleapis\.com|[\w.-]+\.push\.services\.mozilla\.com|web\.push\.apple\.com|[\w.-]+\.notify\.windows\.com)\//;

// Les clés sont créées automatiquement la première fois : rien à configurer
async function clesPush(env) {
  const garde = await env.BASE.get("push:cles", "json");
  if (garde) return garde;
  const paire = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const cles = { publique: b64u(await crypto.subtle.exportKey("raw", paire.publicKey)), privee: await crypto.subtle.exportKey("jwk", paire.privateKey) };
  await env.BASE.put("push:cles", JSON.stringify(cles));
  return cles;
}

async function reveiller(cles, endpoint) {
  const cle = await crypto.subtle.importKey("jwk", cles.privee, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const corps = b64t({ typ: "JWT", alg: "ES256" }) + "." + b64t({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "https://akrpronos.akrpronos237.workers.dev" });
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, cle, new TextEncoder().encode(corps));
  const r = await fetch(endpoint, { method: "POST", headers: { Authorization: "vapid t=" + corps + "." + b64u(sig) + ", k=" + cles.publique, TTL: "43200", Urgency: "high" } });
  return r.status;
}

const essaisPush = new Map();
async function push(request, env, chemin) {
  if (!env.BASE) return rep({ erreur: "base absente" }, 502);
  if (chemin === "/api/push/cle") return rep({ cle: (await clesPush(env)).publique });
  if (request.method !== "POST") return rep({ erreur: "méthode" }, 405);
  const d = await request.json().catch(() => null);
  const endpoint = String(d?.endpoint || "");
  if (endpoint.length > 600 || !SERVICES_PUSH.test(endpoint)) return rep({ erreur: "adresse refusée" }, 400);
  const id = await sha(endpoint), nom = "push:s:" + id;
  const { value, metadata } = await env.BASE.getWithMetadata(nom);

  if (chemin === "/api/push/dernier") {
    if (!value) return rep({});
    const test = await env.BASE.get("push:test:" + id, "json");
    if (test) return rep(test);
    const msgs = (await env.BASE.get("push:msgs", "json")) || [];
    const miens = msgs.filter(m => m.type === "a" || String(metadata?.p || "").includes(m.type));
    if (!miens.length) return rep({});
    // Plusieurs événements au même moment : une seule notification qui les résume
    const lot = miens.filter(m => m.t === miens[0].t || (m.type === "a" && miens[0].t - m.t < 15 * 60000));
    if (lot.length === 1) return rep(lot[0]);
    return rep({ id: "lot" + lot[0].t, titre: "AKRPRONOS : " + lot.length + " alertes", corps: lot.map(m => m.type === "a" ? m.corps : m.titre).join("\n"), url: "/" });
  }

  const ip = request.headers.get("cf-connecting-ip") || "?";
  const x = essaisPush.get(ip);
  if (x && Date.now() < x.fin && x.n >= 20) return rep({ erreur: "trop de demandes" }, 429);
  if (essaisPush.size > 5000) essaisPush.clear();
  essaisPush.set(ip, x && Date.now() < x.fin ? { n: x.n + 1, fin: x.fin } : { n: 1, fin: Date.now() + 3600000 });

  if (chemin === "/api/push/abonner") {
    const p = String(d.p || "").replace(/[^src]/g, "").slice(0, 3);
    if (!value || metadata?.p !== p) await env.BASE.put(nom, "1", { metadata: { e: endpoint, p } });
    return rep({ ok: true });
  }
  if (chemin === "/api/push/retirer") {
    if (value) await env.BASE.delete(nom);
    return rep({ ok: true });
  }
  if (chemin === "/api/push/test") {
    if (!value) return rep({ erreur: "non abonné" }, 404);
    await env.BASE.put("push:test:" + id, JSON.stringify({ id: "test" + Date.now(), titre: "AKRPRONOS", corps: "Notification reçue ✅ Vos alertes fonctionnent.", url: "/" }), { expirationTtl: 90 });
    const statut = await reveiller(await clesPush(env), endpoint);
    return rep({ ok: statut < 300, statut });
  }
  return rep({ erreur: "inconnu" }, 404);
}

// Repère les événements d'un passage : nouveaux pronostics, résultats, coups d'envoi
async function annoncer(env, avant, apres, quand) {
  const nouveaux = [], finis = [], bientot = [];
  for (const [k, x] of Object.entries(apres)) {
    const debut = new Date(x.debut).getTime();
    if (!avant[k] && !x.score && debut > quand) nouveaux.push(x);
    if (x.score && !avant[k]?.score && quand - debut < 36 * 3600000) finis.push(x);
    if (!x.score && debut - quand >= 5 * 60000 && debut - quand < 15 * 60000) bientot.push(x);
  }
  const match = x => x.dom + " - " + x.ext;
  const liste = t => t.slice(0, 3).map(match).join(", ") + (t.length > 3 ? "…" : "");
  const gagne = x => {
    const [h, a] = x.score;
    return ({ "1": h > a, "N": h === a, "2": a > h, "+1.5": h + a > 1, "+2.5": h + a > 2 })[x.pari];
  };
  const msgs = [];
  const ajouter = (type, titre, corps, url) => msgs.push({ id: type + quand, type, titre, corps, url, t: quand });
  if (nouveaux.length) ajouter("s", nouveaux.length > 1 ? "🔥 " + nouveaux.length + " nouveaux pronostics" : "🔥 Nouveau pronostic", liste(nouveaux), "/#pronos");
  const juges = finis.filter(x => gagne(x) !== undefined);
  if (juges.length) {
    const g = juges.filter(gagne).length;
    ajouter("r", "📊 Résultats : " + g + " gagné(s), " + (juges.length - g) + " perdu(s)", juges.slice(0, 3).map(x => (gagne(x) ? "✅ " : "❌ ") + x.dom + " " + x.score[0] + "-" + x.score[1] + " " + x.ext).join(", "), "/#resultats");
  }
  if (bientot.length) ajouter("c", "⏰ Coup d’envoi bientôt", liste(bientot), "/#pronos");
  if (!msgs.length) return;
  const anciens = (await env.BASE.get("push:msgs", "json")) || [];
  await env.BASE.put("push:msgs", JSON.stringify([...msgs, ...anciens].slice(0, 12)), { expirationTtl: 2 * 86400 });
  // Un seul envoi par passage, même s'il y a plusieurs événements
  await mettreEnFile(env, msgs.map(m => m.type).join(""));
}

// Chaque minute : envoie par paquets de 40 (limite de l'offre gratuite)
async function envoyerPush(env) {
  const file = (await env.BASE.get("push:file", "json")) || [];
  if (!file.length) return;
  const travail = file[0];
  const lot = await env.BASE.list({ prefix: "push:s:", limit: 40, cursor: travail.cursor });
  const cles = await clesPush(env);
  await Promise.all(lot.keys.filter(k => [...travail.types].some(t => t === "a" || String(k.metadata?.p || "").includes(t))).map(async k => {
    const statut = await reveiller(cles, k.metadata.e).catch(() => 0);
    if (statut === 404 || statut === 410) await env.BASE.delete(k.name);
  }));
  if (lot.list_complete) file.shift(); else travail.cursor = lot.cursor;
  await env.BASE.put("push:file", JSON.stringify(file), { expirationTtl: 86400 });
}

// ---------- Assistant AKR Bot (intelligence artificielle Cloudflare, quota gratuit quotidien) ----------
const MODELES_BOT = ["@cf/qwen/qwen3-30b-a3b-fp8", "@cf/meta/llama-3.1-8b-instruct-fp8-fast"];
const questionsBot = new Map();

async function contexteBot(env) {
  const carnet = JSON.parse((await env.BASE?.get("carnet", { cacheTtl: 60 })) || '{"carnet":{}}').carnet || {};
  const quand = d => new Intl.DateTimeFormat("fr-FR", { timeZone: "Africa/Douala", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(d));
  const nom = p => ({ "1": "victoire de la 1re équipe", "N": "match nul", "2": "victoire de la 2e équipe", "+1.5": "plus de 1,5 but", "+2.5": "plus de 2,5 buts" })[p] || p;
  const gagne = x => { const [h, a] = x.score; return ({ "1": h > a, "N": h === a, "2": a > h, "+1.5": h + a > 1, "+2.5": h + a > 2 })[x.pari]; };
  const tous = Object.values(carnet).filter(x => x.pari);
  const ligne = x => quand(x.debut) + " | " + (x.sport === "b" ? "basket" : "foot") + " | " + x.ligue + " | " + x.dom + " - " + x.ext + " | prono : " + nom(x.pari);
  const avenir = tous.filter(x => !x.score && new Date(x.debut) > Date.now()).sort((a, b) => new Date(a.debut) - new Date(b.debut)).slice(0, 25);
  const finis = tous.filter(x => x.score && gagne(x) !== undefined).sort((a, b) => new Date(b.debut) - new Date(a.debut));
  const gagnes = finis.filter(gagne).length;
  return "PRONOSTICS À VENIR (heure du Cameroun) :\n" + (avenir.map(ligne).join("\n") || "aucun pour le moment")
    + "\n\nBILAN DES 8 DERNIERS JOURS : " + gagnes + " gagnés sur " + finis.length
    + "\nDERNIERS RÉSULTATS :\n" + finis.slice(0, 10).map(x => ligne(x) + " | score " + x.score[0] + "-" + x.score[1] + " | " + (gagne(x) ? "gagné" : "perdu")).join("\n");
}

async function assistant(request, env) {
  if (request.method !== "POST") return rep({ erreur: "méthode" }, 405);
  if (!env.AI) return rep({ erreur: "L’assistant n’est pas encore activé." }, 503);
  const ip = request.headers.get("cf-connecting-ip") || "?";
  const x = questionsBot.get(ip);
  if (x && Date.now() < x.fin && x.n >= 15) return rep({ erreur: "Vous avez posé beaucoup de questions. Réessayez dans une heure." }, 429);
  if (questionsBot.size > 5000) questionsBot.clear();
  questionsBot.set(ip, x && Date.now() < x.fin ? { n: x.n + 1, fin: x.fin } : { n: 1, fin: Date.now() + 3600000 });

  const d = await request.json().catch(() => null);
  const historique = (Array.isArray(d?.messages) ? d.messages : []).slice(-5)
    .map(m => ({ role: m?.role === "assistant" ? "assistant" : "user", content: String(m?.content || "").slice(0, 500) }))
    .filter(m => m.content);
  if (historique.at(-1)?.role !== "user") return rep({ erreur: "Écrivez une question." }, 400);

  const consigne = "Tu es AKR Bot, l’assistant du site de pronostics AKRPRONOS (créé par Abdel AKR). "
    + "Réponds dans la langue de la question, en 6 lignes maximum, simplement, sans tableau ni markdown. "
    + "Pour les matchs, pronostics et résultats, utilise UNIQUEMENT les données ci-dessous ; n’invente jamais un match, un score ou un pourcentage. Si l’information n’y est pas, dis-le. "
    + "Tu peux expliquer les types de paris. Un pronostic n’est jamais garanti : dis-le quand on te demande quoi jouer. Ne conseille jamais de montant à miser ni de se refaire après une perte. "
    + "Les paris sont interdits aux moins de 18 ans : si la personne est mineure, refuse de l’aider à parier. Si elle semble en difficulté avec le jeu, conseille d’arrêter et d’en parler à un proche. /no_think\n\n"
    + await contexteBot(env);

  for (const modele of MODELES_BOT) {
    try {
      const r = await env.AI.run(modele, { messages: [{ role: "system", content: consigne }, ...historique], max_tokens: 500, temperature: 0.3 });
      const texte = String(r?.response ?? r?.choices?.[0]?.message?.content ?? "").replace(/<think>[\s\S]*?(<\/think>|$)/g, "").replace(/\*\*/g, "").trim();
      if (texte) return rep({ reponse: texte.slice(0, 1500) });
    } catch (e) { /* on essaie le modèle suivant */ }
  }
  return rep({ erreur: "AKR Bot se repose (limite gratuite du jour atteinte ou service indisponible). Réessayez plus tard." }, 503);
}

// ---------- Compteur de visiteurs (un appareil compte une seule fois, aucune donnée personnelle) ----------
const vusVisite = new Set();
async function visite(request, env) {
  if (!env.BASE) return rep({ erreur: "base absente" }, 502);
  const v = (await env.BASE.get("visites", "json")) || { n: 0, depuis: new Date().toISOString() };
  if (request.method === "POST") {
    const ip = request.headers.get("cf-connecting-ip") || "?";
    const cle = ip + "|" + (request.headers.get("user-agent") || "").slice(0, 150);
    if (!vusVisite.has(cle)) {
      if (vusVisite.size > 5000) vusVisite.clear();
      vusVisite.add(cle);
      v.n += 1;
      await env.BASE.put("visites", JSON.stringify(v)).catch(() => {});
    }
  }
  return rep(v);
}

// ---------- Bilan du mois : chaque pronostic terminé est compté une seule fois, puis gardé ----------
function compterMois(base) {
  base.mois ??= {};
  for (const x of Object.values(base.carnet)) {
    if (!x.score || x.compte) continue;
    const [h, a] = x.score;
    const ok = ({ "1": h > a, "N": h === a, "2": a > h, "+1.5": h + a > 1, "+2.5": h + a > 2 })[x.pari];
    if (ok === undefined) continue;
    const jour = jourDe(x.debut), m = (base.mois[jour.slice(0, 7)] ??= { foot: [0, 0], basket: [0, 0] });
    m[x.sport === "b" ? "basket" : "foot"][ok ? 0 : 1] += 1;
    if (!base.suivi || jour < base.suivi) base.suivi = jour;
    x.compte = 1;
  }
}

// Ajoute des envois en attente sans annuler ceux qui ne sont pas terminés
async function mettreEnFile(env, types) {
  const file = (await env.BASE.get("push:file", "json")) || [];
  const tous = [...new Set((file.map(j => j.types || "").join("") + types).split(""))].join("");
  await env.BASE.put("push:file", JSON.stringify([{ types: tous }]), { expirationTtl: 86400 });
}

// ---------- Tableau de bord privé du propriétaire ----------
// Protégé par le secret ADMIN_PASSWORD (à créer dans Cloudflare). Il ne renvoie que des totaux.
const essaisAdmin = new Map();
async function combien(env, prefix) {
  let n = 0, cursor;
  for (let i = 0; i < 5; i++) {
    const r = await env.BASE.list({ prefix, cursor });
    n += r.keys.length;
    if (r.list_complete) break;
    cursor = r.cursor;
  }
  return n;
}
async function admin(request, env) {
  if (request.method !== "POST") return rep({ erreur: "méthode" }, 405);
  const secret = String(env.ADMIN_PASSWORD || "");
  if (secret.length < 8) return rep({ erreur: "Créez d’abord le secret ADMIN_PASSWORD (8 caractères minimum) dans Cloudflare." }, 503);
  const ip = request.headers.get("cf-connecting-ip") || "?";
  const x = essaisAdmin.get(ip);
  if (x && Date.now() < x.fin && x.n >= 5) return rep({ erreur: "Trop d’essais. Réessayez dans une heure." }, 429);
  const d = await request.json().catch(() => null);
  if (await sha(String(d?.mdp || "")) !== await sha(secret)) {
    if (essaisAdmin.size > 5000) essaisAdmin.clear();
    essaisAdmin.set(ip, x && Date.now() < x.fin ? { n: x.n + 1, fin: x.fin } : { n: 1, fin: Date.now() + 3600000 });
    return rep({ erreur: "Mot de passe incorrect." }, 401);
  }
  essaisAdmin.delete(ip);
  // Message du propriétaire envoyé à tous les abonnés
  if (d.action === "annonce") {
    const titre = String(d.titre || "").trim().slice(0, 60), corps = String(d.corps || "").trim().slice(0, 200);
    if (!corps) return rep({ erreur: "Écrivez votre message." }, 400);
    const t = Date.now(), anciens = (await env.BASE.get("push:msgs", "json")) || [];
    const dernier = anciens.find(m => m.type === "a");
    if (dernier && t - dernier.t < 5 * 60000) return rep({ erreur: "Attendez 5 minutes entre deux messages." }, 429);
    await env.BASE.put("push:msgs", JSON.stringify([{ id: "a" + t, type: "a", titre: titre || "AKRPRONOS", corps, url: "/", t }, ...anciens].slice(0, 12)), { expirationTtl: 2 * 86400 });
    await mettreEnFile(env, "a");
    return rep({ ok: true, abonnes: await combien(env, "push:s:") });
  }
  const base = (await env.BASE.get("carnet", "json")) || {};
  const visites = (await env.BASE.get("visites", "json")) || { n: 0 };
  const attente = Object.values(base.carnet || {}).filter(p => !p.score && new Date(p.debut) > Date.now()).length;
  return rep({ visiteurs: visites.n, depuis: visites.depuis || null, comptes: await combien(env, "u:"), abonnes: await combien(env, "push:s:"), attente, mois: base.mois || {}, maj: base.maj || {} });
}

// 4 tâches à tour de rôle (une toutes les 10 minutes) pour respecter les quotas
async function mettreAJour(env, quand) {
  globalThis.process ??= { env: {} };
  process.env.FOOTBALL_API_KEY = env.FOOTBALL_API_KEY;
  const texte = await env.BASE.get("carnet");
  const base = texte ? JSON.parse(texte) : { carnet: {}, maj: {} };
  const carnet = base.carnet;
  const avant = JSON.parse(JSON.stringify(carnet));
  const doublon = /^(premier league|(english )?championship|french ligue 1|italian serie a|(spanish )?la ?liga|german bundesliga|dutch eredivisie|portuguese primeira liga|brazilian serie a)$/i;
  for (const k in carnet) if (k.startsWith("a|") && !carnet[k].score && doublon.test(carnet[k].ligue)) delete carnet[k];
  // Règle d'honnêteté : un pronostic n'est écrit ou modifié qu'AVANT le coup d'envoi
  const noter = (k, x) => { if (new Date(x.debut) > Date.now()) carnet[k] = x; };
  const finir = (k, h, a) => {
    const x = carnet[k];
    if (x && h != null && a != null && new Date(x.debut) < Date.now()) x.score = [Number(h), Number(a)];
  };
  const tour = Math.floor(quand / 600000), tache = tour % 4, rang = Math.floor(tour / 4);

  if (tache === 0 || tache === 1) {
    const d = await appeler(matchs);
    if (!d) return;
    const auto = tache === 0 ? (await appeler(analyse))?.pronos || {} : {};
    for (const m of d.matches) {
      const k = "f|" + m.id, pari = auto[m.id]?.signal;
      if (pari && ["TIMED", "SCHEDULED"].includes(m.status))
        noter(k, { domLogo: m.homeTeam.crest, extLogo: m.awayTeam.crest, ligueLogo: m.competition.emblem, dom: m.homeTeam.shortName || m.homeTeam.name, ext: m.awayTeam.shortName || m.awayTeam.name, ligue: m.competition.name, debut: m.utcDate, pari });
      const s = m.score?.regularTime || m.score?.fullTime;
      if (m.status === "FINISHED") finir(k, s?.home, s?.away);
    }
  } else if (tache === 2) {
    const cle = m => "a|" + m.dom + "|" + m.ext + "|" + jourDe(m.debut);
    const jourVise = [0, 1, 2, 0, 1, 3, 0, 1, 4, 0, 1, 5, 0, 1, 6, 0, 1, 7][rang % 18];
    for (const m of (await (await autres(env, jourVise)).json()).matches || []) {
      const p = m.prono;
      if (!p) continue; // match déjà fini : pas de pronostic à écrire
      const pari = p.p1 >= 55 ? "1" : p.p2 >= 55 ? "2" : p.o25 >= 55 ? "+2.5" : p.o15 >= 70 ? "+1.5" : null;
      if (pari) noter(cle(m), { domLogo: m.domLogo, extLogo: m.extLogo, dom: m.dom, ext: m.ext, ligue: m.ligue, debut: m.debut, pari });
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
          noter(cle(m), { domLogo: m.domLogo, extLogo: m.extLogo, ligueLogo: m.ligueLogo, dom: m.dom, ext: m.ext, ligue: m.ligue, debut: m.debut, pari: p.p1 > p.p2 ? "1" : "2", sport: "b" });
        if (!m.direct && !/postpon|cancel|susp|PST|CANC/i.test(m.statut) && Date.now() - new Date(m.debut) > 4 * 3600000 && m.sd !== m.se)
          finir(cle(m), m.sd, m.se);
      }
    }
  }

  compterMois(base);
  const limite = Date.now() - 8 * 86400000;
  for (const k in carnet) if (new Date(carnet[k].debut) < limite) delete carnet[k];
  base.maj[["foot", "scores", "autres", "basket"][tache]] = new Date(quand).toISOString();
  await env.BASE.put("carnet", JSON.stringify(base));
  return { avant, apres: carnet };
}

// ---------- Comptes (pseudo + mot de passe) ----------
// Le mot de passe n'est jamais envoyé : le téléphone envoie une empreinte, que le serveur chiffre encore.
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const sha = async t => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)));
const alea = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const rep = (data, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
const profilPropre = p => ({
  avatar: ["⚽", "🏀", "🦁", "🔥", "👑", "⭐"].includes(p?.avatar) ? p.avatar : "⚽",
  theme: ["prestige", "marine", "or", "stade", "neon", "clair"].includes(p?.theme) ? p.theme : "marine",
  favoris: Array.isArray(p?.favoris) ? p.favoris.slice(0, 50).map(x => String(x).slice(0, 60)) : []
});

// Essais ratés par connexion, gardés en mémoire (aucune écriture dans la base)
const rates = new Map();
const tropDEssais = (cle, max) => {
  const x = rates.get(cle);
  return !!x && Date.now() < x.fin && x.n >= max;
};
const compterEchec = cle => {
  if (rates.size > 5000) rates.clear();
  const x = rates.get(cle);
  if (x && Date.now() < x.fin) x.n++;
  else rates.set(cle, { n: 1, fin: Date.now() + 900000 });
};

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
      // 5 comptes par jour et par connexion, contre les robots
      const ip = "ip:" + await sha(request.headers.get("cf-connecting-ip") || "?");
      const n = Number(await env.BASE.get(ip)) || 0;
      if (n >= 5) return rep({ erreur: "Trop de comptes créés. Réessayez demain." }, 429);
      await env.BASE.put(ip, String(n + 1), { expirationTtl: 86400 });
      const sel = alea(16);
      return ouvrir({ pseudo, sel, mdp: await sha(sel + d.cle), profil: profilPropre(d.profil), echecs: 0 });
    }
    const origine = request.headers.get("cf-connecting-ip") || "?", paire = origine + "|" + id;
    if (tropDEssais(origine, 30) || tropDEssais(paire, 6)) return rep({ erreur: "Trop d’essais. Réessayez dans 15 minutes." }, 429);
    if (user?.bloque > Date.now()) return rep({ erreur: "Trop d’essais. Réessayez dans 15 minutes." }, 429);
    if (!user || user.mdp !== await sha(user.sel + d.cle)) {
      compterEchec(origine); compterEchec(paire);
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
  liste.sort((a, b) => (b.main ? 1 : 0) - (a.main ? 1 : 0) || String(a.debut).localeCompare(String(b.debut)));
  liste = dedupeMatchs(liste);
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

// ---------- Classements et calendriers par championnat ----------
const LIGUES = [["PL", "Premier League", "Angleterre"], ["PD", "La Liga", "Espagne"], ["SA", "Serie A", "Italie"], ["BL1", "Bundesliga", "Allemagne"],
  ["FL1", "Ligue 1", "France"], ["CL", "Ligue des champions", "Europe"], ["DED", "Eredivisie", "Pays-Bas"], ["PPL", "Primeira Liga", "Portugal"],
  ["ELC", "Championship", "Angleterre"], ["BSA", "Série A", "Brésil"]];

async function footData(env, chemin) {
  const r = await fetch("https://api.football-data.org/v4" + chemin, {
    headers: { "X-Auth-Token": env.FOOTBALL_API_KEY },
    cf: { cacheTtlByStatus: { "200-299": 3600, "300-599": 0 }, cacheEverything: true }
  });
  if (!r.ok) throw new Error("football-data " + r.status);
  return r.json();
}

async function listeLigues(env, s) {
  if (s === "basket")
    return (await sportApi(env, "/basketball/leagues", 86400)).filter(l => l && l.name)
      .map(l => ({ c: String(l.slug || l.id), nom: l.name, pays: l.geo || l.country || "", logo: lg("lb", l.id, "") }));
  const principales = LIGUES.map(([c, nom, pays]) => ({ c, nom, pays, logo: `https://crests.football-data.org/${c}.png` }));
  try {
    const autresLigues = (await sportApi(env, "/standings/leagues", 86400)).filter(l => l && l.id && !estPrincipal(l.geo, l.name))
      .map(l => ({ c: "x" + l.id, nom: l.name, pays: l.geo || "", logo: "" }))
      .sort((a, b) => (a.pays + a.nom).localeCompare(b.pays + b.nom));
    return [...principales, ...autresLigues];
  } catch (e) { return principales; }
}

async function tableFoot(env, c) {
  if (LIGUES.some(l => l[0] === c)) {
    const [t, m] = await Promise.all([
      footData(env, `/competitions/${c}/standings`),
      footData(env, `/competitions/${c}/matches`).catch(() => null)
    ]);
    const groupes = (t.standings || []).filter(g => g.type === "TOTAL").map(g => ({
      nom: g.group || "", table: (g.table || []).map(l => ({
        r: l.position, nom: l.team.shortName || l.team.name, logo: l.team.crest, j: l.playedGames, v: l.won, n: l.draw, d: l.lost,
        bp: l.goalsFor, bc: l.goalsAgainst, diff: l.goalDifference, pts: l.points,
        forme: String(l.form || "").split(",").map(x => ({ W: "V", D: "N", L: "D" })[x]).filter(Boolean).join("")
      }))
    }));
    const calendrier = (m?.matches || []).filter(x => ["TIMED", "SCHEDULED", "IN_PLAY", "PAUSED"].includes(x.status))
      .sort((a, b) => a.utcDate.localeCompare(b.utcDate)).slice(0, 30)
      .map(x => ({ debut: x.utcDate, journee: x.matchday, dom: x.homeTeam.shortName || x.homeTeam.name, domLogo: x.homeTeam.crest,
        ext: x.awayTeam.shortName || x.awayTeam.name, extLogo: x.awayTeam.crest }));
    return { groupes, calendrier };
  }
  if (!/^x\d{1,9}$/.test(c)) throw new Error("championnat inconnu");
  const id = c.slice(1);
  const lignes = await sportApi(env, `/standings/${id}`, 43200);
  const parGroupe = new Map();
  for (const l of lignes) {
    const nom = String(l.group?.name || l.group || "");
    parGroupe.has(nom) || parGroupe.set(nom, []);
    parGroupe.get(nom).push({
      r: l.position, nom: l.team?.short_name || l.team?.name, logo: lg("foot", l.team?.id, ""), j: l.played, v: l.won, n: l.draw, d: l.lost,
      bp: l.goals_for, bc: l.goals_against, diff: l.goal_difference ?? l.goals_for - l.goals_against, pts: l.points,
      forme: (l.form || []).filter(x => x.home_score != null && x.away_score != null).slice(-5).map(x => {
        const pour = x.is_home ? x.home_score : x.away_score, contre = x.is_home ? x.away_score : x.home_score;
        return pour > contre ? "V" : pour < contre ? "D" : "N";
      }).join("")
    });
  }
  const jours = await Promise.all([0, 1].map(j => footApi(env, j).catch(() => [])));
  const calendrier = jours.flat().filter(x => String(x.league_id) === id && !["FT", "AET", "PENS"].includes(x.status))
    .map(x => ({ debut: utc(x.kickoff_utc), dom: x.home_team, domLogo: lg("foot", x.home_id, ""), ext: x.away_team, extLogo: lg("foot", x.away_id, "") }))
    .sort((a, b) => String(a.debut).localeCompare(String(b.debut)));
  return { groupes: [...parGroupe].map(([nom, table]) => ({ nom, table })), calendrier };
}

async function tableBasket(env, c) {
  const ligue = (await listeLigues(env, "basket")).find(l => l.c === c);
  if (!ligue) throw new Error("championnat inconnu");
  const blocs = await sportApi(env, `/basketball/standings/${encodeURIComponent(c)}`, 43200);
  const groupes = blocs.map(g => ({
    nom: g.group || "", table: (g.table || []).map(l => ({
      r: l.position, nom: l.team?.name, logo: lg("basket", l.team?.id, ""), j: l.played, v: l.won, d: l.lost,
      bp: l.points_for, bc: l.points_against, diff: l.point_diff, serie: l.streak
    }))
  }));
  const jours = await Promise.all([0, 1].map(j => basketApi(env, j).catch(() => [])));
  const calendrier = jours.flat().filter(g => nomLigue(g) === ligue.nom && new Date(utc(g.start)) > Date.now())
    .map(g => ({ debut: utc(g.start), dom: g.home?.name, domLogo: lg("basket", g.home?.id, g.home?.logo_url),
      ext: g.away?.name, extLogo: lg("basket", g.away?.id, g.away?.logo_url) }));
  return { groupes, calendrier };
}

async function classements(url, env) {
  const s = url.searchParams.get("s") === "basket" ? "basket" : "foot", c = url.searchParams.get("c") || "";
  if (c && !/^[\w-]{1,60}$/.test(c)) return Response.json({ erreur: "championnat inconnu" }, { status: 400 });
  const cle = "cl:" + s + ":" + c, m = memoire[cle];
  if (m && Date.now() < m.fin) return Response.json(m.data);
  try {
    const data = c ? await (s === "basket" ? tableBasket : tableFoot)(env, c) : { ligues: await listeLigues(env, s) };
    memoire[cle] = { data, fin: Date.now() + 3600000 };
    return Response.json(data);
  } catch (e) {
    if (m) return Response.json(m.data);
    return Response.json({ erreur: "classement indisponible" }, { status: 502 });
  }
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      if (event.cron === "* * * * *") return envoyerPush(env);
      const maj = await mettreAJour(env, event.scheduledTime);
      if (maj) await annoncer(env, maj.avant, maj.apres, event.scheduledTime).catch(() => {});
      // Enregistre les scores de la veille, même sans visiteur (une fois par heure, un sport à la fois)
      const tour = Math.floor(event.scheduledTime / 600000);
      if (tour % 6 === 5) await scoresJour(env, Math.floor(tour / 6) % 2 ? "basket" : "foot", -1).catch(() => {});
    })());
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url), chemin = url.pathname;
    if (chemin === "/api/logo") return logo(url, env);
    if (chemin === "/api/classement") return classements(url, env);
    if (chemin === "/api/sports") return sports(url, env);
    if (chemin === "/api/basket") return basket(env, decalage(url));
    if (chemin === "/api/autres") return autres(env, decalage(url));
    if (chemin === "/api/direct") return direct(env);
    if (chemin === "/api/direct-detail") return directDetail(url, env);
    if (chemin === "/api/compte") return compte(request, env);
    // Pour Google : autorisation d'exploration et plan du site
    if (chemin === "/robots.txt") return new Response("User-agent: *\nAllow: /\nSitemap: https://akrpronos.akrpronos237.workers.dev/sitemap.xml\n", { headers: { "content-type": "text/plain; charset=utf-8" } });
    if (chemin === "/sitemap.xml") return new Response('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://akrpronos.akrpronos237.workers.dev/</loc><changefreq>daily</changefreq></url></urlset>', { headers: { "content-type": "application/xml; charset=utf-8" } });
    if (chemin === "/api/admin") return admin(request, env);
    if (chemin === "/api/visite") return visite(request, env);
    if (chemin === "/api/assistant") return assistant(request, env);
    if (chemin.startsWith("/api/push/")) return push(request, env, chemin);
    if (chemin === "/api/scores") return scores(url, env);
    if (chemin === "/api/historique") {
      if (!env.BASE) return Response.json({ erreur: "base absente" }, { status: 502 });
      const texte = await env.BASE.get("carnet", { cacheTtl: 60 });
      return new Response(texte || '{"carnet":{},"maj":{}}', { headers: { "content-type": "application/json" } });
    }
    if (chemin === "/manifest.json" || chemin === "/app.webmanifest") {
      // Logo choisi par l'utilisateur dans les paramètres
      const choix = new URL(request.url).searchParams.get("logo");
      const logo = ["noir", "vert", "rouge"].includes(choix) ? "-" + choix : "";
      return new Response(JSON.stringify({
        name: "AKRPRONOS",
        short_name: "AKRPRONOS",
        description: "Pronostics football : signaux, scores et analyses",
        start_url: "/",
        scope: "/",
        display: "standalone",
        background_color: "#13213a",
        theme_color: "#19d3ae",
        lang: "fr",
        icons: [
          { src: "/icon" + logo + "-192.png", sizes: "192x192", type: "image/png", purpose: "any maskable" },
          { src: "/icon" + logo + "-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" }
        ]
      }), { headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "public, max-age=3600" } });
    }
    if (chemin === "/sw.js") {
      const sw = `self.addEventListener("install",e=>self.skipWaiting());
self.addEventListener("activate",e=>e.waitUntil(clients.claim()));
self.addEventListener("notificationclick",e=>{
  e.notification.close();
  const url=(e.notification.data&&e.notification.data.url)||"/";
  e.waitUntil(clients.matchAll({type:"window",includeUncontrolled:true}).then(list=>{
    for(const c of list){if(c.url.includes(self.location.origin)&&"focus" in c){c.navigate(url);return c.focus()}}
    if(clients.openWindow)return clients.openWindow(url);
  }));
});
self.addEventListener("message",e=>{
  const d=e.data||{};
  if(d.type==="notify"&&d.title){
    e.waitUntil(self.registration.showNotification(d.title,{
      body:d.body||"",
      icon:d.icon||"/icon-192.png",
      badge:d.badge||"/icon-192.png",
      tag:d.tag||("akr-"+Date.now()),
      renotify:!!d.renotify,
      data:{url:d.url||"/"},
      vibrate:d.vibrate||[120,60,120],
      requireInteraction:!!d.sticky
    }));
  }
});
self.addEventListener("push",e=>{
  e.waitUntil((async()=>{
    let m={};
    try{
      const s=await self.registration.pushManager.getSubscription();
      const r=await fetch("/api/push/dernier",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({endpoint:s.endpoint})});
      if(r.ok)m=await r.json();
    }catch(err){}
    await self.registration.showNotification(m.titre||"AKRPRONOS",{
      body:m.corps||"Nouvelle alerte",
      icon:"/icon-192.png",
      badge:"/icon-192.png",
      tag:"akr-"+(m.id||"push"),
      vibrate:[120,60,120],
      data:{url:m.url||"/"}
    });
  })());
});`;
      return new Response(sw, { headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-cache", "Service-Worker-Allowed": "/" } });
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
