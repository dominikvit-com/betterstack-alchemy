// The container fixture: answers /health and echoes GREETING.
import { createServer } from "node:http";

createServer((req, res) => {
  res.end(req.url === "/health" ? "ok" : (process.env.GREETING ?? ""));
}).listen(Number(process.env.PORT ?? 3002), "0.0.0.0");
