import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const STYLE = "@page{margin:1cm}body{font-family:Arial,Helvetica,sans-serif;margin:0;display:flex;flex-wrap:wrap;gap:1cm}figure{margin:0}.sticker{width:5cm;padding:2mm;box-sizing:border-box;border:1px dashed #999;text-align:center;background:#fff}.sticker b{display:block;font-size:2.7mm;line-height:1.2;white-space:nowrap;color:#c62828}.sticker img{display:block;width:4.4cm;margin:1mm auto 0}figcaption{font-size:3mm;color:#666;text-align:center;margin-top:1mm}";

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

  // Names are validated above, so they are safe to put in HTML.
  const figures = Object.keys(keys).map(name =>
    `<figure><div class="sticker"><b>SCAN IN CASE OF ACCIDENT</b><img src="${name}.png" alt=""></div><figcaption>${name} (cut along the dashed line)</figcaption></figure>`).join("");
  writeFileSync(`${directory}print.html`,
    `<!doctype html><html><head><meta charset="utf-8"><title>Cycling SOS stickers</title><style>${STYLE}</style></head><body>${figures}</body></html>`,
    { mode: 0o600 });
  console.log("qr/print.html");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
