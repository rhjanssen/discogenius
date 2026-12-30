import net from "node:net";
import { test } from "node:test";

import "./connect-timeout.js";

test("a connection survives the thread being busy while it is made", async (t) => {
  const server = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  await new Promise<void>((resolve, reject) => {
    const socket = net.connect({
      host: "service.test",
      port: (server.address() as net.AddressInfo).port,
      lookup: (_host, _options, callback) => setImmediate(() => {
        (callback as (error: null, addresses: Array<{ address: string; family: number }>) => void)(null, [
          { address: "127.0.0.1", family: 4 },
          { address: "::1", family: 6 },
        ]);
        const until = Date.now() + 600;
        while (Date.now() < until);
      }),
    });
    socket.once("connect", () => { socket.destroy(); resolve(); });
    socket.once("error", reject);
  });
});
