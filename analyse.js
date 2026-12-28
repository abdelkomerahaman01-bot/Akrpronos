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

module.exports = async (req, res) => {
  const lire = async chemin => {
    const r = await fetch(API + chemin, { headers: { "X-Auth-Token": process.env.FOOTBALL_API_KEY } });
    if (!r.ok) throw new Error(r.status);
    return r.json();
  };
  const jour = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  try {
    const { matches } = await lire(`/matches?dateFrom=${jour(0)}&dateTo=${jour(2)}`);
    const avenir = matches.filter(m => ["TIMED", "SCHEDULED"].includes(m.status));
    const codes = [...new Set(avenir.map(m => m.competition.code))].slice(0, 7);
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
};
