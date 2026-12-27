// La clé reste secrète : ajoutez-la dans Vercel sous le nom FOOTBALL_API_KEY
module.exports = async (req, res) => {
  const jour = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  try {
    const r = await fetch(
      `https://api.football-data.org/v4/matches?dateFrom=${jour(-6)}&dateTo=${jour(2)}`,
      { headers: { "X-Auth-Token": process.env.FOOTBALL_API_KEY } }
    );
    if (!r.ok) return res.status(502).json({ erreur: r.status });
    const data = await r.json();
    res.setHeader("Cache-Control", "s-maxage=120, stale-while-revalidate=60");
    res.status(200).json({ matches: data.matches });
  } catch (e) {
    res.status(502).json({ erreur: "service indisponible" });
  }
};
