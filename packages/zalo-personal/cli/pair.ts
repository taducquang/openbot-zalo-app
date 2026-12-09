import { writeFile } from "node:fs/promises";
import { Diagnostics, diagnosticLevel, InputError } from "@openbot-zalo/core";

// The operator supplies the actual protected URL; this helper never starts a server.
async function main() {
  const [endpoint, output] = Bun.argv.slice(2),
    key = process.env.API_KEY;
  if (!endpoint || !output || !key) throw Error();
  const url = new URL(endpoint);
  const local = url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !local) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.startsWith("/admin/")
  )
    throw Error();
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      verbose: false,
      proxy: false,
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new InputError(res.status);
    const { state, qr } = await res.json();
    if (typeof qr === "string" && qr.startsWith("data:image/png;base64,")) {
      await writeFile(output, Buffer.from(qr.slice("data:image/png;base64,".length), "base64"), {
        flag: "wx",
        mode: 0o600,
      });
      console.info(
        "Open the private PNG, scan with Zalo, confirm on your phone, then delete the file.",
      );
      return;
    }
    if (state === "connected" || state === "confirm_on_phone") {
      console.info("Already connected or awaiting phone confirmation.");
      return;
    }
    if (state !== "pairing" && state !== "connecting") throw Error();
    await Bun.sleep(600);
  }
  throw Error();
}
if (import.meta.main)
  main().catch((error) => {
    new Diagnostics(diagnosticLevel(process.env.ZALO_LOG_LEVEL), console.error).record(
      "client.pair",
      "failed",
      { provider: "zalo-personal", error },
    );
    console.error(
      "Pairing failed. Check API_KEY, protected admin URL, runtime status and new output path.",
    );
    process.exitCode = 1;
  });
