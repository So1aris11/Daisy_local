import type { FastifyInstance } from "fastify";
import { DaisyClient } from "../../packages/client/src/index.ts";

/** The real client and HTTP guard/routes, without opening a TCP socket. */
export function injectedClient(app: FastifyInstance, token: string) {
  return new DaisyClient("http://127.0.0.1", token, {
    fetch: async (address, init) => {
      const url = new URL(address);
      const reply = await app.inject({
        method: (init?.method || "GET") as
          "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
        url: url.pathname + url.search,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        ...(typeof init?.body === "string" ? { payload: init.body } : {}),
      });
      const headers = new Headers();
      for (const [key, value] of Object.entries(reply.headers))
        if (value !== undefined)
          headers.set(
            key,
            Array.isArray(value) ? value.join(", ") : String(value),
          );
      return new Response(
        [204, 205, 304].includes(reply.statusCode) ? null : reply.body,
        { status: reply.statusCode, headers },
      );
    },
  });
}
