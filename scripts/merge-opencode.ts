/**
 * Insere/atualiza a entrada do plugin no opencode.json preservando o restante.
 * Uso: bun scripts/merge-opencode.ts <opencode.json> <caminho-do-plugin>
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const configPath = process.argv[2];
const pluginPath = process.argv[3];
if (!configPath || !pluginPath) {
  console.error("uso: merge-opencode.ts <opencode.json> <caminho-do-plugin>");
  process.exit(2);
}

type Entry = string | { package?: string; options?: Record<string, unknown> };

let config: Record<string, unknown> = {};
if (existsSync(configPath)) {
  const raw = readFileSync(configPath, "utf8").trim();
  if (raw.length > 0) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) config = parsed as Record<string, unknown>;
    } catch (error) {
      console.error(`opencode.json inválido em ${configPath}: ${(error as Error).message}`);
      process.exit(1);
    }
  }
}

const target = resolve(pluginPath);
const current = Array.isArray(config.plugins) ? (config.plugins as Entry[]) : [];
const filtered = current.filter((entry) => {
  if (typeof entry === "string") return !entry.includes("memoria") && resolve(entry) !== target;
  const pkg = typeof entry?.package === "string" ? entry.package : "";
  if (!pkg) return true;
  if (pkg.includes("memoria")) return false;
  try {
    return resolve(pkg) !== target;
  } catch {
    return true;
  }
});
const next = { ...config, plugins: [...filtered, { package: target, options: {} }] };
mkdirSync(dirname(configPath), { recursive: true });
if (existsSync(configPath)) writeFileSync(`${configPath}.bak`, readFileSync(configPath));
writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`);
console.log(`plugin registrado em ${configPath}: ${target}`);
