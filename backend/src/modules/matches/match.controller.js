import { getMatchBalls, listMatches } from "./match.service.js";

export async function readMatches(req, res) {
  const result = await listMatches({ limit: req.query.limit });
  return res.json(result);
}

export async function readMatchBalls(req, res) {
  const result = await getMatchBalls(req.params.id, {
    since: req.query.since,
    limit: req.query.limit,
  });
  return res.json(result);
}
