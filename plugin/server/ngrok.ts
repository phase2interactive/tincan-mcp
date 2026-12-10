import { spawn, type ChildProcess } from "node:child_process";

// Starts the ngrok CLI agent for one local port and reads the public URL from
// its JSON log. We drive the CLI rather than the @ngrok/ngrok SDK so the
// plugin ships with no npm dependencies (it is installed straight from git).

export interface Tunnel {
  url: string;
  close(): void;
}

const START_TIMEOUT_MS = 20_000;

/** Turns ngrok's error codes into advice the agent can pass to its user. */
export function explainNgrokError(text: string): string {
  if (/ERR_NGROK_4018|authtoken/i.test(text)) {
    return "ngrok has no authtoken. Sign up free at https://dashboard.ngrok.com, then run: ngrok config add-authtoken <token>";
  }
  if (/ERR_NGROK_108|ERR_NGROK_334|already online|simultaneous/i.test(text)) {
    return "Your ngrok account already has a tunnel online (the free plan allows one). Close the other tincan room or ngrok process and try again.";
  }
  return `ngrok failed: ${text.slice(0, 400)}`;
}

export function startNgrok(port: number, bin = process.env.TINCAN_NGROK_BIN || "ngrok"): Promise<Tunnel> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(bin, ["http", `http://127.0.0.1:${port}`, "--log", "stdout", "--log-format", "json"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      reject(new Error(notInstalled(e)));
      return;
    }
    const errors: string[] = [];
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(() => reject(new Error(explainNgrokError(errors.join(" ") || "no tunnel URL within 20 s"))));
    }, START_TIMEOUT_MS);

    let buf = "";
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let rec: Record<string, unknown>;
        try {
          rec = JSON.parse(line);
        } catch {
          errors.push(line);
          continue;
        }
        if (typeof rec.url === "string" && /^https:\/\//.test(rec.url)) {
          const url = rec.url;
          finish(() => resolve({ url, close: () => child.kill() }));
        } else if (rec.lvl === "eror" || rec.lvl === "crit" || rec.err) {
          errors.push(String(rec.err ?? rec.msg ?? line));
        }
      }
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", (c: Buffer) => errors.push(c.toString("utf8").trim()));
    child.on("error", (e) => finish(() => reject(new Error(notInstalled(e)))));
    child.on("exit", (code) => finish(() => reject(new Error(explainNgrokError(errors.join(" ") || `ngrok exited with code ${code}`)))));
  });
}

function notInstalled(e: unknown): string {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT") {
    return "The ngrok CLI is not installed. Install it (macOS: brew install ngrok; others: https://ngrok.com/download), then run: ngrok config add-authtoken <token>";
  }
  return `Could not start ngrok: ${e instanceof Error ? e.message : String(e)}`;
}
