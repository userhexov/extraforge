import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

const PORT = Number(process.env.PORT || 3000);
const CACHE_TTL_MS = clampNumber(process.env.CACHE_TTL_MS, 300000, 10000, 3600000);
const REQUEST_TIMEOUT_MS = clampNumber(process.env.REQUEST_TIMEOUT_MS, 8000, 1000, 20000);
const MAX_REPOS = clampNumber(process.env.MAX_REPOS, 20, 1, 50);
const REPOS = (process.env.PLUGIN_REPOS || "")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean)
  .slice(0, MAX_REPOS);

function clampNumber(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

const DEMO_PROJECTS = [
  {
    id: "demo-theme-kit",
    name: "Theme Kit",
    description: "Демонстрационный проект: набор настроек оформления и цветовых схем интерфейса.",
    version: "1.2.0",
    author: "ExtraForge",
    category: "Оформление",
    url: "https://github.com/",
    source: "demo",
    demo: true
  },
  {
    id: "demo-chat-tools",
    name: "Chat Tools",
    description: "Демонстрационный проект: небольшие инструменты для более удобной работы с чатами.",
    version: "0.9.4",
    author: "ExtraForge",
    category: "Инструменты",
    url: "https://github.com/",
    source: "demo",
    demo: true
  },
  {
    id: "demo-media-helper",
    name: "Media Helper",
    description: "Демонстрационный проект: дополнительные элементы управления медиаконтентом.",
    version: "1.0.1",
    author: "ExtraForge",
    category: "Медиа",
    url: "https://github.com/",
    source: "demo",
    demo: true
  }
];

let cache = { expiresAt: 0, projects: null, warnings: [] };

function resolveIndexUrl(input) {
  if (/^[\w.-]+\/[\w.-]+$/.test(input)) {
    return `https://raw.githubusercontent.com/${input}/main/extera-plugins.json`;
  }

  if (input.startsWith("https://github.com/")) {
    const clean = input.slice("https://github.com/".length).replace(/\/+$/, "");
    if (!/^[\w.-]+\/[\w.-]+$/.test(clean)) {
      throw new Error("Ожидается ссылка вида https://github.com/owner/repo");
    }
    return `https://raw.githubusercontent.com/${clean}/main/extera-plugins.json`;
  }

  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error("Некорректный адрес репозитория");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("Разрешены только HTTPS-ссылки");
  }

  const allowedHosts = new Set(["raw.githubusercontent.com", "github.com"]);
  if (!allowedHosts.has(parsed.hostname)) {
    throw new Error(`Домен ${parsed.hostname} не входит в список разрешённых`);
  }

  if (parsed.hostname === "github.com") {
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts.length !== 2) throw new Error("Некорректная ссылка GitHub");
    return `https://raw.githubusercontent.com/${parts[0]}/${parts[1]}/main/extera-plugins.json`;
  }

  if (!parsed.pathname.toLowerCase().endsWith(".json")) {
    throw new Error("Прямая ссылка должна вести на JSON-файл");
  }

  return parsed.href;
}

function cleanText(value, maxLength = 500) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLength);
}

function normalizePlugin(plugin, indexUrl) {
  if (!plugin || typeof plugin !== "object" || Array.isArray(plugin)) return null;

  const id = cleanText(plugin.id || plugin.__id__, 120);
  if (!id) return null;

  const rawUrl = cleanText(plugin.file || plugin.url, 1000);
  let projectUrl = "";
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl, indexUrl);
      if (["https:", "http:"].includes(parsed.protocol)) projectUrl = parsed.href;
    } catch {}
  }

  const sha256 = cleanText(plugin.sha256, 64).toLowerCase();
  const validHash = /^[a-f0-9]{64}$/.test(sha256);

  return {
    id,
    name: cleanText(plugin.name || plugin.__name__, 100) || "Без названия",
    description: cleanText(plugin.description || plugin.__description__, 700) || "Описание пока не добавлено.",
    version: cleanText(plugin.version || plugin.__version__, 40) || "1.0.0",
    author: cleanText(plugin.author || plugin.__author__, 80) || "Не указан",
    category: cleanText(plugin.category || plugin.__category__, 50) || "Плагин",
    url: projectUrl || indexUrl,
    sha256: validHash ? sha256 : null,
    source: "repository",
    demo: false
  };
}

async function fetchIndex(repo) {
  const indexUrl = resolveIndexUrl(repo);
  const response = await fetch(indexUrl, {
    headers: {
      "User-Agent": "ExtraForge/2.0",
      "Accept": "application/json"
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    redirect: "error"
  });

  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("json") && !indexUrl.endsWith(".json")) {
    throw new Error("Сервер вернул неожиданный тип содержимого");
  }

  const data = await response.json();
  const entries = Array.isArray(data) ? data : (data.plugins || data.store || []);
  if (!Array.isArray(entries)) throw new Error("В индексе нет массива plugins/store");

  return entries.map((item) => normalizePlugin(item, indexUrl)).filter(Boolean);
}

async function getProjects(forceRefresh = false) {
  if (!forceRefresh && cache.projects && Date.now() < cache.expiresAt) {
    return cache;
  }

  const settled = await Promise.allSettled(REPOS.map(fetchIndex));
  const collected = [];
  const warnings = [];

  settled.forEach((result, index) => {
    if (result.status === "fulfilled") {
      collected.push(...result.value);
    } else {
      warnings.push({
        repository: REPOS[index],
        message: result.reason?.message || "Неизвестная ошибка"
      });
      console.warn(`[ExtraForge] ${REPOS[index]}: ${result.reason?.message}`);
    }
  });

  const unique = new Map();
  for (const project of collected) unique.set(project.id, project);

  const projects = unique.size ? [...unique.values()] : DEMO_PROJECTS;
  cache = {
    expiresAt: Date.now() + CACHE_TTL_MS,
    projects,
    warnings
  };
  return cache;
}

app.disable("x-powered-by");
app.use(express.static(__dirname, {
  extensions: ["html"],
  maxAge: process.env.NODE_ENV === "production" ? "1h" : 0
}));

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", configuredRepositories: REPOS.length });
});

app.get("/api/projects", async (_req, res) => {
  try {
    const result = await getProjects();
    res.set("Cache-Control", "public, max-age=60");
    res.json({
      projects: result.projects,
      meta: {
        count: result.projects.length,
        demo: result.projects.every((project) => project.demo),
        updatedAt: new Date(result.expiresAt - CACHE_TTL_MS).toISOString(),
        warnings: result.warnings
      }
    });
  } catch (error) {
    console.error("[ExtraForge] API error:", error);
    res.status(500).json({ error: "Не удалось загрузить каталог проектов" });
  }
});

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, () => {
  console.log(`[ExtraForge] Server: http://localhost:${PORT}`);
  console.log(`[ExtraForge] Repositories configured: ${REPOS.length}`);
});
