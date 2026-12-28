/**
 * Kagebozhu Worker — Zhmykh 0.8 Playlist Control
 * Spotify operator tools + playlist history/memory in KV
 */

const MAX_TRACKS_PER_CHUNK = 100;
const PLAYLIST_TTL = 60 * 60 * 24 * 90;
const MAX_OPERATOR_STEPS = 8;
const MAX_SPOTIFY_PAGES = 220;

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" }
  });
}

function validId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

function playlistKey(workspaceId, playlistId, suffix) {
  return `playlist:${workspaceId}:${playlistId}:${suffix}`;
}

function userKey(userId, kind, suffix = "") {
  return `user:${userId}:${kind}${suffix ? ":" + suffix : ""}`;
}

function compactTrack(track) {
  return {
    name: String(track?.name || "").slice(0, 300),
    artists: String(track?.artists || "").slice(0, 500),
    album: String(track?.album || "").slice(0, 300),
    uri: String(track?.uri || "").slice(0, 300),
    url: String(track?.url || "").slice(0, 1000),
    duration_ms: Math.max(0, Number(track?.duration_ms) || 0),
    id: String(track?.id || "").slice(0, 64)
  };
}

async function readPlaylistContext(kv, ref, userMessage) {
  if (!kv || !ref || !validId(ref.workspaceId) || !validId(ref.playlistId)) return null;
  const prefix = playlistKey(ref.workspaceId, ref.playlistId, "");
  const meta = await kv.get(prefix + "meta", "json");
  if (!meta || !Number.isInteger(meta.chunkCount) || meta.chunkCount < 1 || meta.chunkCount > 100) return null;

  const allTracks = [];
  const chunkSummaries = [];
  const artistCounts = new Map();
  const queryWords = String(userMessage || "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 2);
  const matches = [];
  const chunkResults = [];

  for (let start = 0; start < meta.chunkCount; start += 8) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(8, meta.chunkCount - start) }, (_, offset) =>
        kv.get(prefix + `chunk:${start + offset}`, "json").catch(() => null)
      )
    );
    chunkResults.push(...batch);
  }

  for (let i = 0; i < chunkResults.length; i++) {
    const chunk = chunkResults[i];
    if (!Array.isArray(chunk)) continue;
    const tracks = chunk.map(compactTrack);
    allTracks.push(...tracks);
    const localArtists = new Map();
    for (const track of tracks) {
      for (const artist of track.artists.split(/,\s*/).filter(Boolean)) {
        artistCounts.set(artist, (artistCounts.get(artist) || 0) + 1);
        localArtists.set(artist, (localArtists.get(artist) || 0) + 1);
      }
      if (queryWords.some((word) => `${track.name} ${track.artists} ${track.album}`.toLowerCase().includes(word))) {
        matches.push(track);
      }
    }
    const topLocal = [...localArtists.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n, c]) => `${n} (${c})`);
    const first = tracks[0] ? `${tracks[0].name} — ${tracks[0].artists}` : "";
    const last = tracks.at(-1) ? `${tracks.at(-1).name} — ${tracks.at(-1).artists}` : "";
    chunkSummaries.push(`Блок ${i + 1}: ${tracks.length} тр.; ${topLocal.join(", ") || "—"}; ${first} … ${last}`);
  }

  const topArtists = [...artistCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 35).map(([n, c]) => `${n} — ${c}`);
  const relevant = (matches.length ? matches : allTracks).slice(0, 28);
  const formatTracks = (list) => list.map((t, i) => `${i + 1}. ${t.name} — ${t.artists}`).join("\n");

  return `
СОХРАНЁННЫЙ ПЛЕЙЛИСТ (Playlist Engine KV):
Название: ${meta.name}
Треков: ${allTracks.length} (Spotify total: ${meta.total})
${topArtists.slice(0, 15).join("\n")}
${chunkSummaries.slice(0, 20).join("\n")}
Первые:\n${formatTracks(allTracks.slice(0, 12))}
Последние:\n${formatTracks(allTracks.slice(-12))}
Релевантные:\n${formatTracks(relevant)}
`.slice(0, 10500);
}

async function spotifyFetch(token, path, options = {}) {
  if (!token || typeof token !== "string" || token.length < 20) {
    return { ok: false, error: "Нет Spotify access token. Пользователь должен войти." };
  }
  const url = path.startsWith("http") ? path : `https://api.spotify.com/v1${path}`;
  try {
    const res = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(options.headers || {})
      }
    });
    if (res.status === 204) return { ok: true, data: null };
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: data?.error?.message || `Spotify HTTP ${res.status}`,
        retryAfter: res.headers.get("Retry-After")
      };
    }
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: e.message || "network error" };
  }
}

