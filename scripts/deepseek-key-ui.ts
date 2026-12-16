/**
 * Tela local para cadastrar a chave da API DeepSeek usada pelo memd.
 * Uso: BUN_BE_BUN=1 <bun/opencode-cli> scripts/deepseek-key-ui.ts
 * Abre em http://127.0.0.1:7199 e encerra após salvar com sucesso.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const HOME = process.env.HOME ?? "";
const MEMD_HOME = process.env.MEMD_HOME ?? join(HOME, ".memd");
const PORT = Number(process.env.DEEPSEEK_KEY_UI_PORT ?? 7199);
const KEY_FILE = join(MEMD_HOME, "deepseek.key");
const CONFIG_FILE = join(MEMD_HOME, "config.json");
const MEMDCTL = resolve(import.meta.dir, "memdctl");

const PAGE = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DeepSeek API — Memória Estendida</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0f17; color: #e6edf7; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; padding: 24px; }
  main { width: min(560px, 100%); background: #121a26; border: 1px solid #243044; border-radius: 16px; padding: 28px; box-shadow: 0 20px 60px rgba(0,0,0,.35); }
  h1 { margin: 0 0 6px; font-size: 22px; letter-spacing: -0.02em; }
  p { margin: 0 0 18px; color: #9fb0c8; }
  label { display: block; font-weight: 600; margin: 0 0 8px; }
  input { width: 100%; padding: 13px 14px; border-radius: 10px; border: 1px solid #2d3c55; background: #0b111a; color: #e6edf7; font: 15px ui-monospace, SFMono-Regular, Menlo, monospace; outline: none; }
  input:focus { border-color: #4d8dff; box-shadow: 0 0 0 3px rgba(77,141,255,.2); }
  button { margin-top: 16px; width: 100%; padding: 13px 16px; border: 0; border-radius: 10px; background: #3b82f6; color: #fff; font-weight: 700; font-size: 15px; cursor: pointer; }
  button:disabled { opacity: .55; cursor: wait; }
  .hint { margin-top: 14px; font-size: 13px; color: #7f91aa; }
  .msg { margin-top: 16px; padding: 12px 14px; border-radius: 10px; display: none; }
  .msg.err { display: block; background: rgba(239,68,68,.12); border: 1px solid rgba(239,68,68,.4); color: #fecaca; }
  .msg.ok { display: block; background: rgba(34,197,94,.12); border: 1px solid rgba(34,197,94,.4); color: #bbf7d0; }
</style>
</head>
<body>
<main>
  <h1>Chave da API DeepSeek</h1>
  <p>Cole sua API key da DeepSeek. Ela será salva somente neste computador, em <code>~/.memd/deepseek.key</code> (permissão 600), e o <code>memd</code> será reconfigurado para usar a API DeepSeek.</p>
  <form id="form" autocomplete="off">
    <label for="key">API key</label>
    <input id="key" name="key" type="password" placeholder="sk-..." autocomplete="off" spellcheck="false" required>
    <button id="btn" type="submit">Salvar chave e reiniciar memória</button>
    <div class="hint">Modelo: <strong>deepseek-flash</strong> · Endpoint: <code>https://api.deepseek.com</code></div>
    <div id="msg" class="msg"></div>
  </form>
</main>
<script>
const form = document.getElementById("form");
const input = document.getElementById("key");
const btn = document.getElementById("btn");
const msg = document.getElementById("msg");
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const key = input.value.trim();
  if (!key) return;
  msg.className = "msg";
  msg.textContent = "";
  btn.disabled = true;
  try {
    const response = await fetch("/save", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key })
    });
    const result = await response.json().catch(() => ({ ok: false, error: "resposta inválida" }));
    if (!response.ok || !result.ok) throw new Error(result.error || "falha ao salvar");
    msg.className = "msg ok";
    msg.textContent = "Chave salva com sucesso. memd reiniciado com a API DeepSeek. Você já pode fechar esta aba.";
    input.value = "";
  } catch (error) {
    msg.className = "msg err";
    msg.textContent = error.message || String(error);
    btn.disabled = false;
  }
});
</script>
</body>
</html>`;

const okPage = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Chave salva</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f17;color:#bbf7d0;font:16px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}</style>
</head><body><main><h1>Chave salva</h1><p>O memd foi reconfigurado para usar a API DeepSeek e reiniciado.</p></main></body></html>`;

function updateConfig(): void {
  let config: Record<string, unknown> = {};
  if (existsSync(CONFIG_FILE)) {
    try {
      config = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as Record<string, unknown>;
    } catch {
      config = {};
    }
  }
  const llm = (config.llm && typeof config.llm === "object" ? config.llm : {}) as Record<string, unknown>;
  config.llm = {
    ...llm,
    enabled: true,
    provider: "deepseek",
    modelID: "deepseek-flash",
    apiBase: "https://api.deepseek.com",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    apiKeyFile: "~/.memd/deepseek.key",
    semanticAliases: true,
  };
  mkdirSync(dirname(CONFIG_FILE), { recursive: true, mode: 0o700 });
  const tmp = `${CONFIG_FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`);
  renameSync(tmp, CONFIG_FILE);
}

function saveKey(key: string): { ok: true } | { ok: false; error: string } {
  const trimmed = key.trim();
  if (!/^sk-[A-Za-z0-9_-]{16,}$/.test(trimmed)) {
    return { ok: false, error: "Formato inválido: a chave DeepSeek deve começar com sk- e ter ao menos 16 caracteres." };
  }
  mkdirSync(MEMD_HOME, { recursive: true, mode: 0o700 });
  writeFileSync(KEY_FILE, `${trimmed}\n`, { mode: 0o600 });
  chmodSync(KEY_FILE, 0o600);
  updateConfig();
  try {
    Bun.spawnSync({
      cmd: [MEMDCTL, "restart"],
      env: { ...process.env, MEMD_HOME },
      stdout: "ignore",
      stderr: "ignore",
    });
  } catch {
    // o plugin sobe o memd sob demanda na próxima sessão
  }
  return { ok: true };
}

let saved = false;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/save") {
      if (saved) return Response.json({ ok: false, error: "Esta tela já foi utilizada." }, { status: 409 });
      const body = (await request.json().catch(() => ({}))) as { key?: unknown };
      const result = saveKey(typeof body.key === "string" ? body.key : "");
      if (!result.ok) return Response.json(result, { status: 400 });
      saved = true;
      setTimeout(() => {
        server.stop(true);
        process.exit(0);
      }, 600);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/healthz") return Response.json({ ok: true });
    if (request.method === "GET" && url.pathname === "/") {
      return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (request.method === "GET" && url.pathname === "/ok") {
      return new Response(okPage, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    return new Response("not found", { status: 404 });
  },
});

console.log(JSON.stringify({ ok: true, url: `http://127.0.0.1:${server.port}`, pid: process.pid }));
