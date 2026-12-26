import { getMatchCommentary } from "../ai-commentary/commentary.service.js";
import { askMatchQuestion } from "../ask-match/ask-match.service.js";

export async function readMatchCommentary(req, res) {
  const commentary = await getMatchCommentary(req.params.id, {
    since: req.query.since,
    limit: req.query.limit,
  });

  return res.json({ commentary });
}

export async function askMatch(req, res) {
  const { answer } = await askMatchQuestion({
    matchId: req.params.id,
    question: req.body?.question,
  });

  return res.json({ answer });
}