// Новые приложения Spotify пишут в /items, старые (extended quota) — в /tracks.
async function playlistWrite(token, playlistId, method, body) {
  const base = `/playlists/${encodeURIComponent(playlistId)}`;
  const result = await spotifyFetch(token, `${base}/items`, { method, body: JSON.stringify(body) });
  if (result.ok || ![403, 404].includes(result.status)) return result;
  const old = body.items ? { tracks: body.items } : body;
  return spotifyFetch(token, `${base}/tracks`, { method, body: JSON.stringify(old) });
}

async function spotifyCollect(token, path, maxItems = 200) {
  const items = [];
  let next = path;
  let pages = 0;
  const seen = new Set();
  while (next && items.length < maxItems && pages < MAX_SPOTIFY_PAGES) {
    const requestPath = next.startsWith("https://api.spotify.com/v1")
      ? next.slice("https://api.spotify.com/v1".length)
      : next;
    if (seen.has(requestPath)) return { ok: false, error: "Spotify pagination: повторилась ссылка следующей страницы." };
    seen.add(requestPath);
    pages += 1;
    const result = await spotifyFetch(token, requestPath);
    if (!result.ok) return result;
    if (!Array.isArray(result.data?.items)) return { ok: false, error: "Spotify вернул некорректную страницу списка." };
    items.push(...result.data.items);
    next = result.data.next || null;
  }
  if (next && items.length < maxItems) {
    return { ok: false, error: "Spotify: достигнут лимит страниц до завершения синхронизации." };
  }
  return { ok: true, data: items.slice(0, maxItems) };
}

function mapTrack(t) {
  if (!t || t.is_local) return null;
  return compactTrack({
    name: t.name,
    artists: (t.artists || []).map((a) => a.name).join(", "),
    album: t.album?.name || "",
    uri: t.uri || "",
    url: t.external_urls?.spotify || "",
    duration_ms: t.duration_ms || 0,
    id: t.id || ""
  });
}

function analyzePlaylistLocal(tracks, name = "") {
  const list = (tracks || []).map(compactTrack).filter((t) => t.name);
  const total = list.length;
  const artistCounts = new Map();
  const nameCounts = new Map();
  for (const t of list) {
    for (const a of t.artists.split(/,\s*/).filter(Boolean)) {
      artistCounts.set(a, (artistCounts.get(a) || 0) + 1);
    }
    const key = `${t.name.toLowerCase()}|${t.artists.toLowerCase()}`;
    nameCounts.set(key, (nameCounts.get(key) || 0) + 1);
  }
  const topArtists = [...artistCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([artist, count]) => ({ artist, count, share: total ? +(count / total).toFixed(3) : 0 }));
  const duplicates = [...nameCounts.entries()]
    .filter(([, c]) => c > 1)
    .map(([key, count]) => {
      const [n, a] = key.split("|");
      return { name: n, artists: a, count };
    });
  const sameArtistRuns = [];
  let runStart = 0;
  for (let i = 1; i <= list.length; i++) {
    const prev = list[i - 1]?.artists;
    const cur = list[i]?.artists;
    if (i === list.length || cur !== prev) {
      const len = i - runStart;
      if (len >= 3) sameArtistRuns.push({ from: runStart + 1, to: i, artists: prev, length: len });
      runStart = i;
    }
  }
  return {
    playlistName: name || null,
    totalTracks: total,
    uniqueArtists: artistCounts.size,
    artistDiversityRatio: total ? +(artistCounts.size / total).toFixed(3) : 0,
    topArtists,
    duplicateTracks: duplicates.slice(0, 20),
    sameArtistRuns: sameArtistRuns.slice(0, 15),
    opening: list.slice(0, 5).map((t, i) => ({ pos: i + 1, name: t.name, artists: t.artists })),
    closing: list.slice(-5).map((t, i) => ({
      pos: Math.max(1, total - 5) + i + 1,
      name: t.name,
      artists: t.artists
    })),
    notes: ["Только метаданные. BPM/key/energy не выдумываются."]
  };
}

