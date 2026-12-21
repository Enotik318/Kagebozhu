
const MAX_TRACKS_PER_CHUNK = 100;
const PLAYLIST_TTL = 60 * 60 * 24 * 30;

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

function compactTrack(track) {
  return {
    name: String(track?.name || "").slice(0, 300),
    artists: String(track?.artists || "").slice(0, 500),
    album: String(track?.album || "").slice(0, 300),
    uri: String(track?.uri || "").slice(0, 300),
    url: String(track?.url || "").slice(0, 1000),
    duration_ms: Math.max(0, Number(track?.duration_ms) || 0)
  };
}

async function readPlaylistContext(kv, ref, userMessage) {
  if (!kv || !ref || !validId(ref.workspaceId) || !validId(ref.playlistId)) {
    return null;
  }

  const prefix = playlistKey(ref.workspaceId, ref.playlistId, "");
  const meta = await kv.get(prefix + "meta", "json");

  if (
    !meta ||
    !Number.isInteger(meta.chunkCount) ||
    meta.chunkCount < 1 ||
    meta.chunkCount > 100
  ) {
    return null;
  }

  const chunkResults = await Promise.all(
    Array.from({ length: meta.chunkCount }, (_, i) =>
      kv.get(prefix + `chunk:${i}`, "json").catch(() => null)
    )
  );

  const allTracks = [];
  const chunkSummaries = [];
  const artistCounts = new Map();

  const queryWords = String(userMessage || "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(word => word.length > 2);

  const matches = [];

  for (let i = 0; i < chunkResults.length; i++) {
    const chunk = chunkResults[i];

    if (!Array.isArray(chunk)) continue;

    const tracks = chunk.map(compactTrack);
    allTracks.push(...tracks);

    const localArtists = new Map();

    for (const track of tracks) {
      for (const artist of track.artists.split(/,\s*/).filter(Boolean)) {
        artistCounts.set(
          artist,
          (artistCounts.get(artist) || 0) + 1
        );

        localArtists.set(
          artist,
          (localArtists.get(artist) || 0) + 1
        );
      }

      if (
        queryWords.some(word =>
          `${track.name} ${track.artists} ${track.album}`
            .toLowerCase()
            .includes(word)
        )
      ) {
        matches.push(track);
      }
    }

    const topLocal = [...localArtists.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([name, count]) => `${name} (${count})`);

    const first = tracks[0]
      ? `${tracks[0].name} — ${tracks[0].artists}`
      : "";

    const last = tracks.at(-1)
      ? `${tracks.at(-1).name} — ${tracks.at(-1).artists}`
      : "";

    chunkSummaries.push(
      `Блок ${i + 1}: ${tracks.length} тр.; ` +
      `артисты: ${topLocal.join(", ") || "—"}; ` +
      `начало: ${first}; конец: ${last}`
    );
  }

  const topArtists = [...artistCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 35)
    .map(([name, count]) => `${name} — ${count}`);

  const relevant = (matches.length ? matches : allTracks).slice(0, 35);
  const firstTracks = allTracks.slice(0, 12);
  const lastTracks = allTracks.slice(-12);

  const formatTracks = list =>
    list.map((t, i) => `${i + 1}. ${t.name} — ${t.artists}`).join("\n");

  return `
СОХРАНЁННЫЙ ПЛЕЙЛИСТ ИЗ PLAYLIST ENGINE:
Название: ${meta.name}
Всего треков: ${allTracks.length} (заявлено Spotify: ${meta.total})
Ссылка: ${meta.url || "нет"}
Описание: ${meta.description || "нет"}

Топ артистов по частоте:
${topArtists.join("\n") || "нет данных"}

Сводка последовательности по блокам:
${chunkSummaries.slice(0, 100).join("\n")}

Первые треки:
${formatTracks(firstTracks)}

Последние треки:
${formatTracks(lastTracks)}

Треки, наиболее подходящие под текущий запрос:
${formatTracks(relevant)}

Важно: это компактное представление плейлиста.
Не утверждай, что прослушал аудио.
Не выдумывай BPM, тональности и аудиофичи.
Не придумывай номера позиций, если их нет в данных.
`.slice(0, 14000);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return json({
        status: "online",
        project: "Kagebozhu",
        version: "0.4.0",
        spotifyMode: "browser-pkce",
        aiConfigured: Boolean(env.GEMINI_API_KEY),
        playlistStorageConfigured: Boolean(env.PLAYLISTS),
        message: env.GEMINI_API_KEY
          ? "Жмых готов к работе"
          : "Не найден секрет GEMINI_API_KEY"
      });
    }

    if (
      url.pathname === "/api/playlist/chunk" &&
      request.method === "POST"
    ) {
      if (!env.PLAYLISTS) {
        return json({
          error: "Хранилище плейлистов не подключено. Добавь KV binding PLAYLISTS."
        }, 503);
      }

      let body;

      try {
        body = await request.json();
      } catch {
        return json({ error: "Некорректный JSON." }, 400);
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
        return json({ error: "Некорректная порция плейлиста." }, 400);
      }

      const clean = tracks
        .map(compactTrack)
        .filter(t => t.name && t.artists);

      await env.PLAYLISTS.put(
        playlistKey(workspaceId, playlistId, `chunk:${chunkIndex}`),
        JSON.stringify(clean),
        { expirationTtl: PLAYLIST_TTL }
      );

      return json({
        ok: true,
        chunkIndex,
        stored: clean.length
      });
    }

    if (
      url.pathname === "/api/playlist/commit" &&
      request.method === "POST"
    ) {
      if (!env.PLAYLISTS) {
        return json({
          error: "Хранилище плейлистов не подключено. Добавь KV binding PLAYLISTS."
        }, 503);
      }

      let body;

      try {
        body = await request.json();
      } catch {
        return json({ error: "Некорректный JSON." }, 400);
      }

      const {
        workspaceId,
        playlistId,
        name,
        description,
        url: playlistUrl,
        total,
        chunkCount
      } = body || {};

      if (
        !validId(workspaceId) ||
        !validId(playlistId) ||
        typeof name !== "string" ||
        !Number.isInteger(chunkCount) ||
        chunkCount < 1 ||
        chunkCount > 100 ||
        !Number.isInteger(total) ||
        total < 0 ||
        total > 10000
      ) {
        return json({ error: "Некорректные метаданные плейлиста." }, 400);
      }

      let storedCount = 0;

      for (let i = 0; i < chunkCount; i++) {
        const chunk = await env.PLAYLISTS.get(
          playlistKey(workspaceId, playlistId, `chunk:${i}`),
          "json"
        );

        if (!Array.isArray(chunk)) {
          return json({
            error: `Не найден блок ${i + 1}. Повтори синхронизацию.`
          }, 409);
        }

        storedCount += chunk.length;
      }

      if (storedCount !== total) {
        return json({
          error: `Сохранено ${storedCount} из ${total} треков. Повтори синхронизацию.`
        }, 409);
      }

      const meta = {
        name: name.slice(0, 300),
        description: String(description || "").slice(0, 2000),
        url: String(playlistUrl || "").slice(0, 1000),
        total,
        chunkCount,
        updatedAt: new Date().toISOString()
      };

      await env.PLAYLISTS.put(
        playlistKey(workspaceId, playlistId, "meta"),
        JSON.stringify(meta),
        { expirationTtl: PLAYLIST_TTL }
      );

      return json({ ok: true, playlist: meta });
    }

    if (
      url.pathname === "/api/zhmykh" &&
      request.method === "POST"
    ) {
      if (!env.GEMINI_API_KEY) {
        return json({
          error: "На сервере не настроен GEMINI_API_KEY."
        }, 503);
      }

      let body;

      try {
        body = await request.json();
      } catch {
        return json({ error: "Некорректный JSON-запрос." }, 400);
      }

      const message =
        typeof body.message === "string"
          ? body.message.trim()
          : "";

      if (!message) {
        return json({ error: "Напиши сообщение для Жмыха." }, 400);
      }

      if (message.length > 4000) {
        return json({
          error: "Сообщение слишком длинное. Максимум 4 000 символов."
        }, 413);
      }

      const history = Array.isArray(body.history)
        ? body.history.slice(-8)
        : [];

      const contents = [];

      for (const item of history) {
        if (
          !item ||
          !["user", "model"].includes(item.role) ||
          typeof item.text !== "string"
        ) {
          continue;
        }

        const text = item.text.trim().slice(0, 4000);

        if (text) {
          contents.push({
            role: item.role,
            parts: [{ text }]
          });
        }
      }

      let spotifyContext =
        "Spotify-контекст не передан. Не утверждай, что видишь аккаунт или его данные.";

      if (body.spotifyContext && typeof body.spotifyContext === "object") {
        try {
          spotifyContext = JSON.stringify(body.spotifyContext).slice(0, 7000);
        } catch {
          spotifyContext =
            "Spotify-контекст получен в некорректном формате и недоступен.";
        }
      }

      let playlistContext =
        "Сохранённый плейлист не подключён к этому запросу.";

      if (body.playlistRef && env.PLAYLISTS) {
        try {
          playlistContext =
            await readPlaylistContext(
              env.PLAYLISTS,
              body.playlistRef,
              message
            ) ||
            "Сохранённый плейлист не найден или срок хранения истёк. Попроси пользователя синхронизировать его заново.";
        } catch {
          playlistContext =
            "Не удалось прочитать сохранённый плейлист. Не делай вид, что данные доступны.";
        }
      }

      const systemInstruction = `Ты — Жмых, музыкальный ИИ-помощник проекта Kagebozhu.
Отвечай на русском, если пользователь пишет по-русски.
Твой профиль — музыкальная аналитика, плейлисты, поиск треков,
артисты, музыкальные вкусы, последовательность композиций и переходы между ними.

Используй только реальные сведения из переданного контекста.
Не выдумывай Spotify URI, ID, ссылки, результаты поиска или совершённые действия.
Не выдумывай BPM, тональности, waveform, audio features или аудиоанализ,
если этих данных нет. Не утверждай, что прослушал музыку.
Если выборка неполная, честно обозначь ограничение.
Будь конкретным и не перегружай ответ.

АКТУАЛЬНЫЙ КОНТЕКСТ SPOTIFY:
${spotifyContext}

КОНТЕКСТ PLAYLIST ENGINE:
${playlistContext}`;

      contents.push({
        role: "user",
        parts: [{ text: message }]
      });

      const model = "gemini-3.5-flash-lite";

      const endpoint =
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

      try {
        const requestBody = JSON.stringify({
          systemInstruction: {
            parts: [{ text: systemInstruction }]
          },
          contents,
          generationConfig: {
            temperature: 0.7,
            maxOutputTokens: 1400
          }
        });

        let aiResponse = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: requestBody
        });

        // Повтор при временной перегрузке Gemini.
        if (
          aiResponse.status === 429 ||
          aiResponse.status === 503
        ) {
          await new Promise(resolve => setTimeout(resolve, 700));

          aiResponse = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: requestBody
          });
        }

        const result = await aiResponse.json().catch(() => ({}));

        if (!aiResponse.ok) {
          const errorMessage =
            result?.error?.message ||
            `Gemini API вернул ошибку ${aiResponse.status}.`;

          return json(
            { error: errorMessage },
            aiResponse.status === 429 ? 429 : 502
          );
        }

        const reply = (
          result?.candidates?.[0]?.content?.parts || []
        )
          .map(part => part.text || "")
          .join("\n")
          .trim();

        if (!reply) {
          return json({
            error: "Gemini не вернул текстовый ответ. Попробуй другой запрос."
          }, 502);
        }

        return json({
          reply,
          model,
          playlistContext: body.playlistRef ? "connected" : "none"
        });

      } catch {
        return json({
          error: "Не удалось связаться с Gemini. Проверь соединение Worker."
        }, 502);
      }
    }

    if (url.pathname.startsWith("/api/")) {
      return json({
        error: "API endpoint not found",
        path: url.pathname
      }, 404);
    }

    return env.ASSETS.fetch(request);
  }
};
