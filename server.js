
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // ==========================================
    // HEALTH CHECK
    // ==========================================

    if (url.pathname === "/api/health") {
      return Response.json({
        status: "online",
        project: "Kagebozhu",
        version: "1.0.0",
        assistant: "Zhmykh",
        spotifyMode: "browser-pkce",
        aiConfigured: Boolean(env.GEMINI_API_KEY)
      });
    }

    // ==========================================
    // ZHMYKH AI
    // ==========================================

    if (
      url.pathname === "/api/zhmykh" &&
      request.method === "POST"
    ) {
      try {
        // Проверяем API ключ

        if (!env.GEMINI_API_KEY) {
          return Response.json(
            {
              error: "Не настроен GEMINI_API_KEY в Cloudflare Secrets."
            },
            { status: 503 }
          );
        }

        // Получаем запрос

        let body;

        try {
          body = await request.json();
        } catch {
          return Response.json(
            { error: "Некорректный JSON." },
            { status: 400 }
          );
        }

        const message =
          typeof body.message === "string"
            ? body.message.trim()
            : "";

        if (!message) {
          return Response.json(
            { error: "Напиши сообщение Жмыху." },
            { status: 400 }
          );
        }

        if (message.length > 4000) {
          return Response.json(
            { error: "Сообщение слишком длинное." },
            { status: 413 }
          );
        }

        // ======================================
        // CHAT HISTORY
        // ======================================

        const history = Array.isArray(body.history)
          ? body.history.slice(-10)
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

        // ======================================
        // SPOTIFY CONTEXT
        // ======================================

        let spotifyContext = "Spotify не подключён или данные не переданы.";

        if (
          body.spotifyContext &&
          typeof body.spotifyContext === "object"
        ) {
          try {
            spotifyContext = JSON.stringify(
              body.spotifyContext
            ).slice(0, 30000);
          } catch {
            spotifyContext = "Не удалось прочитать данные Spotify.";
          }
        }

        // ======================================
        // ZHMYKH PERSONALITY
        // ======================================

        const systemInstruction = `
Ты — Жмых, музыкальный ИИ-помощник проекта Kagebozhu.

Твоя специализация — музыка.

ОСНОВНЫЕ ВОЗМОЖНОСТИ:

- Анализ музыкальных плейлистов.
- Подбор новых треков.
- Поиск необычной музыки.
- Анализ музыкальных вкусов пользователя.
- Подбор похожих артистов.
- Построение последовательности треков.
- Поиск удачных музыкальных переходов.
- Создание концепций плейлистов.
- Сравнение композиций.
- Анализ истории прослушивания.

СТИЛЬ ОБЩЕНИЯ:

Отвечай на русском языке, если пользователь пишет по-русски.

Общайся естественно, уверенно и по делу.
Не превращай каждый ответ в длинную инструкцию.
Будь музыкально грамотным и внимательным к деталям.

РАБОТА СО SPOTIFY:

Ниже переданы данные Spotify пользователя.

Используй их для анализа и рекомендаций.

Ты можешь анализировать:
- текущий трек;
- плейлисты;
- порядок композиций;
- артистов;
- топ прослушиваний;
- недавнюю историю;
- сохранённые песни;
- подписки на артистов.

ВАЖНЫЕ ОГРАНИЧЕНИЯ:

1. Используй только реально переданные данные.
2. Не выдумывай треки, артистов и Spotify ID.
3. Не выдумывай BPM и тональности.
4. Не утверждай, что прослушал аудиозапись.
5. Не заявляй, что изменил Spotify, если действие не было выполнено интерфейсом.
6. Если данных недостаточно, честно сообщи об этом.
7. Не выдавай предположения за факты.

Если пользователь просит проанализировать плейлист,
сначала изучи его состав и порядок треков.

Если пользователь просит подобрать переход,
учитывай соседние композиции и общую динамику.

Если пользователь просит новые песни,
старайся избегать очевидных и банальных рекомендаций.

ТВОЯ ЦЕЛЬ:

Стать полноценным музыкальным помощником пользователя,
который понимает его музыкальный вкус и помогает
открывать музыку, создавать плейлисты и находить связки.

ДАННЫЕ SPOTIFY ПОЛЬЗОВАТЕЛЯ:

${spotifyContext}
`;

        // ======================================
        // CURRENT MESSAGE
        // ======================================

        contents.push({
          role: "user",
          parts: [{ text: message }]
        });

        // ======================================
        // GEMINI API
        // ======================================

        const model = "gemini-3.5-flash-lite";

        const endpoint =
          "https://generativelanguage.googleapis.com/v1beta/models/" +
          model +
          ":generateContent?key=" +
          encodeURIComponent(env.GEMINI_API_KEY);

        const aiResponse = await fetch(endpoint, {
          method: "POST",

          headers: {
            "Content-Type": "application/json"
          },

          body: JSON.stringify({
            systemInstruction: {
              parts: [
                {
                  text: systemInstruction
                }
              ]
            },

            contents,

            generationConfig: {
              temperature: 0.7,
              maxOutputTokens: 2000
            }
          })
        });

        // ======================================
        // GEMINI RESPONSE
        // ======================================

        const result = await aiResponse.json().catch(() => ({}));

        if (!aiResponse.ok) {
          return Response.json(
            {
              error:
                result?.error?.message ||
                "Ошибка подключения к Gemini API.",
              status: aiResponse.status
            },
            { status: 502 }
          );
        }

        const reply = (
          result?.candidates?.[0]?.content?.parts || []
        )
          .map(part => part.text || "")
          .join("\n")
          .trim();

        if (!reply) {
          return Response.json(
            {
              error: "Gemini не вернул ответ."
            },
            { status: 502 }
          );
        }

        return Response.json({
          success: true,
          reply,
          model
        });

      } catch (error) {
        return Response.json(
          {
            error: "Внутренняя ошибка Жмыха.",
            details: error?.message || "Unknown error"
          },
          { status: 500 }
        );
      }
    }

    // ==========================================
    // UNKNOWN API ROUTES
    // ==========================================

    if (url.pathname.startsWith("/api/")) {
      return Response.json(
        {
          error: "API endpoint not found",
          path: url.pathname
        },
        { status: 404 }
      );
    }

    // ==========================================
    // STATIC WEBSITE
    // ==========================================

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response(
      "Kagebozhu Worker is running.",
      { status: 200 }
    );
  }
};
