import {
  getMatchChatMessages,
  sendChatMessage,
} from "./chat.service.js";

export async function postChatMessage(req, res) {
  const message = await sendChatMessage({
    matchId: req.params.id,
    userId: req.user.id,
    text: req.body?.text,
  });

  return res.status(201).json({ message });
}

export async function readChatMessages(req, res) {
  const messages = await getMatchChatMessages(req.params.id, {
    limit: req.query.limit,
  });

  return res.json({ messages });
}
