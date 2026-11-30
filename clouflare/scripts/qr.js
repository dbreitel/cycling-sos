import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

try {
  const base = new URL(process.argv[2]);
  if (base.protocol !== "https:" || base.username || base.password || base.pathname !== "/" || base.search || base.hash) {
    throw new Error("Use the public Worker HTTPS origin with no query string or path.");
  }

  const keys = JSON.parse(execFileSync("terraform", ["-chdir=terraform", "output", "-json", "sticker_keys"], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  }));
  if (Object.keys(keys).length === 0) throw new Error("There are no active sticker keys in Terraform state.");

  const directory = fileURLToPath(new URL("../qr/", import.meta.url));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const [name, key] of Object.entries(keys)) {
    if (!/^[a-z0-9-]{1,20}$/.test(name) || !/^[A-Za-z0-9]{32}$/.test(key)) {
      throw new Error("Invalid sticker key or name in Terraform output.");
    }
    base.searchParams.set("k", key);
    execFileSync("qrencode", ["-l", "H", "-s", "12", "-o", `${directory}${name}.png`], {
      input: base.href, stdio: ["pipe", "ignore", "inherit"],
    });
    console.log(`qr/${name}.png`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
