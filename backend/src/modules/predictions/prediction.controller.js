import {
  getMatchLeaderboard,
  getMyPrediction,
  savePrediction,
} from "./prediction.service.js";

export async function readMyPrediction(req, res) {
  const prediction = await getMyPrediction({
    matchId: req.params.id,
    userId: req.user.id,
    inningsNo: req.query.innings,
    overNo: req.query.overNo,
  });

  return res.json({ prediction });
}

export async function createPrediction(req, res) {
  const result = await savePrediction({
    matchId: req.params.id,
    userId: req.user.id,
    inningsNo: req.body?.innings,
    overNo: req.body?.over,
    bucket: req.body?.bucket,
  });
  const { prediction, inningsNo, overNo } = result;

  return res.status(result.created ? 201 : 200).json({
    prediction: {
      id: prediction.id,
      innings: inningsNo,
      over: overNo,
      bucket: prediction.bucket,
      points: prediction.points,
      status: prediction.points === null ? "pending" : "scored",
      createdAt: prediction.createdAt,
      scoredAt: prediction.scoredAt,
    },
  });
}

export async function readLeaderboard(req, res) {
  const leaderboard = await getMatchLeaderboard(req.params.id);
  return res.json({ leaderboard });
}
