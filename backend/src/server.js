import { createServer } from "node:http";
import app from "./app.js";

const port = process.env.PORT || 5000;
const server = createServer(app);

server.listen(port, () => {
  console.log(`KrikBuzz Live server listening on port ${port}`);
});