const TOOL_DECLARATIONS = [
  {
    name: "get_playlists",
    description: "Список плейлистов пользователя: id, name, total tracks, owner.",
    parameters: {
      type: "object",
      properties: { limit: { type: "integer", description: "1–50" } }
    }
  },
  {
    name: "get_playlist_tracks",
    description: "Полный состав плейлиста по id с пагинацией. Возвращает position, name, artists, uri, id.",
    parameters: {
      type: "object",
      properties: {
        playlistId: { type: "string" },
        limit: { type: "integer", description: "1–10000, default 10000" }
      },
      required: ["playlistId"]
    }
  },
  {
    name: "search_catalog",
    description: "Поиск треков/артистов в каталоге Spotify.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        type: { type: "string", enum: ["track", "artist", "track,artist"] },
        limit: { type: "integer" }
      },
      required: ["query"]
    }
  },
  {
    name: "get_top_tracks",
    description: "Топ треков пользователя.",
    parameters: {
      type: "object",
      properties: {
        time_range: { type: "string", enum: ["short_term", "medium_term", "long_term"] },
        limit: { type: "integer" }
      }
    }
  },
  {
    name: "get_top_artists",
    description: "Топ артистов пользователя.",
    parameters: {
      type: "object",
      properties: {
        time_range: { type: "string", enum: ["short_term", "medium_term", "long_term"] },
        limit: { type: "integer" }
      }
    }
  },
  {
    name: "get_recently_played",
    description: "Недавние прослушивания.",
    parameters: { type: "object", properties: { limit: { type: "integer" } } }
  },
  {
    name: "get_saved_tracks",
    description: "Liked Songs.",
    parameters: { type: "object", properties: { limit: { type: "integer" } } }
  },
  {
    name: "analyze_playlist",
    description: "Структурный анализ массива треков без фейковых аудиофич.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        tracks: { type: "array", items: { type: "object" } }
      },
      required: ["tracks"]
    }
  },
  {
    name: "propose_spotify_write",
    description:
      "Черновик изменения Spotify (НЕ выполняет). action: add_tracks | remove_tracks | replace_order | rename_playlist | create_playlist.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["add_tracks", "remove_tracks", "replace_order", "rename_playlist", "create_playlist"]
        },
        playlistId: { type: "string" },
        playlistName: { type: "string" },
        uris: { type: "array", items: { type: "string" } },
        fullOrderUris: { type: "array", items: { type: "string" } },
        newName: { type: "string" },
        description: { type: "string" },
        reason: { type: "string" }
      },
      required: ["action", "reason"]
    }
  }
];

