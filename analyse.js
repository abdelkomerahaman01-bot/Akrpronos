// Pronostics automatiques à partir du classement (buts marqués et encaissés)
const API = "https://api.football-data.org/v4";

function analyser(dom, ext) {
  const lh = ((dom.goalsFor / dom.playedGames + ext.goalsAgainst / ext.playedGames) / 2) * 1.1;
  const la = ((ext.goalsFor / ext.playedGames + dom.goalsAgainst / dom.playedGames) / 2) * 0.9;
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
  const pc = v => Math.round(v * 100);
  const bilan = x => ({ rang: x.position, pts: x.points, j: x.playedGames, bp: x.goalsFor, bc: x.goalsAgainst });
  return { signal, p: signal ? pc(t[signal]) : null, p1: pc(t["1"]), pn: pc(t.N), p2: pc(t["2"]), o15: pc(t["+1.5"]), o25: pc(t["+2.5"]),
    xd: +lh.toFixed(1), xe: +la.toFixed(1), dom: bilan(dom), ext: bilan(ext) };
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
    const codes = [...new Set(avenir.map(m => m.competition.code))].slice(0, 8);
    const pronos = {};
    let complet = true;
    await Promise.all(codes.map(async code => {
      try {
        const { standings } = await lire(`/competitions/${code}/standings`);
        const lignes = standings.filter(s => s.type === "TOTAL").flatMap(s => s.table);
        const equipe = id => lignes.find(l => l.team.id === id && l.playedGames >= 5);
        for (const m of avenir.filter(x => x.competition.code === code)) {
          const d = equipe(m.homeTeam.id), e = equipe(m.awayTeam.id);
          const resultat = d && e && analyser(d, e);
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
