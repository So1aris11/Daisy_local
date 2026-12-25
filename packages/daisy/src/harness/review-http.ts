import http from "node:http";
import { Readable } from "node:stream";

// Local, one-shot POST only. Native fetch has its own headers/body timeouts
// even without AbortSignal.timeout. Slow inference can be silent throughout.
// Do not follow redirects or let a credential leave the loopback transport.
export function postReview(
  url: URL,
  options: {
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
): Promise<Response> {
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password
  )
    throw Error("invalid_endpoint");
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: "POST",
        agent: false,
        timeout: 0,
        headers: {
          ...options.headers,
          "content-length": Buffer.byteLength(options.body),
        },
        signal: options.signal,
      },
      (res) => {
        const status = res.statusCode ?? 500;
        if (
          status === 204 ||
          status === 205 ||
          status === 304 ||
          (status >= 300 && status < 400)
        ) {
          res.destroy();
          resolve(new Response(null, { status }));
          return;
        }
        resolve(
          new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
            status,
          }),
        );
      },
    );
    req.once("error", reject);
    req.end(options.body);
  });
}