async function executeTool(name, args, token) {
  const a = args && typeof args === "object" ? args : {};
  switch (name) {
    case "get_playlists": {
      const limit = Math.min(50, Math.max(1, Number(a.limit) || 50));
      const result = await spotifyCollect(token, `/me/playlists?limit=50`, limit);
      if (!result.ok) return result;
      return {
        ok: true,
        data: result.data.map((p) => ({
          id: p.id,
          name: p.name,
          tracksTotal:
            typeof p.items?.total === "number"
              ? p.items.total
              : typeof p.tracks?.total === "number"
                ? p.tracks.total
                : typeof p.tracks === "number"
                  ? p.tracks
                  : null,
          public: p.public,
          owner: p.owner?.display_name || p.owner?.id || "",
          description: (p.description || "").slice(0, 200)
        }))
      };
    }
    case "get_playlist_tracks": {
      if (!a.playlistId) return { ok: false, error: "playlistId обязателен" };
      const limit = Math.min(10000, Math.max(1, Number(a.limit) || 10000));
      let result = await spotifyCollect(
        token,
        `/playlists/${encodeURIComponent(a.playlistId)}/tracks?limit=100`,
        limit
      );
      if (!result.ok || !(result.data||[]).length) {
        const alt = await spotifyCollect(
          token,
          `/playlists/${encodeURIComponent(a.playlistId)}/items?limit=50`,
          limit
        );
        if (alt.ok && (alt.data||[]).length) result = alt;
        else if (!result.ok) return result.ok ? result : alt;
      }
      if (!result.ok) return result;
      const tracks = result.data
        .map((x, i) => {
          const raw = x.item || x.track || x;
          if (!raw || raw.type === "episode") return null;
          if (raw.type && raw.type !== "track") return null;
          const m = mapTrack(raw) || (raw.is_local ? compactTrack({
            name: raw.name,
            artists: (raw.artists || []).map((artist) => artist.name).join(", "),
            album: raw.album?.name || "",
            uri: raw.uri || "",
            url: "",
            duration_ms: raw.duration_ms || 0,
            id: raw.id || ""
          }) : null);
          return m ? { position: i + 1, ...m } : null;
        })
        .filter(Boolean);
      return { ok: true, data: { playlistId: a.playlistId, count: tracks.length, tracks } };
    }
    case "search_catalog": {
      const query = String(a.query || "").trim();
      if (!query) return { ok: false, error: "query обязателен" };
      const type = ["track", "artist", "track,artist"].includes(a.type) ? a.type : "track";
      const limit = Math.min(30, Math.max(1, Number(a.limit) || 15));
      const result = await spotifyFetch(
        token,
        `/search?q=${encodeURIComponent(query)}&type=${encodeURIComponent(type)}&limit=${limit}`
      );
      if (!result.ok) return result;
      return {
        ok: true,
        data: {
          query,
          tracks: (result.data.tracks?.items || []).map(mapTrack).filter(Boolean),
          artists: (result.data.artists?.items || []).map((x) => ({
            id: x.id,
            name: x.name,
            genres: (x.genres || []).slice(0, 5)
          }))
        }
      };
    }
    case "get_top_tracks": {
      const time_range = ["short_term", "medium_term", "long_term"].includes(a.time_range)
        ? a.time_range
        : "medium_term";
      const limit = Math.min(50, Math.max(1, Number(a.limit) || 20));
      const result = await spotifyFetch(token, `/me/top/tracks?time_range=${time_range}&limit=${limit}`);
      if (!result.ok) return result;
      return { ok: true, data: { time_range, tracks: (result.data.items || []).map(mapTrack).filter(Boolean) } };
    }
    case "get_top_artists": {
      const time_range = ["short_term", "medium_term", "long_term"].includes(a.time_range)
        ? a.time_range
        : "medium_term";
      const limit = Math.min(50, Math.max(1, Number(a.limit) || 15));
      const result = await spotifyFetch(token, `/me/top/artists?time_range=${time_range}&limit=${limit}`);
      if (!result.ok) return result;
      return {
        ok: true,
        data: {
          time_range,
          artists: (result.data.items || []).map((x) => ({
            id: x.id,
            name: x.name,
            genres: (x.genres || []).slice(0, 6)
          }))
        }
      };
    }
    case "get_recently_played": {
      const limit = Math.min(50, Math.max(1, Number(a.limit) || 20));
      const result = await spotifyFetch(token, `/me/player/recently-played?limit=${limit}`);
      if (!result.ok) return result;
      return { ok: true, data: (result.data.items || []).map((x) => mapTrack(x.track)).filter(Boolean) };
    }
    case "get_saved_tracks": {
      const limit = Math.min(100, Math.max(1, Number(a.limit) || 50));
      const result = await spotifyCollect(token, `/me/tracks?limit=50`, limit);
      if (!result.ok) return result;
      return { ok: true, data: result.data.map((x) => mapTrack(x.track)).filter(Boolean) };
    }
    case "analyze_playlist":
      return { ok: true, data: analyzePlaylistLocal(a.tracks || [], String(a.name || "")) };
    case "propose_spotify_write":
      return {
        ok: true,
        data: {
          type: "pending_approval",
          action: a.action,
          playlistId: a.playlistId || null,
          playlistName: a.playlistName || null,
          uris: Array.isArray(a.uris) ? a.uris.slice(0, 100) : [],
          fullOrderUris: Array.isArray(a.fullOrderUris) ? a.fullOrderUris.slice(0, 10000) : [],
          newName: a.newName || null,
          description: a.description || null,
          reason: String(a.reason || "").slice(0, 1000),
          status: "awaiting_user_confirmation",
          note: "НЕ применено. Нужно подтверждение в UI."
        }
      };
    default:
      return { ok: false, error: `Неизвестный инструмент: ${name}` };
  }
}

function extractFunctionCalls(parts) {
  return (parts || []).filter((p) => p.functionCall?.name).map((p) => ({
    name: p.functionCall.name,
    args: p.functionCall.args || {}
  }));
}

function extractText(parts) {
  return (parts || []).map((p) => p.text || "").join("\n").trim();
}

function collectApprovals(trace) {
  return (trace || []).map((t) => t.approval).filter(Boolean);
}

