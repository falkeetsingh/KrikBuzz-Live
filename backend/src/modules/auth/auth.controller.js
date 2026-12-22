import { loginUser, signupUser } from "./auth.service.js";

export async function signup(req, res) {
  const result = await signupUser(req.body);
  return res.status(201).json(result);
}

export async function login(req, res) {
  const result = await loginUser(req.body);
  return res.status(200).json(result);
}
