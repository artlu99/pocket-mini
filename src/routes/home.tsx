import { Hono } from "hono";
import { render } from "../lib/http.ts";
import { HomePage } from "../views/layout.tsx";
import type { AppEnv } from "../app.ts";

export const home = new Hono<AppEnv>().get("/", (c) => {
  const { cfg } = c.var;
  return c.html(
    render(<HomePage base={cfg.basePath} mock={cfg.instaboxMock} />),
  );
});