async function runGeminiOperator({ apiKey, model, systemInstruction, contents, token }) {
  const endpoint =
    `https://generativelanguage.googleapis.com/v1beta/models/` +
    `${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const trace = [];
  let workingContents = contents.map((c) => ({ ...c }));

  for (let step = 0; step < MAX_OPERATOR_STEPS; step++) {
    const body = {
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents: workingContents,
      tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
      toolConfig: { functionCallingConfig: { mode: "AUTO" } },
      generationConfig: { temperature: 0.5, maxOutputTokens: 8192, topP: 0.9 }
    };

    let aiResponse;
    let result = {};
    const retryable = new Set([429, 500, 502, 503, 504]);
    for (let attempt = 0; attempt < 3; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort("timeout"), 28000);
      try {
        aiResponse = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal
        });
      } finally {
        clearTimeout(timeout);
      }
      result = await aiResponse.json().catch(() => ({}));
      if (aiResponse.ok || !retryable.has(aiResponse.status) || attempt === 2) break;
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }

    if (!aiResponse?.ok) {
      return { ok: false, status: aiResponse?.status || 502, error: result?.error?.message || "Gemini failed", trace };
    }

    const parts = result?.candidates?.[0]?.content?.parts || [];
    const calls = extractFunctionCalls(parts);
    if (!calls.length) {
      return { ok: true, reply: extractText(parts), trace, model, approvals: collectApprovals(trace) };
    }

    workingContents.push({ role: "model", parts });
    const responseParts = [];
    for (const call of calls) {
      const started = Date.now();
      const toolResult = await executeTool(call.name, call.args, token);
      trace.push({
        step: step + 1,
        tool: call.name,
        args: call.args,
        ok: Boolean(toolResult.ok),
        ms: Date.now() - started,
        approval: toolResult?.data?.type === "pending_approval" ? toolResult.data : null
      });
      responseParts.push({ functionResponse: { name: call.name, response: toolResult } });
    }
    workingContents.push({ role: "user", parts: responseParts });
  }

  return {
    ok: true,
    reply: "Лимит шагов оператора. Уточни задачу или продолжи.",
    trace,
    model,
    approvals: collectApprovals(trace),
    truncated: true
  };
}

const SYSTEM_BASE = `Ты — Жмых, музыкальный ИИ-оператор Kagebozhu (Playlist Control).

Ты управляешь плейлистами через инструменты Spotify. Не выдумывай состав плейлиста — вызывай get_playlist_tracks.
Не выдумывай BPM/key/energy.
Находи плейлист по названию в списке ПЛЕЙЛИСТЫ и сам бери его id. Никогда не показывай id пользователю и не проси их.
Название и описание меняй действием rename_playlist (поля newName и description).
Изменения Spotify только через propose_spotify_write (черновик); пользователь подтверждает в UI.
Отвечай на русском, если пользователь пишет по-русски.
Используй музыкальную память и историю версий из контекста, если они переданы.
Для задач «пересобери / усиль начало / удали слабые» сначала загрузи актуальные треки инструментом.`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return json({
        status: "online",
        project: "Kagebozhu",
        version: "0.8.3-tracks-first",
        aiModel: env.GEMINI_MODEL || "gemini-2.0-flash",
        aiConfigured: Boolean(env.GEMINI_API_KEY),
        playlistStorageConfigured: Boolean(env.PLAYLISTS),
        operatorTools: TOOL_DECLARATIONS.map((t) => t.name),
        message: env.GEMINI_API_KEY ? "Жмых Playlist Control готов" : "Нет GEMINI_API_KEY"
      });
    }

    // ——— Memory KV ———
    if (url.pathname === "/api/memory" && request.method === "GET") {
      if (!env.PLAYLISTS) return json({ error: "KV PLAYLISTS не подключён" }, 503);
      const userId = url.searchParams.get("userId");
      if (!validId(userId || "")) return json({ error: "userId" }, 400);
      const data = (await env.PLAYLISTS.get(userKey(userId, "memory"), "json")) || {
        preferences: {},
        projects: {},
        decisions: [],
        rules: []
      };
      return json({ ok: true, memory: data });
    }

    if (url.pathname === "/api/memory" && request.method === "PUT") {
      if (!env.PLAYLISTS) return json({ error: "KV PLAYLISTS не подключён" }, 503);
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "JSON" }, 400);
      }
      if (!validId(body.userId || "")) return json({ error: "userId" }, 400);
      const memory = {
        preferences: body.memory?.preferences || {},
        projects: body.memory?.projects || {},
        decisions: Array.isArray(body.memory?.decisions) ? body.memory.decisions.slice(-100) : [],
        rules: Array.isArray(body.memory?.rules) ? body.memory.rules.slice(-100) : [],
        updatedAt: new Date().toISOString()
      };
      await env.PLAYLISTS.put(userKey(body.userId, "memory"), JSON.stringify(memory), {
        expirationTtl: PLAYLIST_TTL
      });
      return json({ ok: true });
    }

    // ——— Playlist history in KV ———
    if (url.pathname === "/api/playlist/history" && request.method === "GET") {
      if (!env.PLAYLISTS) return json({ error: "KV PLAYLISTS не подключён" }, 503);
      const userId = url.searchParams.get("userId");
      const playlistId = url.searchParams.get("playlistId");
      if (!validId(userId || "") || !validId(playlistId || "")) return json({ error: "ids" }, 400);
      const data = (await env.PLAYLISTS.get(userKey(userId, "phistory", playlistId), "json")) || {
        versions: [],
        journal: []
      };
      return json({ ok: true, history: data });
    }

    if (url.pathname === "/api/playlist/history" && request.method === "POST") {
      if (!env.PLAYLISTS) return json({ error: "KV PLAYLISTS не подключён" }, 503);
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "JSON" }, 400);
      }
      const { userId, playlistId, version, journalEntry } = body || {};
      if (!validId(userId || "") || !validId(playlistId || "")) return json({ error: "ids" }, 400);
      const key = userKey(userId, "phistory", playlistId);
      const data = (await env.PLAYLISTS.get(key, "json")) || { versions: [], journal: [] };
      if (version && Array.isArray(version.uris)) {
        data.versions.push({
          id: version.id || crypto.randomUUID(),
          at: version.at || new Date().toISOString(),
          reason: String(version.reason || "snapshot").slice(0, 200),
          name: String(version.name || "").slice(0, 200),
          total: Math.min(version.uris.length, 10000),
          uris: version.uris.slice(0, 10000),
          tracks: Array.isArray(version.tracks) ? version.tracks.slice(0, 200) : []
        });
        if (data.versions.length > 30) data.versions = data.versions.slice(-30);
      }
      if (journalEntry) {
        data.journal.push({
          at: new Date().toISOString(),
          ...journalEntry
        });
        if (data.journal.length > 100) data.journal = data.journal.slice(-100);
      }
      await env.PLAYLISTS.put(key, JSON.stringify(data), { expirationTtl: PLAYLIST_TTL });
      return json({ ok: true, versions: data.versions.length });
    }

    // legacy chunk/commit
    if (url.pathname === "/api/playlist/chunk" && request.method === "POST") {
      if (!env.PLAYLISTS) return json({ error: "KV не подключён" }, 503);
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "JSON" }, 400);
      }
      const { workspaceId, playlistId, chunkIndex, tracks } = body || {};
      if (
        !validId(workspaceId) ||
        !validId(playlistId) ||
        !Number.isInteger(chunkIndex) ||
        chunkIndex < 0 ||
        chunkIndex >= 100 ||
        !Array.isArray(tracks) ||
        tracks.length > MAX_TRACKS_PER_CHUNK
      ) {
        return json({ error: "Некорректная порция" }, 400);
      }
      const clean = tracks.map(compactTrack).filter((t) => t.name && t.artists);
      await env.PLAYLISTS.put(
        playlistKey(workspaceId, playlistId, `chunk:${chunkIndex}`),
        JSON.stringify(clean),
        { expirationTtl: PLAYLIST_TTL }
      );
      return json({ ok: true, chunkIndex, stored: clean.length });
    }

    if (url.pathname === "/api/playlist/commit" && request.method === "POST") {
      if (!env.PLAYLISTS) return json({ error: "KV не подключён" }, 503);
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "JSON" }, 400);
      }
      const { workspaceId, playlistId, name, description, url: playlistUrl, total, chunkCount } = body || {};
      if (
        !validId(workspaceId) ||
        !validId(playlistId) ||
        typeof name !== "string" ||
        !Number.isInteger(chunkCount) ||
        chunkCount < 1 ||
        chunkCount > 100 ||
        !Number.isInteger(total)
      ) {
        return json({ error: "Некорректные метаданные" }, 400);
      }
      let storedCount = 0;
      for (let i = 0; i < chunkCount; i++) {
        const chunk = await env.PLAYLISTS.get(playlistKey(workspaceId, playlistId, `chunk:${i}`), "json");
        if (!Array.isArray(chunk)) return json({ error: `Нет блока ${i}` }, 409);
        storedCount += chunk.length;
      }
      if (storedCount !== total) return json({ error: `Сохранено ${storedCount}/${total}` }, 409);
      const meta = {
        name: name.slice(0, 300),
        description: String(description || "").slice(0, 2000),
        url: String(playlistUrl || "").slice(0, 1000),
        total,
        chunkCount,
        updatedAt: new Date().toISOString()
      };
      await env.PLAYLISTS.put(playlistKey(workspaceId, playlistId, "meta"), JSON.stringify(meta), {
        expirationTtl: PLAYLIST_TTL
      });
      return json({ ok: true, playlist: meta });
    }

    // Zhmykh
    if (url.pathname === "/api/zhmykh" && request.method === "POST") {
      if (!env.GEMINI_API_KEY) return json({ error: "Нет GEMINI_API_KEY" }, 503);
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "JSON" }, 400);
      }
      const message = typeof body.message === "string" ? body.message.trim() : "";
      if (!message) return json({ error: "Пустое сообщение" }, 400);
      if (message.length > 4000) return json({ error: "Слишком длинное" }, 413);

      const requestId = crypto.randomUUID();
      const history = Array.isArray(body.history) ? body.history.slice(-8) : [];
      const contents = [];
      for (const item of history) {
        if (!item || !["user", "model"].includes(item.role) || typeof item.text !== "string") continue;
        const text = item.text.trim().slice(0, 1200);
        if (text) contents.push({ role: item.role, parts: [{ text }] });
      }

      let spotifyContext = "Контекст Spotify не передан.";
      if (body.spotifyContext && typeof body.spotifyContext === "object") {
        try {
          spotifyContext = JSON.stringify({ ...body.spotifyContext, playlists: undefined, memory: undefined }).slice(0, 7000);
        } catch {
          spotifyContext = "Контекст повреждён.";
        }
      }

      let playlistContext = "KV playlist engine не подключён.";
      if (body.playlistRef && env.PLAYLISTS) {
        try {
          playlistContext =
            (await readPlaylistContext(env.PLAYLISTS, body.playlistRef, message)) ||
            "Сохранённый плейлист не найден.";
        } catch {
          playlistContext = "Ошибка чтения KV плейлиста.";
        }
      }

      let memoryContext = "";
      if (body.memory && typeof body.memory === "object") {
        try {
          memoryContext = "\nМУЗЫКАЛЬНАЯ ПАМЯТЬ:\n" + JSON.stringify(body.memory).slice(0, 3500);
        } catch {}
      }

      const systemInstruction = `${SYSTEM_BASE}

ПЛЕЙЛИСТЫ (название [id для инструментов], число треков):
${(body.spotifyContext?.playlists || []).slice(0, 500).map((p) => `${String(p?.name || "").slice(0, 100)} [${p?.id}], ${p?.tracksTotal ?? "?"}`).join("\n")}

КОНТЕКСТ SPOTIFY:
${spotifyContext}

${playlistContext}
${memoryContext}`;

      contents.push({ role: "user", parts: [{ text: message }] });
      const model = String(env.GEMINI_MODEL || "gemini-2.0-flash").trim();
      const spotifyToken = typeof body.spotifyToken === "string" ? body.spotifyToken : "";

      try {
        const outcome = await runGeminiOperator({
          apiKey: env.GEMINI_API_KEY,
          model,
          systemInstruction,
          contents,
          token: spotifyToken
        });
        if (!outcome.ok) {
          const status = outcome.status || 502;
          return json(
            {
              error: status === 429 ? "Rate limit ИИ" : `ИИ ошибка ${status}`,
              detail: String(outcome.error || "").slice(0, 400),
              requestId,
              trace: outcome.trace || []
            },
            status === 429 ? 429 : 502
          );
        }
        if (!outcome.reply) {
          return json({ error: "Пустой ответ ИИ", requestId, trace: outcome.trace || [] }, 502);
        }
        return json({
          reply: outcome.reply,
          model,
          requestId,
          operator: {
            steps: (outcome.trace || []).length,
            truncated: Boolean(outcome.truncated),
            toolsUsed: [...new Set((outcome.trace || []).map((t) => t.tool))]
          },
          trace: (outcome.trace || []).map((t) => ({
            step: t.step,
            tool: t.tool,
            ok: t.ok,
            ms: t.ms
          })),
          approvals: outcome.approvals || []
        });
      } catch (error) {
        return json(
          {
            error: error?.name === "AbortError" ? "Таймаут ИИ" : "Сбой оператора",
            requestId
          },
          502
        );
      }
    }

    // Apply Spotify writes
    if (url.pathname === "/api/spotify/apply" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "JSON" }, 400);
      }
      const token = typeof body.spotifyToken === "string" ? body.spotifyToken : "";
      if (!token) return json({ error: "Нет token" }, 401);
      const action = body.action;

      if (action === "add_tracks") {
        const playlistId = body.playlistId;
        const uris = Array.isArray(body.uris) ? body.uris.filter(Boolean).slice(0, 100) : [];
        if (!playlistId || !uris.length) return json({ error: "playlistId/uris" }, 400);
        const result = await playlistWrite(token, playlistId, "POST", { uris });
        if (!result.ok) return json({ error: result.error }, result.status || 502);
        return json({ ok: true, snapshot_id: result.data?.snapshot_id || null });
      }

      if (action === "remove_tracks") {
        const playlistId = body.playlistId;
        const uris = Array.isArray(body.uris) ? body.uris.filter(Boolean).slice(0, 100) : [];
        if (!playlistId || !uris.length) return json({ error: "playlistId/uris" }, 400);
        const result = await playlistWrite(token, playlistId, "DELETE", { items: uris.map((uri) => ({ uri })) });
        if (!result.ok) return json({ error: result.error }, result.status || 502);
        return json({ ok: true, snapshot_id: result.data?.snapshot_id || null });
      }

      if (action === "create_playlist") {
        const name = String(body.name || "").trim().slice(0, 200);
        if (!name) return json({ error: "name" }, 400);
        const result = await spotifyFetch(token, "/me/playlists", {
          method: "POST",
          body: JSON.stringify({
            name,
            description: String(body.description || "Создано Жмыхом").slice(0, 300),
            public: false
          })
        });
        if (!result.ok) return json({ error: result.error }, result.status || 502);
        return json({ ok: true, playlist: { id: result.data.id, name: result.data.name, uri: result.data.uri } });
      }

      if (action === "rename_playlist") {
        const playlistId = body.playlistId;
        if (!playlistId) return json({ error: "playlistId" }, 400);
        const payload = {};
        if (body.name) payload.name = String(body.name).slice(0, 200);
        if (body.description != null) payload.description = String(body.description).slice(0, 300);
        const result = await spotifyFetch(token, `/playlists/${encodeURIComponent(playlistId)}`, {
          method: "PUT",
          body: JSON.stringify(payload)
        });
        if (!result.ok) return json({ error: result.error }, result.status || 502);
        return json({ ok: true });
      }

      if (action === "replace_order") {
        const playlistId = body.playlistId;
        const uris = Array.isArray(body.fullOrderUris) ? body.fullOrderUris.filter(Boolean) : [];
        if (!playlistId || !uris.length) return json({ error: "playlistId/uris" }, 400);
        const current = await executeTool("get_playlist_tracks", { playlistId }, token);
        if (!current.ok) return json({ error: current.error }, current.status || 502);
        const now = current.data.tracks;
        if ([...uris, ...now.map((t) => t.uri)].some((u) => u.startsWith("spotify:local:"))) {
          return json({ error: "В плейлисте есть локальные файлы: замена состава удалила бы их. Отменено." }, 409);
        }
        if (!body.allowShrink && uris.length < now.length) {
          return json({ error: `В новом порядке ${uris.length} из ${now.length} треков. Отменено, чтобы ничего не удалить.` }, 409);
        }
        let result = await playlistWrite(token, playlistId, "PUT", { uris: uris.slice(0, 100) });
        if (!result.ok) return json({ error: result.error }, result.status || 502);
        for (let i = 100; i < uris.length; i += 100) {
          result = await playlistWrite(token, playlistId, "POST", { uris: uris.slice(i, i + 100) });
          if (!result.ok) {
            return json({ error: `Записано только ${i} из ${uris.length}: ${result.error}. Восстанови из снимка.` }, result.status || 502);
          }
        }
        return json({ ok: true, snapshot_id: result.data?.snapshot_id || null, applied: uris.length });
      }

      return json({ error: "Неизвестное действие" }, 400);
    }

    if (url.pathname === "/zhmykh" || url.pathname === "/zhmykh/") {
      const assetUrl = new URL(request.url);
      assetUrl.pathname = "/";
      return env.ASSETS.fetch(new Request(assetUrl.toString(), request));
    }

    if (url.pathname.startsWith("/api/")) {
      return json({ error: "Not found", path: url.pathname }, 404);
    }
    return env.ASSETS.fetch(request);
  }
};